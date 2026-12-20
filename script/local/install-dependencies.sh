#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

export PATH="$PWD/node_modules/.local-bun/node_modules/@oven/bun-linux-x64/bin:$PATH"
exec node_modules/.local-bun/node_modules/@oven/bun-linux-x64/bin/bun install --frozen-lockfile --ignore-scripts
