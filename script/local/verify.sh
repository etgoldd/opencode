#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

if [[ $(command -v opencode || true) != "$HOME/.local/bin/opencode" ]]; then
  echo 'Put $HOME/.local/bin first on PATH and retry.' >&2
  exit 1
fi
grep -Fq "$PWD/packages/cli/src/index.ts" "$HOME/.local/lib/opencode-gamemaker/start.ts"
cd /tmp
opencode --version
exec opencode --standalone
