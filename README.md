# LiteLLM Factory add-ons

The add-ons LiteLLM supports for [Factory](https://github.com/BerriAI/litellm-factory-experiment) sessions: memory, skills and watch. Factory has none of these built in. It runs a setup script in every session, and this repository is what that script installs. Everything here uses only the contract in Factory's `docs/addons.md`, so it also serves as an example for writing your own.

## Install

Put these lines in a Factory setup script (Session setup in the Factory page has an "Insert add-ons" button that does it), at the organization level, the personal level or both:

```sh
# LiteLLM Factory add-ons: memory, skills, watch
curl -fsSL https://raw.githubusercontent.com/BerriAI/litellm-factory-addons/main/install.sh | bash
```

Running them twice does no harm. The installer follows `main`, so a commit to `main` reaches every session whose setup runs after it. A session runs its setup once per disk and again when the script text changes; `factory-addons update` refreshes a session by hand.

Then add the lines for what you want, below the installer:

```sh
factory-addons skills add <owner/skills-repository>
factory-addons memory use <owner/private-memory-repository>
```

Private repositories are cloned with the GitHub credential the developer saved under Repository access in Factory.

## Memory

`factory-addons memory use <repo>` makes a git repository the developer's memory and tells the agent to use the `memory` command: `memory search <words>`, `memory list`, `memory show <file>`, `memory add --title ... "<text>"` and `memory rm <file>`. Each memory is one Markdown file under `memories/<year>/<month>/`, and `add` pulls, commits and pushes with retries, so sessions that save at the same time do not conflict. Until a repository is chosen the agent is told nothing about memory.

## Skills

`factory-addons skills add <repo> [dir]` clones a repository and links every folder that has a `SKILL.md` into `~/.factory/skills`, which Claude Code, Codex and OpenCode all read. Run it once per repository.

## Watch

`watch <source> <target>` starts a background job that polls the source and wakes the agent with a message for each new event. The agent ends its turn after starting a watch; nothing calls the model while there is nothing new. A watch keeps its session's machine running, and Factory limits how many sessions a developer can hold awake.

```sh
watch github-pr BerriAI/litellm#123
watch slack-channel engineering --as Alice
watch slack-thread <message link>
watch slack-dms --as Alice
watch list
watch stop <name>
```

Options: `--every <seconds>`, `--only-from <authors>`, `--ignore <authors>`, `--name <name>`.

Event text is written by other people and reaches an agent that can run commands. The agent is told to treat it as information only; use `--only-from` to limit who can trigger it.

### Sources

`watch/loop` is the same for every watch: it runs a source on an interval, sends each event with `factory notify`, and saves the position. A source is one executable in `watch/sources/` that gets the target as `$1` and the saved position in `WATCH_CURSOR`, and prints `{"cursor": "<new position>", "events": ["<text>", ...]}`. On the first run it returns the current position and no events. To watch something new, add a file there.

`github-pr` uses the developer's `gh` credential and reports new comments, review comments and reviews, and the merge or close.

The Slack sources are experimental and have not been run against a real workspace. They hold no Slack token: they call a Slack MCP server through the LiteLLM gateway with the session's key, so an admin adds a Slack server with a bot token in the LiteLLM dashboard once and gives keys access to it. The agent answers through the same server's tools. The server id and tool names default to those of the reference Slack server and can be changed in `~/.factory/watch/slack.json` (see `watch/lib/slack`). `slack-dms` needs a server with a tool that lists the bot's direct-message conversations.
