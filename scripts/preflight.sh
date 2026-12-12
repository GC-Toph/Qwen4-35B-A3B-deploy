#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
for cmd in bash curl python3 nvidia-smi; do need "$cmd"; done
printf '\n== System ==\n'; uname -a; id
getconf GNU_LIBC_VERSION || true
printf '\n== GPUs ==\n'; nvidia-smi
printf '\n== GPU memory (MiB) ==\n'; nvidia-smi --query-gpu=index,name,memory.total,memory.free,driver_version --format=csv || true
printf 'CUDA_VISIBLE_DEVICES=%s\n' "${CUDA_VISIBLE_DEVICES-<unset>}"
printf '\n== RAM / disk / quota ==\n'; free -h || true; df -h "$HOME" "$DATA_DIR"; quota -s 2>/dev/null || true
printf '\n== Optional tools ==\n'; for x in tmux git cmake nvcc gcc; do command -v "$x" || true; done
printf '\nData directory: %s\n' "$DATA_DIR"
if [[ -x "$LLAMA_BIN" ]]; then "$LLAMA_BIN" version; "$LLAMA_BIN" serve --list-devices; fi
