#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
need python3; resolve_llama
[[ -s "$MODEL_DIR/model-entry.txt" ]] || { echo 'Run download.sh first.' >&2; exit 1; }
model="$MODEL_DIR/$(cat "$MODEL_DIR/model-entry.txt")"
# Check all pinned files before startup, including size; full SHA256 is checked at download.
python3 - "$MODEL_DIR" "$VISION" <<'PY'
import json, pathlib, sys
p=pathlib.Path(sys.argv[1]); m=json.loads((p/'manifest.json').read_text())
for f in m['files']:
    if f['name'] in m['weights'] or (sys.argv[2]=='1' and f['name']=='mmproj-F16.gguf'):
        x=p/pathlib.Path(f['name']).name
        if not x.is_file() or x.stat().st_size != f['size']:
            sys.exit(f'Missing/incomplete model file: {x}; run download.sh')
PY
[[ -f "$model" ]] || { echo "Missing: $model" >&2; exit 1; }
python3 - "$KEY_FILE" <<'PY'
import os, pathlib, secrets, sys
p=pathlib.Path(sys.argv[1])
if not p.exists():
    with p.open('x') as f: f.write(secrets.token_hex(32)+'\n')
os.chmod(p,0o600)
if not p.read_text().strip(): sys.exit('API key is empty')
PY
devices=$("$LLAMA_BIN" serve --list-devices 2>&1) || { printf '%s\n' "$devices"; exit 1; }
printf '%s\n' "$devices"
grep -Ei 'CUDA[0-9]|CUDA[[:space:]]*:' <<< "$devices" >/dev/null || { echo 'CUDA not detected; refusing CPU-only start.' >&2; exit 1; }
args=(--model "$model" --alias qwen4-35b-a3b --host 127.0.0.1 --port "$PORT"
      --api-key-file "$KEY_FILE" --ctx-size "$CTX_SIZE" --parallel 1
      --gpu-layers "$GPU_LAYERS" --fit on --fit-target "$FIT_TARGET"
      --batch-size "$BATCH_SIZE" --ubatch-size "$UBATCH_SIZE"
      --flash-attn "$FLASH_ATTN" --cache-type-k "$CACHE_K" --cache-type-v "$CACHE_V"
      --load-mode mmap --lazy-mode auto --jinja --no-agent)
if [[ "$VISION" == 1 ]]; then
  [[ -f "$MODEL_DIR/mmproj-F16.gguf" ]] || { echo 'Run VISION=1 bash scripts/download.sh' >&2; exit 1; }
  args+=(--mmproj "$MODEL_DIR/mmproj-F16.gguf")
fi
printf 'Web UI: http://127.0.0.1:%s ; API key file: %s\n' "$PORT" "$KEY_FILE"
exec "$LLAMA_BIN" serve "${args[@]}"
