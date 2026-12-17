import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { route } from "./route.mjs"
import { open } from "./store.mjs"
import { handler, ingest, slackClient, tools, vttText, working, WORKING_REFRESH } from "./server.mjs"

const listener = (name, extra = {}) => ({ name, thread: "", live: true, since: 1, ...extra })

test("a lone bot hears everything", () => {
  assert.deepEqual(route({ text: "can someone fix the build", listeners: [listener("Alice")] }), { to: ["Alice"], reason: "only", others: ["Alice"] })
})

test("with several bots, a named bot hears the message and the others do not", () => {
  const decision = route({ text: "bob, take this one", listeners: [listener("Alice"), listener("Bob", { since: 2 })] })
  assert.deepEqual(decision.to, ["Bob"])
  assert.equal(decision.reason, "named")
})

test("a name inside another word does not count", () => {
  assert.equal(route({ text: "the malice of it", listeners: [listener("Alice"), listener("Bob", { since: 2 })] }).reason, "hint")
})

test("with several bots and no name, only the longest listener is asked to offer the choice", () => {
  const decision = route({ text: "fix the build", listeners: [listener("Bob", { since: 5 }), listener("Alice", { since: 2 })] })
  assert.deepEqual(decision, { to: ["Alice"], reason: "hint", others: ["Bob", "Alice"] })
})

test("a reply in a thread goes to the bot that owns it", () => {
  const decision = route({ text: "yes please", listeners: [listener("Alice"), listener("Bob", { since: 2 })], owner: "Bob" })
  assert.deepEqual(decision.to, ["Bob"])
  assert.equal(decision.reason, "thread")
})

test("a bot that stopped polling does not count as present", () => {
  const decision = route({ text: "fix the build", listeners: [listener("Alice"), listener("Bob", { live: false })] })
  assert.deepEqual(decision, { to: ["Alice"], reason: "only", others: ["Alice"] })
})

test("nobody listening means nobody hears", () => {
  assert.deepEqual(route({ text: "hello", listeners: [] }).to, [])
})

const rig = (store = open(":memory:")) => {
  const posted = []
  const statuses = []
  const slack = {
    files: {},
    downloads: {},
    statusError: undefined,
    call: async (method, body) => {
      if (method === "chat.postMessage") return posted.push(body), { ts: `${1000 + posted.length}.000100` }
      if (method === "assistant.threads.setStatus") {
        if (slack.statusError) throw new Error(`Slack assistant.threads.setStatus failed: ${slack.statusError}`)
        return statuses.push(body), {}
      }
      if (method === "files.info") {
        if (!slack.files[body.file]) throw new Error("Slack files.info failed: file_not_found")
        return { file: slack.files[body.file] }
      }
      return {}
    },
    download: async (url) => slack.downloads[url](),
    userName: async (id) => `name-of-${id}`,
    channelName: async (id) => `#chan-${id}`,
    channelId: async (target) => target,
  }
  const config = { leaseSeconds: 60, people: ["BTEST"], peopleChannels: ["C0000001"], bearer: "token", fileMaxBytes: 1024 }
  return { store, slack, config, posted, statuses, catalog: tools(config, store, slack) }
}

test("listen, hear, post and follow the thread", async () => {
  const { store, slack, config, posted, catalog } = rig()
  const started = await catalog.slack_listen.run({ persona: "Alice", session: "s1", channels: ["C0000001"] })
  await ingest(config, store, slack, { type: "message", channel: "C0000001", channel_type: "channel", user: "U1", ts: "1.1", text: "please fix the build" })
  const first = await catalog.slack_poll.run({ persona: "Alice", session: "s1", cursor: started.cursor })
  assert.equal(first.events.length, 1)
  assert.equal(first.events[0].reason, "only")
  assert.equal(first.events[0].from, "name-of-U1")
  await catalog.slack_post.run({ persona: "Alice", channel: "C0000001", text: "on it", thread_ts: "1.1" })
  assert.equal(posted[0].username, "Alice")
  // A second bot joins; a reply in Alice's thread still goes to Alice only.
  await catalog.slack_listen.run({ persona: "Bob", session: "s2", channels: ["C0000001"] })
  await ingest(config, store, slack, { type: "message", channel: "C0000001", channel_type: "channel", user: "U1", ts: "1.2", thread_ts: "1.1", text: "thanks, also bump the version" })
  const second = await catalog.slack_poll.run({ persona: "Alice", session: "s1", cursor: first.cursor })
  assert.equal(second.events[0].reason, "thread")
  assert.deepEqual(second.events[0].others, ["Bob"])
  assert.equal((await catalog.slack_poll.run({ persona: "Bob", session: "s2", cursor: 0 })).events.length, 0)
})

test("messages from bots are ignored, except test bots in test channels, and a redelivery is handled once", async () => {
  const { store, slack, config, catalog } = rig()
  await catalog.slack_listen.run({ persona: "Alice", session: "s1", channels: ["C0000001", "C0000002"] })
  const message = (extra) => ({ type: "message", channel: "C0000001", channel_type: "channel", text: "hi", ...extra })
  await ingest(config, store, slack, message({ bot_id: "BOTHER", ts: "2.1" }))
  await ingest(config, store, slack, message({ bot_id: "BTEST", ts: "2.2" }))
  await ingest(config, store, slack, message({ bot_id: "BTEST", ts: "2.2" }))
  await ingest(config, store, slack, message({ bot_id: "BTEST", ts: "2.3", channel: "C0000002" }))
  await ingest(config, store, slack, message({ user: "U1", ts: "2.4", subtype: "channel_join" }))
  assert.deepEqual((await catalog.slack_poll.run({ persona: "Alice", session: "s1", cursor: 0 })).events.map((event) => event.ts), ["2.2"])
})

test("a name held by a running session is refused to another", async () => {
  const { catalog } = rig()
  await catalog.slack_listen.run({ persona: "Alice", session: "s1", channels: [] })
  await assert.rejects(catalog.slack_listen.run({ persona: "alice", session: "s2", channels: [] }), /in use/)
  await catalog.slack_unlisten.run({ persona: "Alice", session: "s1", all: true })
  await catalog.slack_listen.run({ persona: "alice", session: "s2", channels: [] })
})

test("MCP over HTTP: bearer token, tool list and a tool call", async () => {
  const { config, catalog } = rig()
  const server = http.createServer(handler(config, catalog)).listen(0)
  const url = `http://127.0.0.1:${server.address().port}/mcp`
  const rpc = (body, token = "token") =>
    fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) })
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "wrong")).status, 401)
  assert.equal((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202)
  const listed = await (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json()
  assert.ok(listed.result.tools.some((tool) => tool.name === "slack_post"))
  const called = await (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slack_bots", arguments: {} } })).json()
  assert.deepEqual(JSON.parse(called.result.content[0].text), { bots: [] })
  const failed = await (await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "slack_listen", arguments: { persona: "!" } } })).json()
  assert.equal(failed.result.isError, true)
  server.close()
})

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
const slackFile = (id, extra = {}) => ({ id, name: `${id}.png`, mimetype: "image/png", size: png.length, url_private_download: `https://files.example/${id}`, ...extra })
const served = (body, type = "image/png") => () => new Response(body, { headers: { "content-type": type } })

test("files in a heard message reach the bot, and a file shared where a bot listens downloads", async () => {
  const { store, slack, config, catalog } = rig()
  await catalog.slack_listen.run({ persona: "Alice", session: "s1", channels: ["C0000001"], threads: ["C0000009:5.5"] })
  const attached = { id: "F0000001", name: "screen.png", mimetype: "image/png", size: 76800, url_private: "https://files.example/x" }
  await ingest(config, store, slack, { type: "message", subtype: "file_share", channel: "C0000009", channel_type: "channel", user: "U1", ts: "5.6", thread_ts: "5.5", text: "see this", files: [attached] })
  const [event] = (await catalog.slack_poll.run({ persona: "Alice", session: "s1", cursor: 0 })).events
  assert.deepEqual(event.files, [{ id: "F0000001", name: "screen.png", mimetype: "image/png", size: 76800 }])
  // Seen in a heard thread, though nobody listens to the whole channel.
  slack.files.F0000001 = slackFile("F0000001", { channels: ["C0000009"] })
  slack.downloads["https://files.example/F0000001"] = served(png)
  const got = await catalog.slack_file.run({ file: "F0000001" })
  assert.deepEqual(Buffer.from(got.content_base64, "base64"), png)
  assert.equal(got.mimetype, "image/png")
  // Never seen, but shared in a channel a bot listens to.
  slack.files.F0000002 = slackFile("F0000002", { channels: ["C0000001"] })
  slack.downloads["https://files.example/F0000002"] = served(png)
  assert.equal((await catalog.slack_file.run({ file: "F0000002" })).size, png.length)
})

test("a file shared only where no bot listens is refused", async () => {
  const { slack, catalog } = rig()
  await catalog.slack_listen.run({ persona: "Alice", session: "s1", channels: ["C0000001"] })
  slack.files.F0000003 = slackFile("F0000003", { channels: ["C0000002"], ims: ["D0000001"] })
  slack.downloads["https://files.example/F0000003"] = () => assert.fail("must not download")
  await assert.rejects(catalog.slack_file.run({ file: "F0000003" }), /not shared in a channel, thread or direct message that a Factory bot listens to/)
  await assert.rejects(catalog.slack_file.run({ file: "../etc" }), /Slack file id/)
})

test("a file over the size limit is refused, by its listed size or while downloading", async () => {
  const { slack, catalog } = rig()
  await catalog.slack_listen.run({ persona: "Alice", session: "s1", channels: ["C0000001"] })
  slack.files.F0000004 = slackFile("F0000004", { channels: ["C0000001"], size: 5000 })
  slack.downloads["https://files.example/F0000004"] = () => assert.fail("must not download")
  await assert.rejects(catalog.slack_file.run({ file: "F0000004" }), /is 5 KB, larger than the 1 KB limit set by SLACK_FILE_MAX_BYTES/)
  slack.files.F0000005 = slackFile("F0000005", { channels: ["C0000001"] })
  slack.downloads["https://files.example/F0000005"] = served(Buffer.alloc(5000))
  await assert.rejects(catalog.slack_file.run({ file: "F0000005" }), /larger than/)
})

test("an HTML sign-in page instead of the file, or a missing scope, says files:read is missing", async () => {
  const { slack, catalog } = rig()
  await catalog.slack_listen.run({ persona: "Alice", session: "s1", dms: true })
  slack.files.F0000006 = slackFile("F0000006", { ims: ["D0000001"] })
  slack.downloads["https://files.example/F0000006"] = served("<!DOCTYPE html><html><body>Sign in</body></html>", "text/html; charset=utf-8")
  await assert.rejects(catalog.slack_file.run({ file: "F0000006" }), /lacks the files:read scope/)
  const call = slack.call
  slack.call = async (method) => (method === "files.info" ? Promise.reject(new Error("Slack files.info failed: missing_scope")) : call(method))
  await assert.rejects(catalog.slack_file.run({ file: "F0000006" }), /lacks the files:read scope/)
})

const clip = (id, transcription, extra = {}) => ({
  id,
  name: `${id}.m4a`,
  mimetype: "audio/mp4",
  size: png.length,
  url_private_download: `https://files.example/${id}`,
  subtype: "slack_audio",
  transcription,
  ...extra,
})
const vtt = "WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\n<v Ana>Please fix</v>\n\n2\n00:00:02.000 --> 00:00:04.500\nthe login &amp; signup bug.\n"

test("a voice note's transcript reaches the bot with the event and in the history", async () => {
  const { store, slack, config, catalog } = rig()
  await catalog.slack_listen.run({ persona: "Alice", session: "s1", channels: ["C0000001"] })
  const files = [
    clip("F0000010", { status: "complete", locale: "en-US", preview: { content: "Please fix the login", has_more: true } }),
    clip("F0000011", { status: "complete", locale: "en-US", preview: { content: "Thanks.", has_more: false } }),
    clip("F0000012", { status: "processing" }),
    clip("F0000013", { status: "none", preview: { content: "" } }),
  ]
  await ingest(config, store, slack, { type: "message", subtype: "file_share", channel: "C0000001", channel_type: "channel", user: "U1", ts: "6.1", text: "", files })
  const [event] = (await catalog.slack_poll.run({ persona: "Alice", session: "s1", cursor: 0 })).events
  const meta = { mimetype: "audio/mp4", size: png.length }
  assert.deepEqual(event.files, [
    { id: "F0000010", name: "F0000010.m4a", ...meta, transcript: "Please fix the login", transcript_truncated: true },
    { id: "F0000011", name: "F0000011.m4a", ...meta, transcript: "Thanks.", transcript_truncated: false },
    { id: "F0000012", name: "F0000012.m4a", ...meta, transcript_status: "processing" },
    { id: "F0000013", name: "F0000013.m4a", ...meta },
  ])
  const call = slack.call
  slack.call = async (method, body) => (method === "conversations.history" ? { messages: [{ ts: "6.1", user: "U1", text: "", files }] } : call(method, body))
  const history = await catalog.slack_history.run({ channel: "C0000001" })
  assert.deepEqual(history.messages[0].files, event.files)
})

test("slack_file returns the full transcript from the captions, with or without the content", async () => {
  const { slack, catalog } = rig()
  await catalog.slack_listen.run({ persona: "Alice", session: "s1", channels: ["C0000001"] })
  const transcription = { status: "complete", locale: "en-US", preview: { content: "Please fix", has_more: true } }
  slack.files.F0000020 = clip("F0000020", transcription, { channels: ["C0000001"], vtt: "https://files.example/F0000020.vtt" })
  slack.downloads["https://files.example/F0000020"] = served(png, "audio/mp4")
  slack.downloads["https://files.example/F0000020.vtt"] = served(vtt, "text/vtt")
  const got = await catalog.slack_file.run({ file: "F0000020" })
  assert.equal(got.transcript, "Please fix the login & signup bug.")
  assert.equal(got.transcript_truncated, false)
  assert.equal(got.transcript_status, "complete")
  assert.deepEqual(Buffer.from(got.content_base64, "base64"), png)
  // Without the content, even a clip whose download would fail still gives its transcript.
  slack.downloads["https://files.example/F0000020"] = () => assert.fail("must not download")
  assert.deepEqual(await catalog.slack_file.run({ file: "F0000020", content: false }), {
    id: "F0000020",
    name: "F0000020.m4a",
    mimetype: "audio/mp4",
    size: png.length,
    transcript_status: "complete",
    transcript: "Please fix the login & signup bug.",
    transcript_truncated: false,
  })
  // Captions given inline are read as they are.
  slack.files.F0000021 = clip("F0000021", transcription, { channels: ["C0000001"], vtt })
  assert.equal((await catalog.slack_file.run({ file: "F0000021", content: false })).transcript, "Please fix the login & signup bug.")
  // A preview Slack did not cut short is the whole transcript already.
  slack.files.F0000022 = clip("F0000022", { status: "complete", preview: { content: "Thanks.", has_more: false } }, { channels: ["C0000001"], vtt: "https://files.example/F0000022.vtt" })
  slack.downloads["https://files.example/F0000022.vtt"] = () => assert.fail("must not download")
  assert.equal((await catalog.slack_file.run({ file: "F0000022", content: false })).transcript, "Thanks.")
})

test("slack_file falls back to the preview when the captions cannot be read, and says when there is no transcript", async () => {
  const { slack, catalog } = rig()
  await catalog.slack_listen.run({ persona: "Alice", session: "s1", channels: ["C0000001"] })
  const transcription = { status: "complete", preview: { content: "Please fix", has_more: true } }
  slack.files.F0000030 = clip("F0000030", transcription, { channels: ["C0000001"], vtt: "https://files.example/F0000030.vtt" })
  slack.downloads["https://files.example/F0000030.vtt"] = () => new Response("gone", { status: 404 })
  const got = await catalog.slack_file.run({ file: "F0000030", content: false })
  assert.equal(got.transcript, "Please fix")
  assert.equal(got.transcript_truncated, true)
  // Captions over the size limit are not read either.
  slack.downloads["https://files.example/F0000030.vtt"] = served("WEBVTT\n\n00:00.000 --> 00:01.000\n" + "x".repeat(5000), "text/vtt")
  assert.equal((await catalog.slack_file.run({ file: "F0000030", content: false })).transcript, "Please fix")
  slack.files.F0000031 = clip("F0000031", { status: "processing" }, { channels: ["C0000001"] })
  assert.deepEqual(await catalog.slack_file.run({ file: "F0000031", content: false }), {
    id: "F0000031",
    name: "F0000031.m4a",
    mimetype: "audio/mp4",
    size: png.length,
    transcript_status: "processing",
  })
  slack.files.F0000032 = slackFile("F0000032", { channels: ["C0000001"] })
  assert.equal("transcript_status" in (await catalog.slack_file.run({ file: "F0000032", content: false })), false)
})

test("captions become plain text", () => {
  assert.equal(vttText(vtt), "Please fix the login & signup bug.")
  assert.equal(vttText("WEBVTT\r\n\r\nNOTE a comment --> here\r\n\r\n00:01.000 --> 00:02.000 align:start\r\nline one\r\nline two\r\n"), "line one line two")
  assert.equal(vttText("not captions"), "")
  assert.equal(vttText("WEBVTT\n\n00:01.000 --> 00:02.000\n<b>nested</b> &amp;lt; kept\n"), "nested &lt; kept")
})

// The working status. Date is mocked so the hour limit and the polling grace can pass.
const workingRig = async (t, store) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 })
  const r = rig(store)
  await r.catalog.slack_listen.run({ persona: "Alice", session: "s1", channels: ["C0000001"] })
  const minutes = async (n, poll = true) => {
    for (let i = 0; i < n; i++) {
      t.mock.timers.tick(60_000)
      if (poll) await r.catalog.slack_poll.run({ persona: "Alice", session: "s1", cursor: 0 })
    }
  }
  const sweep = () => working(r.store, r.slack, () => undefined).sweep()
  return { ...r, minutes, sweep }
}
const alice = { persona: "Alice", session: "s1", channel: "C0000001", thread_ts: "1.1" }
const shown = (statuses) => statuses.map((body) => body.status)

test("working sets the thread status under the bot's name, and the timer refreshes it", async (t) => {
  const { catalog, statuses, store, minutes, sweep } = await workingRig(t)
  const set = await catalog.slack_working.run(alice)
  assert.deepEqual(set, { persona: "Alice", channel: "C0000001", thread_ts: "1.1", working: true, text: "is working on it" })
  assert.deepEqual(statuses, [{ channel_id: "C0000001", thread_ts: "1.1", status: "is working on it", username: "Alice" }])
  await minutes(WORKING_REFRESH / 60)
  await sweep()
  assert.deepEqual(statuses[1], statuses[0])
  await catalog.slack_working.run({ ...alice, text: "is running the tests" })
  assert.equal(statuses.at(-1).status, "is running the tests")
  assert.equal(store.working().length, 1)
})

test("working --off clears the status, and so does a post by the bot in the thread", async (t) => {
  const { catalog, statuses, store, sweep } = await workingRig(t)
  await catalog.slack_working.run(alice)
  assert.deepEqual(await catalog.slack_working.run({ ...alice, off: true }), { persona: "Alice", channel: "C0000001", thread_ts: "1.1", working: false })
  assert.deepEqual(statuses.at(-1), { channel_id: "C0000001", thread_ts: "1.1", status: "" })
  assert.equal(store.working().length, 0)
  await catalog.slack_working.run(alice)
  const post = await catalog.slack_post.run({ persona: "Alice", channel: "C0000001", thread_ts: "1.1", text: "On it." })
  assert.equal(post.warning, undefined)
  assert.equal(store.working().length, 0)
  const count = statuses.length
  await sweep()
  assert.equal(statuses.length, count, "nothing left to refresh")
  // A post elsewhere leaves a status alone, and a post with no status calls nothing.
  await catalog.slack_working.run(alice)
  await catalog.slack_post.run({ persona: "Alice", channel: "C0000001", thread_ts: "9.9", text: "other" })
  await catalog.slack_post.run({ persona: "Alice", channel: "C0000001", text: "top level" })
  assert.equal(store.working().length, 1)
  assert.equal(statuses.length, count + 1)
})

test("a status ends after its hour, even while the bot keeps polling", async (t) => {
  const { catalog, statuses, store, minutes, sweep } = await workingRig(t)
  await catalog.slack_working.run(alice)
  await minutes(59)
  await sweep()
  assert.equal(statuses.at(-1).status, "is working on it")
  await minutes(1)
  await sweep()
  assert.deepEqual(statuses.at(-1), { channel_id: "C0000001", thread_ts: "1.1", status: "" })
  assert.equal(store.working().length, 0)
})

test("a status ends when the bot's session stops polling", async (t) => {
  const { catalog, statuses, store, minutes, sweep } = await workingRig(t)
  await catalog.slack_working.run(alice)
  await minutes(4, false)
  await sweep()
  assert.equal(statuses.at(-1).status, "is working on it", "still inside the grace")
  await minutes(1, false)
  await sweep()
  assert.equal(statuses.at(-1).status, "")
  assert.equal(store.working().length, 0)
})

test("stopping the bot clears its statuses", async (t) => {
  const { catalog, statuses, store } = await workingRig(t)
  await catalog.slack_working.run(alice)
  await catalog.slack_working.run({ ...alice, thread_ts: "2.2" })
  await catalog.slack_unlisten.run({ persona: "Alice", session: "s1", all: true })
  assert.deepEqual(statuses.slice(-2).map((body) => [body.thread_ts, body.status]), [["2.2", ""], ["1.1", ""]])
  assert.equal(store.working().length, 0)
})

test("statuses survive a restart and the timer sends them again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "slack-working-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "slack.db")
  const first = await workingRig(t, open(file))
  await first.catalog.slack_working.run({ ...alice, text: "is deploying" })
  // A new server process on the same database.
  const second = rig(open(file))
  await working(second.store, second.slack, () => undefined).sweep()
  assert.deepEqual(second.statuses, [{ channel_id: "C0000001", thread_ts: "1.1", status: "is deploying", username: "Alice" }])
})

test("two bots in one thread: the newest status shows, and the other comes back when it ends", async (t) => {
  const { catalog, statuses, minutes, sweep } = await workingRig(t)
  await catalog.slack_listen.run({ persona: "Bob", session: "s2", channels: ["C0000001"] })
  await catalog.slack_working.run(alice)
  t.mock.timers.tick(1000)
  await catalog.slack_working.run({ ...alice, persona: "Bob", session: "s2", text: "is reviewing" })
  await catalog.slack_poll.run({ persona: "Bob", session: "s2", cursor: 0 })
  await minutes(1)
  await sweep()
  assert.deepEqual([statuses.at(-1).username, statuses.at(-1).status], ["Bob", "is reviewing"], "one refresh per thread, the newest")
  await catalog.slack_post.run({ persona: "Bob", channel: "C0000001", thread_ts: "1.1", text: "done" })
  assert.deepEqual([statuses.at(-1).username, statuses.at(-1).status], ["Alice", "is working on it"])
})

test("working is refused outside a thread, and a Slack failure is a warning that never fails a post", async (t) => {
  const { catalog, statuses, store, slack, posted } = await workingRig(t)
  await assert.rejects(catalog.slack_working.run({ ...alice, thread_ts: undefined }), /only in a thread/)
  await assert.rejects(catalog.slack_working.run({ ...alice, thread_ts: "" }), /only in a thread/)
  await assert.rejects(catalog.slack_working.run({ ...alice, channel: "D0000001" }), /not supported yet/)
  assert.equal(statuses.length, 0)
  slack.statusError = "channel_not_found"
  const refused = await catalog.slack_working.run(alice)
  assert.equal(refused.working, false)
  assert.match(refused.warning, /channel_not_found/)
  assert.equal(store.working().length, 0)
  slack.statusError = undefined
  await catalog.slack_working.run(alice)
  slack.statusError = "ratelimited"
  const post = await catalog.slack_post.run({ persona: "Alice", channel: "C0000001", thread_ts: "1.1", text: "done" })
  assert.equal(posted.length, 1)
  assert.match(post.warning, /working status: .*ratelimited/)
})

test("a clear reaches Slack with an empty status in the form body, and other empty values are still left out", async (t) => {
  const requests = []
  const api = http
    .createServer(async (request, response) => {
      let raw = ""
      for await (const chunk of request) raw += chunk
      requests.push({ method: request.url.slice(1), body: new URLSearchParams(raw) })
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ ok: true, ts: "7.7" }))
    })
    .listen(0)
  t.after(() => api.close())
  const config = { api: `http://127.0.0.1:${api.address().port}`, botToken: "xoxb-test", leaseSeconds: 60, people: [], peopleChannels: [] }
  const store = open(":memory:")
  const catalog = tools(config, store, slackClient(config, store))
  await catalog.slack_working.run(alice)
  await catalog.slack_working.run({ ...alice, off: true })
  await catalog.slack_post.run({ persona: "Alice", channel: "C0000001", thread_ts: "", text: "top level" })
  const statuses = requests.filter((r) => r.method === "assistant.threads.setStatus").map((r) => Object.fromEntries(r.body))
  assert.deepEqual(statuses, [
    { channel_id: "C0000001", thread_ts: "1.1", status: "is working on it", username: "Alice" },
    { channel_id: "C0000001", thread_ts: "1.1", status: "" },
  ])
  const post = requests.find((r) => r.method === "chat.postMessage").body
  assert.equal(post.has("thread_ts"), false)
})
