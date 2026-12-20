#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

bin="$HOME/.local/bin"
lib="$HOME/.local/lib/opencode-gamemaker"
bun="$PWD/node_modules/.local-bun/node_modules/@oven/bun-linux-x64/bin/bun"
preload="$PWD/packages/cli/node_modules/@opentui/solid/scripts/preload.js"
if [[ ! -x "$bun" || ! -f "$preload" ]]; then
  echo 'Run install-bun.sh and install-dependencies.sh first.' >&2
  exit 1
fi
if [[ -e "$bin/opencode" || -L "$bin/opencode" ]]; then
  if [[ -L "$bin/opencode" || ! -f "$bin/opencode" ]] || ! grep -Fq "opencode-gamemaker/start.ts" "$bin/opencode"; then
    echo "Move the existing $bin/opencode aside before installing." >&2
    exit 1
  fi
fi

mkdir -p "$bin" "$lib"
# The CLI restarts its entrypoint for the server without forwarding --preload.
node - "$preload" "$PWD/packages/cli/src/index.ts" > "$lib/start.ts" <<'JS'
console.log(`import ${JSON.stringify(process.argv[2])}`)
console.log(`await import(${JSON.stringify(process.argv[3])})`)
JS
{
  echo '#!/usr/bin/env bash'
  echo 'set -euo pipefail'
  printf 'export PATH=%q:"$PATH"\n' "${bun%/*}"
  printf 'exec %q %q "$@"\n' "$bun" "$lib/start.ts"
} > "$bin/opencode"
chmod 755 "$bin/opencode"
echo "Installed $bin/opencode for $PWD"
