#!/usr/bin/env bash
# Puts the `slack-bot` command on the PATH and tells the agent how to be a Slack bot.
set -euo pipefail
here="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
ln -sfn "$here/bin/slack-bot" "$HOME/.factory/bin/slack-bot"
cp "$here/instructions.md" "$HOME/.factory/instructions.d/70-slack-bot.md"
