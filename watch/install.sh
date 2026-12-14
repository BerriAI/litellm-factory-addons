#!/usr/bin/env bash
# Puts the `watch` command on the PATH and tells the agent how to use it.
set -euo pipefail
here="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
ln -sfn "$here/bin/watch" "$HOME/.factory/bin/watch"
cp "$here/instructions.md" "$HOME/.factory/instructions.d/60-watch.md"
