# Slack bots for Factory

A reference implementation to copy or change. It has two parts: a small server that is the only thing holding Slack credentials, and a command that turns a Factory session into a bot.

```
Slack  <--Socket Mode-->  Factory Slack server  <--MCP over HTTP-->  LiteLLM gateway  <--session key-->  slack-bot in a session
```

One Slack app ("Factory") is shared by every bot. A bot is a name (a persona) held by one long-running Factory session; its messages are posted by the shared app under that name. Sessions never see a Slack token: they call the server's tools through LiteLLM's MCP gateway with their own LiteLLM key.

## Set up, once per workspace

Create a Slack app from `server/manifest.yaml` at api.slack.com/apps, install it, and take two values: the Bot User OAuth Token (`xoxb-`), and an app-level token with the `connections:write` scope (`xapp-`). The app uses Socket Mode, so Slack needs no public address for it.

The manifest's bot scopes are what the server uses: reading and joining channels, private channels and direct messages (`channels:*`, `groups:*`, `im:*`, `app_mentions:read`), posting under a bot's name (`chat:write`, `chat:write.customize`), looking up names (`users:read`), and downloading files people post (`files:read`). An app created before `files:read` was added needs it added and the app reinstalled; until then file downloads fail with an error that says so.

Run the server. It is three files with no dependencies beyond Node 24. `server/Dockerfile` builds an image and `server/kubernetes.yaml` runs it as one replica with a small disk, reachable only from the LiteLLM gateway's pods. It reads `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` and `MCP_BEARER_TOKEN` (a long random string that LiteLLM must present) from the environment, and optionally `SLACK_FILE_MAX_BYTES`, the largest file it downloads (10 MB by default).

Register it in LiteLLM under MCP Servers: name `slack`, transport HTTP, URL `http://factory-slack.factory-slack.svc.cluster.local:8080/mcp`, bearer token authentication with the `MCP_BEARER_TOKEN` value. Give the keys or teams of the developers who may run bots access to it. Sessions whose server has another name set `FACTORY_SLACK_SERVER`.

## What a developer does

In a Factory session with the add-ons installed: "Create a Slack bot named Alice that listens to #eng-requests and #platform and starts a child session per feature request." The agent runs `slack-bot start Alice eng-requests platform`, asks the permission question below, and goes idle. Messages wake it within about five seconds. Later: "also have Alice listen to #support", or a thread link, or direct messages to the app.

People address a bot by typing its name in plain text ("Alice, can you ..."). `@Factory` mentions the shared app, not one bot.

## Who answers

The server knows every bot and where each listens, so the part that must not be guessed is a fact handed to the agent with each message:

| Situation | Who hears the message | What the bot does |
|---|---|---|
| One bot listens there | That bot | Takes anything that asks for work; stays quiet on ordinary conversation |
| A bot's name is in the message | The named bot or bots | Answers |
| A reply in a thread a bot posted in, or was told to watch | That bot | Answers |
| Several bots, nobody named | The one that has listened there longest | If the message asks for work, posts one line naming the bots; otherwise nothing |

A bot counts as present while its session's watch job is polling; one that has not polled for a minute is treated as gone. A name belongs to the first running session that claims it.

Messages from bots and apps are ignored, so bots cannot answer each other in a loop. `SLACK_TREAT_AS_PEOPLE` (bot or user ids) with `SLACK_TREAT_AS_PEOPLE_CHANNELS` (channel ids) makes an exception for automated tests.

## Permission to open pull requests

Child sessions run with the developer's GitHub credential, so anyone who can write where a bot listens could otherwise have code changed and a pull request opened as that developer. Right after a bot starts, the agent asks the developer whether people other than the developer may do that. The answer is no until the developer says yes in the session, it is kept in the bot's ledger (`~/.factory/slack-bot/ledger.md`) so it survives context compaction, and it covers places added later. While it is no, others get investigation and answers only.

## Limits to know about

Access is per server, not per channel or per developer. LiteLLM decides which keys may use the Slack server; it does not tell the server who is calling. Any developer with access can read every channel the Factory app is in and can post under any bot name. Keep the app out of channels that not all of those developers should read.

The pull request permission is an instruction to the agent, not an enforced control. A child started for someone else's request still holds the developer's GitHub credential and is only told not to use it for writes.

Files posted in a message (screenshots, mostly) are listed with it by id, name, type and size, and `slack-bot file <id>` downloads one into the session so the agent can look at it. A voice note or video clip that Slack has transcribed is listed with the short transcript Slack attaches to the file, marked when Slack cut it short. `slack-bot file <id>` also prints the full transcript, read from the clip's WebVTT captions when Slack has them, and `slack-bot file <id> --transcript` prints only that, without downloading the clip (the `slack_file` tool with `content: false`). A clip Slack has not transcribed has no transcript line. The server only hands out files shared in a channel, thread or direct message that some bot listens to, and refuses files over the size limit.

`slack-bot working <channel> --thread <ts> [text]` shows a status under a thread, "Alice is working on it" by default, through Slack's `assistant.threads.setStatus` (the `slack_working` tool; `--off` clears it). It needs only `chat:write`. The server keeps each status in its database and sends it again every minute, since Slack drops one after two minutes. A status ends when the bot posts in that thread (Slack clears it on any reply from the app), when `--off` is run, an hour after it was last set, when the bot's session has not polled for five minutes, or when the bot stops; it survives a server restart. Slack shows one status per thread for the whole app, so when two bots set one in the same thread the newest shows, and the other comes back when it ends. Statuses work in channel threads only, not at the top level of a channel or in direct messages. If Slack refuses a status, the command and `slack-bot say` report a warning; a post never fails because of it.

The hint in a shared channel is posted by an agent, so it waits if that agent is in the middle of something.

Each bot keeps one session's machine running, which counts toward Factory's limit on sessions a developer can hold awake. Deleting the bot's session deletes its children.

Not handled: reactions, slash commands, and a separate `@mention` per bot (that needs one Slack app per bot).
