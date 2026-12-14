#!/usr/bin/env bash
# Skills need no command of their own: `factory-addons skills add <repo>` links a repository's skills into
# ~/.factory/skills, which every harness reads.
set -euo pipefail
mkdir -p "$HOME/.factory/skills"
