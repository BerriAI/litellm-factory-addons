#!/usr/bin/env bash
# Puts the `memory` command on the PATH. The agent is told about memory only once a repository is chosen with
# `factory-addons memory use <repo>`.
set -euo pipefail
here="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
ln -sfn "$here/bin/memory" "$HOME/.factory/bin/memory"
if [ -s "$HOME/.factory/memory/remote" ]; then cp "$here/instructions.md" "$HOME/.factory/instructions.d/50-memory.md"; fi
