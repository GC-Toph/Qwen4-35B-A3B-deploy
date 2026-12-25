# 日常使用速查

前提：已按 [README.md](README.md) 完成部署。以下命令中，笔记本端需已设置 `QWEN4_SSH` / `QWEN4_ROOT`（见 README「快速开始」第 1 步）。

## 1. 连接服务器并选择 GPU

```bash
ssh "$QWEN4_SSH"
cd "$QWEN4_ROOT"

# 查看各卡负载
nvidia-smi --query-gpu=index,name,memory.used,memory.total,utilization.gpu --format=csv
nvitop

# 自动选出所有 显存占用 <10% 且利用率 <10% 的卡（示例阈值，按站点情况调整）
GPUS=$(nvidia-smi --query-gpu=index,memory.used,memory.total,utilization.gpu --format=csv,noheader,nounits \
  | awk -F', *' '$2/$3 < 0.10 && $4 < 10 {printf "%s%s", sep, $1; sep=","}')
echo "Selected GPUs: $GPUS"
export CUDA_VISIBLE_DEVICES="$GPUS"    # 如 "0,2"；也可手动指定其中一部分

# export CUDA_VISIBLE_DEVICES=<空闲卡编号，可逗号分隔多卡>
```

若由 Slurm 等调度器管理，按站点方式申请作业，不要手动覆盖。

## 2. 启动模型

```bash
tmux new -s qwen4                 # 建议放入 tmux，断开 SSH 不中断
bash scripts/start.sh             # 默认参数（CTX_SIZE=8192）
# Ctrl+B 然后 D 分离；重连：tmux attach -t qwen4
```

常用变体（先停止再重启）：

```bash
CTX_SIZE=16384 bash scripts/start.sh              # 加大上下文
CTX_SIZE=524288 VISION=1 bash scripts/start.sh    # 512K 上下文 + 视觉（需已 VISION=1 下载）
BATCH_SIZE=2048 UBATCH_SIZE=512 FLASH_ATTN=on CTX_SIZE=524288 VISION=1 bash scripts/start.sh
```

## 3. 建立 SSH 隧道（笔记本）

```bash
ssh -N -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes \
    -L 127.0.0.1:18080:127.0.0.1:18080 "$QWEN4_SSH"
```

## 4. 网页访问

浏览器打开 <http://127.0.0.1:18080>。首次使用读取 API key 填入认证入口：

```bash
ssh "$QWEN4_SSH" "cat $QWEN4_ROOT/data/api.key"
```

## 5. API 访问（笔记本）

隧道建立后（第 3 步），任何 OpenAI 兼容客户端均可使用：

- 端点：`http://127.0.0.1:18080/v1`
- 模型名：`qwen4-35b-a3b`
- API key：`ssh "$QWEN4_SSH" "cat $QWEN4_ROOT/data/api.key"` 读取

```bash
# 仓库自带客户端（笔记本上，需已拉取本仓库）
export QWEN_API_KEY=$(ssh "$QWEN4_SSH" "cat $QWEN4_ROOT/data/api.key")
python3 scripts/client.py '用一句话解释什么是 MoE。'
unset QWEN_API_KEY
```

## 6. Pi Agent 使用（笔记本）

项目目录

```bash
pi --provider qwen4-server --model qwen4-35b-a3b
```

或者

```bash
pi
```

前提：已建立第 3 步的隧道；`auth.json` 通过 SSH 自动读取 key（配置见 README「客户端：Pi Agent」）。

## 7. 停止与排障

- 停止：tmux 会话内 `Ctrl+C`，或 `tmux kill-session -t qwen4`。
- 503：模型加载中，等日志 ready。
- 打不开网页：依次检查服务日志 → `/health` → 隧道 → 笔记本端口。
- 更多故障处理见 [README.md](README.md)「常见故障」。
