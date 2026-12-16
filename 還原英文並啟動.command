#!/bin/zsh
set -euo pipefail

script_dir=${0:A:h}
node_bin=$(command -v node || true)

if [[ -z "$node_bin" ]]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [[ -x "$candidate" ]]; then
      node_bin="$candidate"
      break
    fi
  done
fi

if [[ -z "$node_bin" ]]; then
  print -u2 -- '找不到 Node.js（需要 Node >= 20）。請先安裝 Node.js 並在專案目錄執行 npm install。'
  exit 1
fi

if [[ ! -d "$script_dir/node_modules/ooz-wasm" ]]; then
  print -u2 -- '尚未安裝依賴，請先於專案目錄執行 npm install。'
  exit 1
fi

for launcher in \
  "$script_dir/繁中套用並啟動.command" \
  "$script_dir/還原英文並啟動.command"; do
  if [[ -f "$launcher" ]]; then
    /usr/bin/xattr -d com.apple.quarantine "$launcher" >/dev/null 2>&1 || true
  fi
done

exec "$node_bin" "$script_dir/src/cli.mjs" restore --launch "$@"
