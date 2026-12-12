# Qwen4-35B-A3B GGUF 服务器部署

在无 sudo 权限的 Linux GPU 服务器上，用普通用户部署 llama.cpp + GGUF 模型，通过 SSH 端口转发从笔记本浏览器访问内置 Web UI 和 OpenAI 兼容 API。不需要 Docker、systemd、Nginx 或外部模型服务。

```text
笔记本浏览器 127.0.0.1:18080
        | SSH -L（加密隧道）
服务器 127.0.0.1:18080
        | llama serve（Web UI + /v1 API）
        | CUDA GPU + mmap/lazy 加载
GGUF 权重（服务器磁盘）
```

![架构](docs/architecture.svg)

## 环境与前提

- Linux 服务器，普通 SSH 用户，可用 NVIDIA GPU（建议 ≥40GB 显存，多卡之和亦可）、≥64GB 磁盘、Bash、Python 3、curl。
- 已有可用的 NVIDIA 驱动和 CUDA 设备访问权限；不能修复系统驱动、被禁用的 SSH 转发或系统级库缺失。
- 首次安装/下载需访问 llama.app、GitHub、Hugging Face（或镜像）；之后推理不需联网。
- 磁盘预留 65–80GB（模型约 35.2GB + 引擎/日志/下载余量）。建议服务器 SSD，避免慢速 NFS。
- 若 GPU 由 Slurm 等调度系统管理，先按站点规定获得 GPU 作业；不要在登录节点跑推理。

## 快速开始

项目目录可放在服务器上任意可写位置（不一定在 `~`；如 HOME 配额小，可选 `/scratch` 等数据盘目录）。下文使用两个环境变量（「客户端：Pi Agent」一节沿用同名变量）：

- `QWEN4_SSH`：SSH 登录目标（`USER@SERVER` 或 `~/.ssh/config` 中的别名）
- `QWEN4_ROOT`：服务器端项目目录

**第 1 步 · 笔记本：设置变量（示例值，按需修改）**

```bash
export QWEN4_SSH=USER@SERVER
export QWEN4_ROOT=/scratch/yourname/qwen4-rootless
```

**第 2 步 · 笔记本：上传压缩包（目录不存在时先创建）**

```bash
ssh "$QWEN4_SSH" "mkdir -p '$QWEN4_ROOT'"
scp qwen4-rootless.zip "$QWEN4_SSH:$QWEN4_ROOT/"
```

**第 3 步 · 服务器：登录并安装**（`cd` 使用与 `QWEN4_ROOT` 相同的路径）

```bash
ssh "$QWEN4_SSH"
cd /scratch/yourname/qwen4-rootless
unzip qwen4-rootless.zip         # 或 python3 -m zipfile -e qwen4-rootless.zip .

# 检查环境 → 安装引擎 → 下载模型
bash scripts/preflight.sh
bash scripts/install.sh          # 用户态安装 llama，检查 CUDA
# 国内网络默认走镜像站；能直连 Hugging Face 时去掉 HF_DOWNLOAD_BASE 即可
HF_DOWNLOAD_BASE=https://hf-mirror.com bash scripts/download.sh
```

**第 4 步 · 服务器：首次启动前选择空闲 GPU**

先确认各卡负载，再决定用哪张（或多张）卡；若 GPU 由 Slurm 等调度器管理并已分配 `CUDA_VISIBLE_DEVICES`，不要覆盖：

```bash
# 查看各卡负载（显存占用、利用率）
nvidia-smi --query-gpu=index,name,memory.used,memory.total,utilization.gpu --format=csv

# 自动选出所有 显存占用 <10% 且利用率 <10% 的卡（示例阈值，按站点情况调整）
GPUS=$(nvidia-smi --query-gpu=index,memory.used,memory.total,utilization.gpu --format=csv,noheader,nounits \
  | awk -F', *' '$2/$3 < 0.10 && $4 < 10 {printf "%s%s", sep, $1; sep=","}')
echo "Selected GPUs: $GPUS"
export CUDA_VISIBLE_DEVICES="$GPUS"    # 如 "0,2"；也可手动指定其中一部分

# export CUDA_VISIBLE_DEVICES=<空闲卡编号，可逗号分隔多卡>
```

首次启动用默认参数（`CTX_SIZE=8192`）即可；大上下文、视觉输入和后续调优见「参数与显存调优」。选定后需在同一个 shell（或 tmux 会话）内启动服务。

**第 5 步 · 服务器：首次启动**

```bash
bash scripts/start.sh            # 前台运行，Ctrl+C 停止
```

启动成功后，按后续章节建立 SSH 隧道、验收测试和持续运行。

所有数据（模型权重、API key、日志）固定保存在项目目录的 `data/` 子目录下（即 `QWEN4_ROOT/data`）。如 HOME 配额小，把整个项目目录放在 `/scratch` 等数据盘目录即可。

## 安装说明

- `install.sh` 从官方地址（https://llama.app/install.sh）保存安装器并执行，默认安装到 `~/.llama-app/llama`。先审阅再运行：`REVIEW_ONLY=1 bash scripts/install.sh` 后查看 `data/llama-install.sh`。
- 已有兼容的 `llama-server` 时可创建用户 wrapper 并设置 `LLAMA_BIN`；或从 [llama.cpp Releases](https://github.com/ggml-org/llama.cpp/releases) 下载兼容的预编译 CUDA 包；也可用 git + CMake + nvcc 在用户目录编译（`-DGGML_CUDA=ON`）。
- **版本要求**：需支持 Qwen4 MoE/PLE 的 llama.cpp（参考上游 Qwen4 支持 PR），旧版即使能加载 Qwen3.x 也不代表兼容。`--list-devices` 检测不到 CUDA 时不要以 CPU fallback 运行。

## 模型下载说明

默认模型 `unsloth/Qwen4-35B-A3B-GGUF`，量化 `UD-Q4_K_M`（35.2GB，两个分片，必须都下载）。下载器通过 HF API 获取精确字节数、LFS SHA256 和 commit，写入 `manifest.json`，固定同一 commit 下载，校验通过后原子改名；重复运行自动校验/续传。不需要 HF 登录。镜像站通过 `HF_DOWNLOAD_BASE=https://hf-mirror.com` 启用（见快速开始第 3 步），网络不稳时可加大重试次数：`DOWNLOAD_ATTEMPTS=100`。

可选变量（下载与启动使用相同的值）：

```bash
QUANT=UD-Q4_K_S bash scripts/download.sh    # 换量化（需重新下载；另有 UD-Q4_K_XL / UD-IQ4_XS / UD-IQ4_NL）
VISION=1 bash scripts/download.sh           # 图像输入：额外下载 mmproj（约 0.9GB）
```

服务器不允许外网时，可在另一台联网机器运行下载脚本，再 `rsync -avP` 复制整个 `data/models/<QUANT>/`（含 manifest）到服务器；离线时再次运行 `download.sh` 可对已有文件做校验。

## 笔记本浏览器访问（SSH 隧道）

笔记本终端运行并保持连接：

```bash
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
    -L 127.0.0.1:18080:127.0.0.1:18080 "$QWEN4_SSH"
```

浏览器打开 <http://127.0.0.1:18080>。首次使用从服务器读取 API key（`cat data/api.key`，权限 0600），填入 Web UI 的认证入口。

- 笔记本端口冲突：只改 `-L` 的第一个端口，如 `-L 127.0.0.1:28080:127.0.0.1:18080`。
- 服务器端口冲突：`PORT=18081` 同时用于 start/test 脚本和隧道目标。
- 经跳板机：加 `-J USER@BASTION`（需目标允许转发）。
- 出现 `administratively prohibited` 说明管理员禁用了转发，需联系管理员。
- 不要将服务绑定 0.0.0.0 或使用公开 tunnel。

## 验收测试

```bash
bash scripts/test.sh   # 健康检查、未授权访问拒绝、模型 ID、聊天端到端
nvidia-smi
```

模型加载期间 `/health` 可能返回 503，待日志 ready 后再测。

## API 调用

OpenAI 兼容端点：`http://127.0.0.1:18080/v1`，模型名 `qwen4-35b-a3b`，key 为服务器生成的随机值。

```bash
# 服务器上
bash scripts/test.sh

# 笔记本（先建隧道）
read -r -s -p 'API key: ' QWEN_API_KEY; echo
export QWEN_API_KEY
python3 scripts/client.py '用一句话介绍你自己。'
unset QWEN_API_KEY
```

## 参数与显存调优

主要参数见 `config.env`，均可用环境变量覆盖：

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| CTX_SIZE | 8192 | 输入输出合计上下文预算 |
| GPU_LAYERS | auto | 自动 GPU 层数 |
| FIT_TARGET | 2048 | 自动 fitting 目标显存余量（MiB） |
| BATCH_SIZE / UBATCH_SIZE | 512 / 128 | prompt 批处理 |
| CACHE_K / CACHE_V | f16 / f16 | KV 缓存类型 |
| FLASH_ATTN | auto | 由引擎判断 |
| VISION | 0 | 1 启用图像输入 |
| PORT | 18080 | 服务端口 |

逐项调整（先停止服务），以实际日志中的显存占用、offloaded layers、tokens/s 为准：

```bash
CTX_SIZE=16384 bash scripts/start.sh                     # 有余量时加大上下文
CTX_SIZE=4096 UBATCH_SIZE=64 bash scripts/start.sh       # 更保守
FIT_TARGET=4096 CTX_SIZE=4096 bash scripts/start.sh      # 共享卡多留余量
FLASH_ATTN=on CACHE_K=q8_0 CACHE_V=q8_0 bash scripts/start.sh  # 量化 KV
GPU_LAYERS=16 CTX_SIZE=4096 bash scripts/start.sh        # 自动层数 OOM 时手动少量 offload
```

注意：

- 显存预算 ≠ 实际峰值；GB（十进制）与 GiB/MiB 不能直接相减。
- 手动减少 GPU 层会显著变慢；`GPU_LAYERS=all` 仅在确认余量后尝试。
- OOM 时先降 ctx/ubatch，再考虑量化 KV 或更小量化。
- 可选 MTP：基线稳定后在 `start.sh` 参数数组追加 `--spec-type draft-mtp --spec-draft-n-max 3`，并重新验证。

### 多卡服务器

选卡方法见「快速开始」第 4 步（自动筛出显存占用 <10% 且利用率 <10% 的卡，`CUDA_VISIBLE_DEVICES` 支持逗号分隔多卡）。多卡时显存预算为所选卡之和，由引擎自动切分；共享卡上不保证防止其他用户后续抢占。重新调参时先停止服务，再用 `nvidia-smi` 复查负载后重新选卡。

### 大上下文与视觉输入

```bash
VISION=1 bash scripts/download.sh          # 首次需下载 mmproj（约 0.9GB）
CTX_SIZE=524288 VISION=1 bash scripts/start.sh   # 大上下文 + 视觉
```

- `CTX_SIZE=524288`（512K）是最大的上下文预算，对显存和 KV 缓存要求很高；建议从 16K/32K 起步，观察日志中显存占用逐步上调，稳定后再试最大值。
- 视觉编码器、图片 token 和计算 buffer 会额外占用显存；OOM 时先降 `CTX_SIZE`，再考虑量化 KV 或手动减少 GPU 层。
- 修改 `CTX_SIZE` 后，笔记本端 `models.json` 的 `contextWindow` 应保持一致（见「客户端：Pi Agent」一节）。

### 持续运行（tmux / nohup）

参数确定、服务稳定后，建议放入 tmux 持续运行：

```bash
tmux new -s qwen4
bash scripts/start.sh        # Ctrl+B 然后 D 分离；tmux attach -t qwen4 重连
```

无 tmux 时（若站点允许后台任务）：

```bash
mkdir -p logs && umask 077
nohup bash scripts/start.sh > logs/server.log 2>&1 < /dev/null &
echo $! > logs/server.pid
```

停止前先 `ps -p "$(cat logs/server.pid)"` 核对 PID 是自己的进程再 kill；不要用 `killall`/`pkill` 误伤他人作业。

## 常见故障

| 症状 | 处理 |
| --- | --- |
| `CUDA not detected` | 检查 GPU 分配、`CUDA_VISIBLE_DEVICES`、驱动与 llama CUDA 包版本；勿用 CPU 包。 |
| `GLIBC_* not found` | 换兼容预编译包或用户态编译；不能升级系统 glibc/驱动。 |
| unknown model architecture / argument | 更新到支持 Qwen4 的 llama.cpp。 |
| missing shard / checksum mismatch | 重跑 download.sh；勿混合不同 commit 的分片。 |
| CUDA out of memory | 关闭重复实例，降 ctx/ubatch，量化 KV 或更小量化。 |
| 503 / 401 / 403 | 模型加载中 / API key 错误。 |
| Address already in use | 换空闲高端口，start/test/隧道保持一致。 |
| 浏览器打不开 | 检查 `/health`、SSH 转发、目标节点、笔记本端口。 |
| SSH 断开就停止 | 用 tmux 或站点允许的作业管理。 |

## 客户端：Pi Agent

笔记本上可以用 [Pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)（`@earendil-works/pi-coding-agent`）作为客户端，通过 SSH 隧道调用本服务，并配合安全 Gate 扩展限制工具权限。

![架构](docs/architecture.svg)

### 建立隧道并启动

环境变量 `QWEN4_SSH` / `QWEN4_ROOT` 沿用「快速开始」第 1 步的设置（PowerShell 写法：`$env:QWEN4_SSH = "USER@SERVER"`）。

笔记本终端建立隧道：

```bash
ssh -N -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes \
    -L 127.0.0.1:18080:127.0.0.1:18080 "$QWEN4_SSH"
```

另开终端读取 API key（PowerShell）：

```powershell
$env:QWEN4_API_KEY = (
    ssh $env:QWEN4_SSH "cat $env:QWEN4_ROOT/data/api.key"
).Trim()
```

> key 位于服务端 `$QWEN4_ROOT/data/api.key`（数据固定保存在项目目录的 `data/` 子目录下）。

```bash
pi --provider qwen4-server --model qwen4-35b-a3b
```

### 首次配置

以下文件位于 `$HOME\.pi\agent\`。

#### AGENTS.md（可选，项目级行为约定）

```md
# Agent Instructions

## Environment

- Host OS: Windows
- Shell: Git Bash
- Model: Qwen4-35B-A3B
- Inference: Remote Linux GPU server
- Model context is limited. Use targeted file reads.

## Workflow

- Inspect relevant files before making changes.
- Prefer small, incremental edits.
- Run tests after modifying code.
- Verify actual command results before reporting success.

## Safety

- Do not delete files without explicit approval.
- Do not modify files outside the project directory without approval.
- Do not expose API keys, SSH keys or environment secrets.
- Do not execute destructive commands or install system-wide software without approval.

## Tool Selection

- Prefer dedicated tools over shell commands.
- Use `ls` to list directories.
- Use `find` to locate files.
- Use `grep` to search file contents.
- Use `read` to inspect files.
- Use `edit` for targeted modifications.
- Use `write` to create files.
- Use `bash` only when dedicated tools cannot
  complete the task, such as running tests,
  builds, or executable programs.
- Avoid unnecessary approval requests.

## Output

- Respond in Chinese by default.
- Write code and code comments in English.
- Keep explanations concise and technically precise.
```

#### auth.json（API key 通过 SSH 动态读取，不落盘）

```json
{
  "qwen4-server": {
    "type": "api_key",
    "key": "!ssh -o BatchMode=yes -o ConnectTimeout=10 $QWEN4_SSH \"cat $QWEN4_ROOT/data/api.key\""
  }
}
```

> 命令中的 `$QWEN4_SSH`、`$QWEN4_ROOT` 由笔记本 shell 展开，需保证运行 Pi 的 shell 已设置这两个环境变量（写入 shell 配置文件可持久化）。前提是笔记本已配置好到服务器的免密 SSH。

#### models.json（自定义 provider）

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "qwen4-server": {
      "baseUrl": "http://127.0.0.1:18080/v1",
      "api": "openai-completions",
      "models": [
        {
          "id": "qwen4-35b-a3b",
          "name": "Qwen4 35B A3B (512K Vision)",
          "reasoning": true,
          "thinkingLevelMap": {
            "off": "off",
            "minimal": null,
            "low": "low",
            "medium": null,
            "high": "high",
            "xhigh": "xhigh",
            "max": null
          },
          "input": ["text", "image"],
          "contextWindow": 524288,
          "maxTokens": 32768,
          "cost": {
            "input": 0,
            "output": 0,
            "cacheRead": 0,
            "cacheWrite": 0
          },
          "compat": {
            "supportsStore": false,
            "supportsDeveloperRole": false,
            "supportsReasoningEffort": false,
            "maxTokensField": "max_tokens",
            "thinkingFormat": "chat-template",
            "chatTemplateKwargs": {
              "enable_thinking": {
                "$var": "thinking.enabled"
              },
              "reasoning_effort": {
                "$var": "thinking.effort"
              }
            }
          }
        }
      ]
    }
  }
}
```

> `contextWindow` 应与服务端实际启动的 `CTX_SIZE` 一致，不要盲目填大。

#### settings.json（默认 provider 与工具集）

```json
{
  "$schema": "https://pi.dev/schemas/settings.schema.json",
  "defaultProvider": "qwen4-server",
  "defaultModel": "qwen4-35b-a3b",
  "defaultThinkingLevel": "low",
  "defaultTools": [
    "read",
    "grep",
    "find",
    "ls",
    "edit",
    "write",
    "bash"
  ],
  "compaction": {
    "enabled": true,
    "reserveTokens": 65536,
    "keepRecentTokens": 65536
  },
  "branchSummary": {
    "reserveTokens": 32768
  }
}
```

### 安全 Gate 扩展（推荐）

`pi-agent/extensions/safety-gate.ts` 是一个笔记本侧审批层扩展（不是操作系统沙箱，只应加载可信扩展）：

- 文件工具限定在工作区内，拒绝符号链接、路径穿越、敏感目录（`.ssh`、`.env`、凭据文件等）；
- 读取前抽样检测私钥/token 特征并拦截；
- `ls` / `find` / `grep` 被替换为有界、过滤敏感条目的实现；
- `bash` 仅对精确的 `ls` / `pwd` 免审批，其余命令需逐条人工审批（审批需翻完所有页并输入确认，Enter 不放行）；
- `/safety on|auto|off` 切换会话级安全模式，降级需输入大写确认文字；模式不持久化。

安装：将 `pi-agent/extensions/safety-gate.ts` 复制到 `$HOME\.pi\agent\extensions\`。设置 `PI_SAFE_ALLOW_SHELL=0` 可彻底禁用 shell 工具。

安全模式行为：

| 操作 | ON | AUTO | OFF |
| --- | --- | --- | --- |
| read 安全文件 | 自动 | 自动 | 自动 |
| grep / find / ls | 自动 | 自动 | 自动 |
| bash ls / pwd | 自动 | 自动 | 自动 |
| edit 修改文件 | 审批 | 自动 | 自动 |
| write 创建新文件 | 审批 | 自动 | 自动 |
| write 覆盖已有文件 | 审批 | 审批 | 自动 |
| bash 执行程序 | 审批 | 审批 | 自动 |
| 删除文件命令 | 审批 | 审批 | 自动 |
| 访问工作区外文件 | 拒绝 | 拒绝 | 自动 |
| 访问敏感文件 | 拒绝 | 拒绝 | 自动 |
| 第三方工具 / MCP | 拒绝 | 拒绝 | 自动 |

切换只能在 Agent 空闲时进行，避免模型正在执行工具时突然改变权限策略。

## 文件清单

- `daily_usage.md`：部署完成后的日常使用速查（连接、启动、隧道、网页、Agent）。
- `config.env`：参数默认值，环境变量可覆盖。
- `scripts/common.sh`：共享配置与路径。
- `scripts/preflight.sh`：系统、GPU、内存、磁盘、配额检查。
- `scripts/install.sh`：用户态安装 llama 并检查 CUDA。
- `scripts/download.sh` / `download.py`：固定 revision 下载、续传、SHA256 校验（支持 `HF_DOWNLOAD_BASE` 镜像）。
- `scripts/start.sh`：启动 Web UI + API，自动生成 API key（0600）。
- `scripts/test.sh`：健康、认证、聊天端到端测试。
- `scripts/client.py`：OpenAI 兼容 API 测试客户端。
- `pi-agent/extensions/safety-gate.ts`：笔记本端安全 Gate 扩展。
- `docs/architecture.svg`：客户端架构图。

## 参考资料

- [Unsloth Qwen4-35B-A3B GGUF 模型卡](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF)
- [llama.cpp server 参数/API 文档](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)
- [llama.cpp 用户态安装器](https://github.com/ggml-org/llama-install.sh)；[Releases](https://github.com/ggml-org/llama.cpp/releases)
- [Pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)

## 免责声明

本方案基于公开文档设计，采用保守默认配置，不保证特定显存峰值或吞吐速度。请遵守所在服务器的资源与作业调度规则。
