// A reference Slack server for LiteLLM Factory bots. One Slack app, many bots: each bot is a persona (a name the
// app posts under) owned by one Factory session. Slack pushes events here over Socket Mode, so nothing is exposed
// to the internet; sessions reach the tools below through the LiteLLM MCP gateway.
//
// No dependencies: Node 24 has WebSocket, fetch and SQLite built in.
import http from "node:http"
import { timingSafeEqual } from "node:crypto"
import { open } from "./store.mjs"
import { route } from "./route.mjs"

const env = (name, fallback) => process.env[name] ?? fallback
const list = (value) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean)

export const settings = () => ({
  botToken: env("SLACK_BOT_TOKEN"),
  appToken: env("SLACK_APP_TOKEN"),
  bearer: env("MCP_BEARER_TOKEN"),
  port: Number(env("PORT", "8080")),
  database: env("SLACK_DATABASE", "/data/slack.db"),
  api: env("SLACK_API_URL", "https://slack.com/api"),
  // A bot that has not polled for this long no longer counts as present in its channels.
  leaseSeconds: Number(env("SLACK_LEASE_SECONDS", "60")),
  // Bots ignore other bots. Messages from these bot or user ids are treated as written by people, for testing.
  people: list(env("SLACK_TREAT_AS_PEOPLE")),
  peopleChannels: list(env("SLACK_TREAT_AS_PEOPLE_CHANNELS")),
  // The largest file slack_file downloads.
  fileMaxBytes: Number(env("SLACK_FILE_MAX_BYTES", String(10 * 1024 * 1024))),
})

// Slack's short transcript of an audio or video clip, when it has one.
const TRANSCRIPT_MAX = 4000
const preview = (file) => {
  const status = file.transcription?.status
  // Slack transcribes after the clip is posted, so the event for a new clip often arrives before the transcript.
  if (status === "processing") return { transcript_status: status }
  const text = status === "complete" ? String(file.transcription.preview?.content ?? "").trim() : ""
  if (!text) return {}
  return { transcript: text.slice(0, TRANSCRIPT_MAX), transcript_truncated: Boolean(file.transcription.preview?.has_more) || text.length > TRANSCRIPT_MAX }
}

// The metadata bots get for files attached to a message.
const fileList = (files) =>
  (files ?? [])
    .filter((file) => file?.id)
    .map((file) => ({ id: file.id, name: file.name ?? file.title ?? "", mimetype: file.mimetype ?? "", size: file.size ?? 0, ...preview(file) }))

const ENTITIES = { amp: "&", lt: "<", gt: ">", nbsp: " " }
// Repeats until nothing is left to remove, so a tag split around another tag does not survive.
const stripTags = (text) => {
  for (let previous; previous !== text; ) {
    previous = text
    text = text.replace(/<[^>]*>/g, "")
  }
  return text
}

// The text of a WebVTT document, without its header, cue timings, notes and tags.
export const vttText = (vtt) =>
  String(vtt)
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .filter((block) => block.includes("-->"))
    .map((block) => block.split("\n").slice(block.split("\n").findIndex((line) => line.includes("-->")) + 1).join(" "))
    .map((text) => stripTags(text).replace(/&(amp|lt|gt|nbsp);/g, (_, name) => ENTITIES[name]).replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" ")

const MISSING_SCOPE = "the Slack app lacks the files:read scope. Add it to the app, reinstall the app to the workspace and try again."


// Empty values are left out of Slack calls, except these, where an empty value means something: status "" clears it.
const KEEP_EMPTY = { "assistant.threads.setStatus": ["status"] }

export const slackClient = (config, store) => {
  const call = async (method, body, token = config.botToken) => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${config.api}/${method}`, {
        method: "POST",
        // Form encoding, because Slack's read methods ignore arguments sent as JSON.
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
        body: new URLSearchParams(
          Object.entries(body ?? {})
            .filter(([key, value]) => value !== undefined && (value !== "" || KEEP_EMPTY[method]?.includes(key)))
            .map(([key, value]) => [key, String(value)]),
        ),
      })
      if (response.status === 429 && attempt < 8) {
        await new Promise((resolve) => setTimeout(resolve, 1000 * Number(response.headers.get("retry-after") ?? 1)))
        continue
      }
      const result = await response.json()
      if (!result.ok) throw new Error(`Slack ${method} failed: ${result.error}`)
      return result
    }
  }
  const users = new Map()
  const channels = new Map()
  return {
    call,
    download: (url) => fetch(url, { headers: { Authorization: `Bearer ${config.botToken}` } }),
    userName: async (id) => {
      if (!id) return "unknown"
      if (!users.has(id))
        users.set(id, await call("users.info", { user: id }).then((r) => r.user.profile?.display_name || r.user.real_name || r.user.name, () => id))
      return users.get(id)
    },
    channelName: async (id) => {
      if (!channels.has(id))
        channels.set(id, await call("conversations.info", { channel: id }).then((r) => (r.channel.is_im ? "a direct message" : `#${r.channel.name}`), () => id))
      return channels.get(id)
    },
    // Accepts an id, a name or #name. Names are looked up among the channels the app is in first, then in the whole
    // workspace. Every name seen is remembered, because listing a large workspace is slow and rate limited.
    channelId: async (target) => {
      const name = target.replace(/^#/, "")
      if (/^[CGD][A-Z0-9]{6,}$/.test(name)) return name
      const known = store.channel(name)
      if (known) return known
      const scan = async (method, extra) => {
        for (let cursor = "", pages = 0; pages < 40; pages++) {
          const page = await call(method, { types: "public_channel,private_channel", exclude_archived: true, limit: 1000, cursor, ...extra })
          for (const channel of page.channels) store.remember(channel.name, channel.id)
          if (store.channel(name)) return store.channel(name)
          cursor = page.response_metadata?.next_cursor
          if (!cursor) return undefined
        }
      }
      const found = (await scan("users.conversations", {})) ?? (await scan("conversations.list", {}))
      if (!found) throw new Error(`No Slack channel named ${target} that the Factory app can see. Give the channel id, or invite the app if the channel is private.`)
      return found
    },
  }
}

// The working status a bot shows in a Slack thread ("Alice is working on it"), through assistant.threads.setStatus.
// Slack keeps one status per thread per app, drops it after two minutes without a refresh, and clears it when the app
// posts in the thread. The server keeps each status in the store and sends it again until it ends.
const WORKING_TEXT = "is working on it"
// A status ends this long after it was last set,
const WORKING_LIMIT = 3600
// or once its bot's session has stopped polling for this long.
const WORKING_GRACE = 300
// How often live statuses are sent again, well inside Slack's two minutes.
export const WORKING_REFRESH = 60

// Where a status can show, as setStatus arguments. Only threads in channels for now; direct messages are the place to
// extend once the app's Messages tab is enabled.
const statusPlace = (channel, thread) => {
  if (!thread) throw new Error("A working status shows only in a thread. Give the ts of the thread (thread_ts, or --thread in slack-bot).")
  if (channel.startsWith("D")) throw new Error("A working status shows only in channel threads; direct messages are not supported yet.")
  return { channel_id: channel, thread_ts: thread }
}

export const working = (store, slack, log = console.log) => {
  const now = () => Math.floor(Date.now() / 1000)
  const live = (row) => row.expires_at > now() && row.holder === row.session && now() - row.seen < WORKING_GRACE
  const send = (channel, thread, status, name) =>
    slack.call("assistant.threads.setStatus", { ...statusPlace(channel, thread), status, ...(status && { username: name }) })
  // After a status ends in a thread, shows the newest live one left there, or clears the thread's status.
  const settle = (channel, thread) => {
    const next = store.working({ channel, thread }).find(live)
    return next ? send(channel, thread, next.text, next.name) : send(channel, thread, "")
  }
  const warn = (promise) => promise.then(() => undefined, (error) => error.message)
  let sweeping = false
  return {
    // Returns a warning when Slack refused the status; the status is then not kept.
    start: async (name, session, channel, thread, text) => {
      statusPlace(channel, thread)
      store.work(channel, thread, name, session, text, WORKING_LIMIT)
      const warning = await warn(send(channel, thread, text, name))
      if (warning) store.unwork(channel, thread, name)
      return warning
    },
    stop: async (name, channel, thread) => {
      statusPlace(channel, thread)
      if (store.unwork(channel, thread, name)) return warn(settle(channel, thread))
    },
    // Slack clears a thread's status when the app posts there. The poster's status ends; another bot's is shown again.
    posted: async (name, channel, thread) => {
      const had = store.unwork(channel, thread, name)
      if (had || store.working({ channel, thread }).some(live)) return warn(settle(channel, thread))
    },
    released: async (name) => {
      const rows = store.working({ persona: name })
      for (const row of rows) store.unwork(row.channel, row.thread, name)
      for (const row of rows) await warn(settle(row.channel, row.thread))
    },
    // Ends statuses past their limit or whose bot stopped polling, and sends the newest live one of each thread again.
    sweep: async () => {
      if (sweeping) return
      sweeping = true
      try {
        const rows = store.working()
        const shown = new Set()
        const ended = new Map()
        for (const row of rows) {
          const place = `${row.channel} ${row.thread}`
          if (!live(row)) {
            store.unwork(row.channel, row.thread, row.name)
            ended.set(place, row)
          } else if (!shown.has(place)) {
            shown.add(place)
            const failed = await warn(send(row.channel, row.thread, row.text, row.name))
            if (failed) log(`slack: could not refresh the status of ${row.name} in ${place}: ${failed}`)
          }
        }
        for (const [place, row] of ended) {
          if (shown.has(place)) continue
          const failed = await warn(send(row.channel, row.thread, ""))
          if (failed) log(`slack: could not clear the status in ${place}: ${failed}`)
        }
      } finally {
        sweeping = false
      }
    },
  }
}

const THREAD_LINK = /\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/

export const tools = (config, store, slack) => {
  const persona = (input) => {
    const name = String(input.persona ?? "").trim()
    if (!/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,39}$/u.test(name)) throw new Error("persona must be a name of 1 to 40 letters, digits, spaces, dots, dashes or underscores")
    return name
  }
  const owned = (input) => {
    const name = persona(input)
    const session = String(input.session ?? "")
    if (!session) throw new Error("session is required: the id of the Factory session that is this bot")
    store.claim(name, session, config.leaseSeconds)
    return name
  }
  const status = working(store, slack)
  return {
    slack_listen: {
      description:
        "Make a bot (persona) listen to Slack. Give channels (names or ids), threads (message links or channel:ts), and dms: true for direct messages to the app. Claims the persona name for this session; a name another running session holds is refused. Call again later to add more.",
      schema: {
        type: "object",
        required: ["persona", "session"],
        properties: {
          persona: { type: "string" },
          session: { type: "string" },
          channels: { type: "array", items: { type: "string" } },
          threads: { type: "array", items: { type: "string" } },
          dms: { type: "boolean" },
        },
      },
      run: async (input) => {
        const name = owned(input)
        for (const target of input.channels ?? []) {
          const channel = await slack.channelId(target)
          if (channel.startsWith("C")) await slack.call("conversations.join", { channel }).catch(() => undefined)
          store.listen(name, channel, "")
        }
        for (const target of input.threads ?? []) {
          const link = target.match(THREAD_LINK)
          const plain = target.match(/^([A-Z0-9]+):(\d+\.\d+)$/)
          if (!link && !plain) throw new Error(`${target} is not a Slack message link or <channel id>:<thread ts>`)
          const channel = link ? link[1] : plain[1]
          if (channel.startsWith("C")) await slack.call("conversations.join", { channel }).catch(() => undefined)
          store.listen(name, channel, link ? `${link[2]}.${link[3]}` : plain[2])
        }
        if (input.dms) store.listen(name, "im", "")
        return { persona: name, cursor: store.cursor(), listening: await describe(name) }
      },
    },
    slack_unlisten: {
      description: "Stop a bot listening to a channel, a thread or direct messages. With all: true the bot stops everything and its name is freed.",
      schema: {
        type: "object",
        required: ["persona", "session"],
        properties: { persona: { type: "string" }, session: { type: "string" }, channel: { type: "string" }, thread: { type: "string" }, dms: { type: "boolean" }, all: { type: "boolean" } },
      },
      run: async (input) => {
        const name = owned(input)
        if (input.all) {
          await status.released(name)
          return store.release(name), { persona: name, listening: [] }
        }
        if (input.dms) store.unlisten(name, "im", "")
        if (input.thread) {
          const link = input.thread.match(THREAD_LINK)
          const plain = input.thread.match(/^([A-Z0-9]+):(\d+\.\d+)$/)
          if (link) store.unlisten(name, link[1], `${link[2]}.${link[3]}`)
          else if (plain) store.unlisten(name, plain[1], plain[2])
        }
        if (input.channel) store.unlisten(name, await slack.channelId(input.channel), "")
        return { persona: name, listening: await describe(name) }
      },
    },
    slack_poll: {
      description: "New Slack events for a bot since a cursor. Also tells the server the bot is still running. Used by the watch job, not by the agent.",
      schema: { type: "object", required: ["persona", "session"], properties: { persona: { type: "string" }, session: { type: "string" }, cursor: { type: "integer" } } },
      run: async (input) => {
        const name = owned(input)
        if (input.cursor === undefined || input.cursor === null) return { cursor: store.cursor(), events: [] }
        const events = store.events(name, input.cursor)
        return { cursor: events.at(-1)?.id ?? input.cursor, events: events.map((event) => event.payload) }
      },
    },
    slack_post: {
      description: "Post a message as a bot (persona). Give thread_ts to reply in a thread; replying to a channel message starts its thread. text is Slack mrkdwn: *bold*, _italic_, `code`, <https://url|label>.",
      schema: {
        type: "object",
        required: ["persona", "channel", "text"],
        properties: { persona: { type: "string" }, channel: { type: "string" }, text: { type: "string" }, thread_ts: { type: "string" }, icon_emoji: { type: "string" } },
      },
      run: async (input) => {
        const name = persona(input)
        const channel = await slack.channelId(input.channel)
        const sent = await slack.call("chat.postMessage", {
          channel,
          text: String(input.text).slice(0, 39000),
          thread_ts: input.thread_ts || undefined,
          username: name,
          icon_emoji: input.icon_emoji || undefined,
          unfurl_links: false,
        })
        // The first bot to post in a thread owns it: later replies there go to that bot.
        store.own(channel, input.thread_ts || sent.ts, name)
        const warning = input.thread_ts ? await status.posted(name, channel, input.thread_ts) : undefined
        return { channel, ts: sent.ts, thread_ts: input.thread_ts || sent.ts, ...(warning && { warning: `the working status: ${warning}` }) }
      },
    },
    slack_working: {
      description: `Show that a bot is working, as a status under a thread ("Alice ${WORKING_TEXT}"), or with off: true clear it. Only in threads. The server keeps it showing until the bot posts in the thread, off is sent, an hour passes, or the bot stops; call again to keep it after posting.`,
      schema: {
        type: "object",
        required: ["persona", "session", "channel", "thread_ts"],
        properties: { persona: { type: "string" }, session: { type: "string" }, channel: { type: "string" }, thread_ts: { type: "string" }, text: { type: "string" }, off: { type: "boolean" } },
      },
      run: async (input) => {
        const name = owned(input)
        const thread = String(input.thread_ts ?? "").trim()
        statusPlace(String(input.channel ?? ""), thread)
        const channel = await slack.channelId(input.channel)
        const result = { persona: name, channel, thread_ts: thread }
        if (input.off) {
          const warning = await status.stop(name, channel, thread)
          return { ...result, working: false, ...(warning && { warning }) }
        }
        const text = String(input.text ?? "").trim().slice(0, 200) || WORKING_TEXT
        const warning = await status.start(name, String(input.session), channel, thread, text)
        return { ...result, working: !warning, text, ...(warning && { warning }) }
      },
    },
    slack_history: {
      description: "Recent messages of a channel, or of one thread when thread_ts is given, oldest first.",
      schema: { type: "object", required: ["channel"], properties: { channel: { type: "string" }, thread_ts: { type: "string" }, limit: { type: "integer" } } },
      run: async (input) => {
        const channel = await slack.channelId(input.channel)
        const limit = Math.min(Number(input.limit ?? 30), 200)
        const result = input.thread_ts
          ? await slack.call("conversations.replies", { channel, ts: input.thread_ts, limit })
          : await slack.call("conversations.history", { channel, limit })
        const messages = [...result.messages].sort((a, b) => Number(a.ts) - Number(b.ts))
        return {
          channel,
          messages: await Promise.all(
            messages.map(async (message) => ({
              ts: message.ts,
              thread_ts: message.thread_ts,
              from: message.bot_id ? `${message.username ?? (message.user ? await slack.userName(message.user) : "a bot")} (bot)` : await slack.userName(message.user),
              user: message.user,
              text: message.text,
              files: fileList(message.files),
            })),
          ),
        }
      },
    },
    slack_file: {
      description:
        "Download one file posted in Slack, by its file id (as listed with a message). Only files shared in a channel, thread or direct message that a bot listens to. Returns name, mimetype, size and the content base64-encoded. For an audio or video clip Slack has transcribed, also returns transcript (the full text when Slack offers it) and transcript_truncated. With content: false, returns only the metadata and transcript, without downloading the file.",
      schema: { type: "object", required: ["file"], properties: { file: { type: "string" }, content: { type: "boolean" } } },
      run: async (input) => {
        const id = String(input.file ?? "").trim()
        if (!/^F[A-Z0-9]{6,}$/.test(id)) throw new Error("file must be a Slack file id such as F0123ABCDEF")
        const info = await slack.call("files.info", { file: id, count: 1 }).catch((error) => {
          throw new Error(/missing_scope|no_permission/.test(error.message) ? `Cannot read file ${id}: ${MISSING_SCOPE}` : error.message)
        })
        const file = info.file
        const shared = [...(file.channels ?? []), ...(file.groups ?? []), ...Object.keys(file.shares?.public ?? {}), ...Object.keys(file.shares?.private ?? {})]
        const inIm = (file.ims ?? []).length > 0 || shared.some((channel) => channel.startsWith("D"))
        const allowed = store.fileSeen(id) || shared.some((channel) => store.heard(channel)) || (inIm && store.heard("im"))
        if (!allowed) throw new Error(`File ${id} was not shared in a channel, thread or direct message that a Factory bot listens to, so it is not available.`)
        const limit = config.fileMaxBytes
        const meta = { id, name: file.name, mimetype: file.mimetype, size: file.size, ...(await transcript(file, limit)) }
        if (input.content === false) return meta
        const tooLarge = (size) => new Error(`File ${id} (${file.name}) is ${sizeText(size)}, larger than the ${sizeText(limit)} limit set by SLACK_FILE_MAX_BYTES.`)
        if (file.size > limit) throw tooLarge(file.size)
        const url = file.url_private_download ?? file.url_private
        if (!url) throw new Error(`File ${id} (${file.name}) has no downloadable content in Slack.`)
        const response = await slack.download(url)
        if (!response.ok) throw new Error(`Slack answered ${response.status} when downloading file ${id}.`)
        const declared = Number(response.headers.get("content-length") ?? 0)
        if (declared > limit) throw tooLarge(declared)
        const chunks = []
        let size = 0
        for await (const chunk of response.body ?? []) {
          size += chunk.length
          // Leaving the loop cancels the rest of the download.
          if (size > limit) throw tooLarge(size)
          chunks.push(chunk)
        }
        const content = Buffer.concat(chunks)
        // Without files:read Slack answers the download with its HTML sign-in page instead of the file.
        const html = /text\/html/i.test(response.headers.get("content-type") ?? "") || /^\s*<(!doctype html|html)/i.test(content.subarray(0, 64).toString("utf8"))
        if (html && !/html/i.test(file.mimetype ?? "")) throw new Error(`Cannot download file ${id}: Slack returned a sign-in page instead of the file, so ${MISSING_SCOPE}`)
        return { ...meta, size: content.length, content_base64: content.toString("base64") }
      },
    },
    slack_bots: {
      description: "The bots this server knows: name, whether each is running, and what it listens to.",
      schema: { type: "object", properties: {} },
      run: async () => ({
        bots: await Promise.all(store.personas(config.leaseSeconds).map(async (bot) => ({ persona: bot.name, running: bot.live, listening: await describe(bot.name) }))),
      }),
    },
  }

  // The fullest transcript Slack offers: the WebVTT captions when the preview is cut short, else the preview.
  // Slack documents vtt as the captions themselves; clips seen in practice carry a URL to them, so both are read.
  async function transcript(file, limit) {
    const status = file.transcription?.status
    if (!status) return {}
    const short = preview(file)
    if (status !== "complete" || !file.vtt || short.transcript_truncated === false) return { transcript_status: status, ...short }
    try {
      let vtt = String(file.vtt)
      if (/^https:\/\//.test(vtt)) {
        const response = await slack.download(vtt)
        if (!response.ok || Number(response.headers.get("content-length") ?? 0) > limit) throw new Error("unavailable")
        vtt = await response.text()
        if (vtt.length > limit) throw new Error("too large")
      }
      const text = vttText(vtt)
      if (text) return { transcript_status: status, transcript: text, transcript_truncated: false }
    } catch {}
    return { transcript_status: status, ...short }
  }

  async function describe(name) {
    return Promise.all(
      store.listening(name).map(async (item) =>
        item.channel === "im" ? "direct messages" : `${await slack.channelName(item.channel)} (${item.channel})${item.thread ? ` thread ${item.thread}` : ""}`,
      ),
    )
  }
}

const sizeText = (bytes) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`)

// One Slack event in, zero or more queued bot events out.
export const ingest = async (config, store, slack, event) => {
  if (event.type !== "message" && event.type !== "app_mention") return
  if (event.subtype && !["thread_broadcast", "file_share", "bot_message"].includes(event.subtype)) return
  // Slack sends a mention in a channel twice: as a message and as an app_mention. The message is the one handled.
  if (event.type === "app_mention" && event.channel_type !== undefined) return
  const author = event.bot_id ?? event.user
  const fromBot = Boolean(event.bot_id) || event.subtype === "bot_message"
  const asPerson = [event.bot_id, event.user].some((id) => id && config.people.includes(id)) && (config.peopleChannels.length === 0 || config.peopleChannels.includes(event.channel))
  if (fromBot && !asPerson) return
  if (!store.first(event.channel, event.ts)) return
  const im = event.channel_type === "im"
  const thread = event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : ""
  const decision = route({
    text: event.text ?? "",
    listeners: store.listeners(im ? "im" : event.channel, thread, config.leaseSeconds),
    owner: thread ? store.owner(event.channel, thread) : undefined,
  })
  if (decision.to.length === 0) return
  const files = fileList(event.files)
  for (const file of files) store.file(file.id, event.channel)
  const [who, where] = await Promise.all([slack.userName(event.user), slack.channelName(event.channel)])
  for (const name of decision.to)
    store.queue(name, {
      persona: name,
      reason: decision.reason,
      others: decision.others.filter((other) => other !== name),
      channel: event.channel,
      where,
      ts: event.ts,
      thread_ts: event.thread_ts ?? event.ts,
      in_thread: Boolean(thread),
      user: author,
      from: who,
      text: (event.text ?? "").slice(0, 8000),
      files,
    })
}

export const socket = (config, store, slack, log = console.log) => {
  let stopped = false
  const connect = async () => {
    if (stopped) return
    try {
      const { url } = await slack.call("apps.connections.open", {}, config.appToken)
      const ws = new WebSocket(url)
      ws.addEventListener("message", (message) => {
        const envelope = JSON.parse(message.data)
        if (envelope.envelope_id) ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }))
        if (envelope.type === "hello") log("slack: socket connected")
        if (envelope.type === "disconnect") ws.close()
        if (envelope.type === "events_api")
          ingest(config, store, slack, envelope.payload.event).catch((error) => log(`slack: could not handle an event: ${error.message}`))
      })
      ws.addEventListener("close", () => setTimeout(connect, 1000))
      ws.addEventListener("error", () => undefined)
    } catch (error) {
      log(`slack: could not open the socket: ${error.message}`)
      setTimeout(connect, 5000)
    }
  }
  void connect()
  return () => (stopped = true)
}

// MCP over HTTP, without sessions: every request is answered with one JSON body.
export const handler = (config, catalog) => async (request, response) => {
  const send = (status, body) => {
    response.writeHead(status, { "Content-Type": "application/json" })
    response.end(body === undefined ? "" : JSON.stringify(body))
  }
  if (request.url === "/healthz") return send(200, { ok: true })
  const given = Buffer.from((request.headers.authorization ?? "").replace(/^Bearer /i, ""))
  const expected = Buffer.from(config.bearer)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(401, { error: "unauthorized" })
  if (request.method !== "POST") return send(405, { error: "POST only" })
  let raw = ""
  for await (const chunk of request) raw += chunk
  let message
  try {
    message = JSON.parse(raw)
  } catch {
    return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
  }
  const answer = async (call) => {
    const reply = (result) => ({ jsonrpc: "2.0", id: call.id, result })
    if (call.method === "initialize")
      return reply({
        protocolVersion: call.params?.protocolVersion ?? "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "factory-slack", version: "0.2.0" },
      })
    if (call.method === "ping") return reply({})
    if (call.method === "tools/list")
      return reply({ tools: Object.entries(catalog).map(([name, tool]) => ({ name, description: tool.description, inputSchema: tool.schema })) })
    if (call.method === "tools/call") {
      const tool = catalog[call.params?.name]
      if (!tool) return { jsonrpc: "2.0", id: call.id, error: { code: -32602, message: `Unknown tool ${call.params?.name}` } }
      try {
        return reply({ content: [{ type: "text", text: JSON.stringify(await tool.run(call.params.arguments ?? {})) }] })
      } catch (error) {
        return reply({ content: [{ type: "text", text: error.message }], isError: true })
      }
    }
    if (call.id === undefined) return undefined
    return { jsonrpc: "2.0", id: call.id, error: { code: -32601, message: `Method not found: ${call.method}` } }
  }
  const answers = (await Promise.all((Array.isArray(message) ? message : [message]).map(answer))).filter(Boolean)
  if (answers.length === 0) return send(202)
  send(200, Array.isArray(message) ? answers : answers[0])
}

if (import.meta.main) {
  const config = settings()
  for (const [name, value] of [["SLACK_BOT_TOKEN", config.botToken], ["SLACK_APP_TOKEN", config.appToken], ["MCP_BEARER_TOKEN", config.bearer]])
    if (!value) throw new Error(`${name} is not set`)
  const store = open(config.database)
  const slack = slackClient(config, store)
  socket(config, store, slack)
  setInterval(() => store.prune(), 3600_000).unref()
  // Statuses kept across a restart are sent again at once, then refreshed or ended on a timer.
  const status = working(store, slack)
  const sweep = () => status.sweep().catch((error) => console.log(`slack: could not refresh working statuses: ${error.message}`))
  void sweep()
  setInterval(sweep, WORKING_REFRESH * 1000).unref()
  http.createServer(handler(config, tools(config, store, slack))).listen(config.port, () => console.log(`slack: MCP on :${config.port}/mcp`))
}
