#!/usr/bin/env bash
# Installs the LiteLLM Factory add-ons (memory, skills, watch) into a Factory session. Meant for a session setup script:
#
#   curl -fsSL https://raw.githubusercontent.com/BerriAI/litellm-factory-addons/main/install.sh | bash
#
# Safe to run more than once: a second run brings the checkout up to date and links the same files again.
set -euo pipefail
repo="${FACTORY_ADDONS_REPO:-https://github.com/BerriAI/litellm-factory-addons}"
ref="${FACTORY_ADDONS_REF:-main}"
dir="$HOME/.factory/addons"
if [ -d "$dir/.git" ]; then
  if git -C "$dir" fetch -q --depth 1 origin "$ref"; then
    git -C "$dir" reset -q --hard FETCH_HEAD
  else
    echo "factory-addons: could not reach $repo; keeping the copy already here" >&2
  fi
else
  mkdir -p "$(dirname "$dir")"
  git clone -q --depth 1 -b "$ref" "$repo" "$dir"
fi
exec "$dir/bin/factory-addons" setup
