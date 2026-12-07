#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
DST_DIR="${HOME}/.gemini/antigravity/prism-addons"

mkdir -p "$DST_DIR"

FILES=(
  addons.js
  addons.css
  daemon.mjs
  ctl.mjs
  preview-reader.mjs
  title-generator.mjs
  agy-openai-bridge.mjs
)

for f in "${FILES[@]}"; do
  cp "$SRC_DIR/$f" "$DST_DIR/$f"
done

if [[ ! -f "$DST_DIR/config.json" ]]; then
  cp "$SRC_DIR/config.example.json" "$DST_DIR/config.json"
  echo "[sync] Created default config at $DST_DIR/config.json"
else
  echo "[sync] Preserved existing $DST_DIR/config.json"
fi

echo "[sync] Reloading prism-addons service..."
node "$DST_DIR/ctl.mjs" reload
