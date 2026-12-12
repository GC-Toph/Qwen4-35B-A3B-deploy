#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
need curl
if [[ ! -x "$LLAMA_BIN" || "${FORCE_INSTALL:-0}" == 1 ]]; then
  [[ "$LLAMA_BIN" == "$HOME/.llama-app/llama" ]] || { echo 'Custom LLAMA_BIN: install it manually first.' >&2; exit 1; }
  installer="$DATA_DIR/llama-install.sh"
  curl --fail --location --retry 3 https://llama.app/install.sh -o "$installer"
  echo "Installer saved at $installer (review it before running if required by your server policy)."
  if [[ "${REVIEW_ONLY:-0}" == 1 ]]; then exit 0; fi
  sh "$installer"
fi
resolve_llama
"$LLAMA_BIN" version | tee "$DATA_DIR/llama-version.txt"
devices=$("$LLAMA_BIN" serve --list-devices 2>&1) || { printf '%s\n' "$devices"; exit 1; }
printf '%s\n' "$devices"
if ! grep -Ei 'CUDA[0-9]|CUDA[[:space:]]*:' <<< "$devices" >/dev/null; then
  echo 'CUDA GPU not detected by llama; do not start CPU-only by mistake. See README.' >&2; exit 1
fi
