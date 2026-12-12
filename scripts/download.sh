#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
need python3; need curl
args=(--model-dir "$MODEL_DIR" --quant "$QUANT" --revision "$HF_REVISION")
[[ "$VISION" == 0 ]] || args+=(--vision)
python3 "$ROOT/scripts/download.py" "${args[@]}"
