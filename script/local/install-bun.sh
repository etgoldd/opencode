#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

version=$(node -p 'require("./package.json").packageManager.split("@")[1]')
npm install --prefer-offline --no-save --prefix "$PWD/node_modules/.local-bun" "@oven/bun-linux-x64@$version"
node_modules/.local-bun/node_modules/@oven/bun-linux-x64/bin/bun --version
