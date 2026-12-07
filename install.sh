#!/usr/bin/env bash
set -euo pipefail

REPO_SLUG="Tangchen2016/prism-addons"
REPO_HTTPS="https://github.com/${REPO_SLUG}.git"
REPO_SSH="git@github.com:${REPO_SLUG}.git"
DST_DIR="${HOME}/.gemini/antigravity/prism-addons"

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

if ! command -v node >/dev/null 2>&1; then
  echo "[prism-addons] Error: Node.js (>= 22) is required." >&2
  exit 1
fi

SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

TMP_DIR=""
cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/addons.js" && -f "$SCRIPT_DIR/ctl.mjs" ]]; then
  SRC_DIR="$SCRIPT_DIR"
  echo "[prism-addons] Installing from local directory: $SRC_DIR"
else
  TMP_DIR="$(mktemp -d)"
  SRC_DIR="$TMP_DIR/repo"
  echo "[prism-addons] Fetching ${REPO_SLUG}..."
  if command -v git >/dev/null 2>&1 && git clone --depth=1 "$REPO_HTTPS" "$SRC_DIR" >/dev/null 2>&1; then
    :
  elif command -v git >/dev/null 2>&1 && git clone --depth=1 "$REPO_SSH" "$SRC_DIR" >/dev/null 2>&1; then
    :
  else
    echo "[prism-addons] Error: failed to clone ${REPO_SLUG}. Ensure git and network access are available." >&2
    exit 1
  fi
fi

mkdir -p "$DST_DIR"
for f in "${FILES[@]}"; do
  cp "$SRC_DIR/$f" "$DST_DIR/$f"
done

if [[ ! -f "$DST_DIR/config.json" ]]; then
  cp "$SRC_DIR/config.example.json" "$DST_DIR/config.json"
  echo "[prism-addons] Created default config: $DST_DIR/config.json"
else
  echo "[prism-addons] Preserved existing config: $DST_DIR/config.json"
fi

if [[ -d "$SRC_DIR/.git" ]] && command -v git >/dev/null 2>&1; then
  COMMIT_SHA="$(git -C "$SRC_DIR" rev-parse HEAD 2>/dev/null || true)"
  COMMIT_MSG="$(git -C "$SRC_DIR" log -1 --pretty=%s 2>/dev/null || true)"
  if [[ -n "$COMMIT_SHA" ]]; then
    node -e "const fs=require('fs');fs.writeFileSync(process.argv[1],JSON.stringify({sha:process.argv[2],message:process.argv[3],updatedAt:new Date().toISOString()},null,2)+'\n');" "$DST_DIR/.version.json" "$COMMIT_SHA" "$COMMIT_MSG"
  fi
fi

echo "[prism-addons] Installing & reloading background service..."
node "$DST_DIR/ctl.mjs" install
echo "[prism-addons] Done."
