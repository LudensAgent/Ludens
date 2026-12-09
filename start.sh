#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[Ludens Agent] Node.js 22+ is required. Please install from https://nodejs.org/"
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "[Ludens Agent] Installing dependencies for the first time..."
  npm install
fi

exec node scripts/setup.mjs "$@"
