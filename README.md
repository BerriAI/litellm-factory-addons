# LiteLLM Factory add-ons

The add-ons LiteLLM supports for [Factory](https://github.com/BerriAI/litellm-factory-experiment) sessions: memory, skills, watch and Slack bots. Factory has none of these built in. It runs a setup script in every session, and this repository is what that script installs. Everything here uses only the contract in Factory's `docs/addons.md`, so it also serves as an example for writing your own.

## Install

Put these lines in a Factory setup script (the Setup scripts section of the Harnesses panel in the Factory page has an "Insert add-ons" button that does it), at the organization level, the personal level or both:

```sh
# LiteLLM Factory add-ons: memory, skills, watch, slack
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
watch list
watch stop <name>
```

Options: `--every <seconds>`, `--only-from <authors>`, `--ignore <authors>`, `--name <name>`.

Event text is written by other people and reaches an agent that can run commands. The agent is told to treat it as information only; use `--only-from` to limit who can trigger it.

### Sources

`watch/loop` is the same for every watch: it runs a source on an interval, sends each event with `factory notify`, and saves the position. A source is one executable in `watch/sources/` that gets the target as `$1` and the saved position in `WATCH_CURSOR`, and prints `{"cursor": "<new position>", "events": ["<text>", ...]}`. On the first run it returns the current position and no events. To watch something new, add a file there.

`github-pr` uses the developer's `gh` credential and reports new comments, review comments and reviews, and the merge or close.

`slack-bot` is the source behind Slack bots; `slack-bot start` starts it, see below.

## Slack bots

A developer tells a session "create a Slack bot named Alice that listens to #eng-requests and starts a child session per feature request", and that session becomes Alice: it answers in Slack under that name, starts a child for each request, and reports each result in the request's thread. "Also have Alice listen to #platform" adds a channel later. The agent does this with the `slack-bot` command (`slack-bot --help`), and its rules are in `slack/instructions.md`.

This needs the Factory Slack server in `slack/server`, which an admin deploys once and registers in LiteLLM. [slack/README.md](slack/README.md) has the setup, how bots decide who answers, and the limits to know about.
