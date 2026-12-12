#!/usr/bin/env bash
set -euo pipefail
umask 077
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT/config.env"
DATA_DIR="$ROOT/data"   # fixed: data lives under the project directory
[[ "$QUANT" =~ ^UD-(Q4_K_(M|S|XL)|IQ4_(XS|NL))$ ]] || { echo 'Unsupported Q4 quant' >&2; exit 1; }
[[ "$VISION" == 0 || "$VISION" == 1 ]] || { echo 'VISION must be 0 or 1' >&2; exit 1; }
MODEL_DIR="$DATA_DIR/models/$QUANT"
KEY_FILE="$DATA_DIR/api.key"
mkdir -p "$DATA_DIR" "$MODEL_DIR" "$DATA_DIR/logs"
need() { command -v "$1" >/dev/null || { echo "Missing command: $1" >&2; exit 1; }; }
resolve_llama() {
  if [[ -x "$LLAMA_BIN" ]]; then return; fi
  echo "llama executable not found: $LLAMA_BIN. Run install.sh or set LLAMA_BIN." >&2
  exit 1
}
