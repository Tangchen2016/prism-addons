#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
DST_DIR="${HOME}/.gemini/antigravity/prism-addons"

mkdir -p "$DST_DIR"

FILES=(
  package.json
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

if [[ -d "$SRC_DIR/.git" ]] && command -v git >/dev/null 2>&1; then
  COMMIT_SHA="$(git -C "$SRC_DIR" rev-parse HEAD 2>/dev/null || true)"
  COMMIT_MSG="$(git -C "$SRC_DIR" log -1 --pretty=%s 2>/dev/null || true)"
  if [[ -n "$COMMIT_SHA" ]]; then
    node -e "const fs=require('fs');fs.writeFileSync(process.argv[1],JSON.stringify({sha:process.argv[2],message:process.argv[3],updatedAt:new Date().toISOString()},null,2)+'\n');" "$DST_DIR/.version.json" "$COMMIT_SHA" "$COMMIT_MSG"
  fi
fi

echo "[sync] Reloading prism-addons service..."
node "$DST_DIR/ctl.mjs" reload
