# cli2api

为 **Codex**、**Cursor Agent**、**Claude Code** 提供 OpenAI / Anthropic 兼容 API，也能通过 **Antigravity CLI（agy）** 执行独立的 Agent 任务。一条命令部署一个服务。

```bash
cli2api codex gpt-6.1-sol xhigh
```

- **四种 Provider**：Codex（直连 ChatGPT Codex 后端或 `codex exec`）、Cursor Agent、Claude Code 和 [agy 任务服务](#antigravity-cli)
- **远程转发**：`--ssh user@host` 让 CLI 在远程主机上运行，本机只提供 API，请求内容实际在远程执行
- **多账号**：按 Provider 在项目内添加账号和别名，既能分端口部署，也能让一个服务并行使用多个账号
- **部署记录 + 监控页**：每个 API 的地址、密钥、模型和用量写入被 git 忽略的 `deployments/`，`index.html` 自动刷新
- **接口**：模型服务提供 `/v1/chat/completions`、`/v1/responses`、`/v1/messages`。agy 提供 `/v1/tasks`。所有服务支持 `/v1/models` 和 `/healthz`
- **Tool Call**：Codex API 原生支持；Cursor / Claude 通过提示词模拟，流式输出不会泄漏标记

## 安装

前置：Node.js ≥ 20，并已登录要用的 CLI（`codex login`、`cursor-agent login`、`claude auth login`、`agy login`）。

```bash
npm install
npm run link        # 构建并 npm link，之后任意目录可用 `cli2api`
cli2api doctor      # 检查各 CLI 的安装与登录状态
```

不想全局安装时，直接用仓库里的启动脚本（首次会自动 `npm install`，直接运行源码，改代码后无需重新构建）：

```bash
scripts/cli2api codex gpt-6.1-sol xhigh
```

两种方式参数完全相同。`npm run link` 只需执行一次，日常最轻量；修改代码后重新 `npm run build` 即可。`scripts/cli2api` 不碰全局环境，适合开发调试。

## 快速开始

```bash
cli2api codex gpt-6.1-sol xhigh -d          # -d 后台运行，日志写入 deployments/logs/
cli2api cursor gpt-5.6-sol high -d
cli2api claude claude-opus-5-5 xhigh -d
cli2api agy gemini-4-neon high -d          # 独立任务接口 /v1/tasks

cli2api ls                                  # 查看正在运行的 API
cli2api dashboard                           # 打开监控页 deployments/index.html
cli2api stop codex-8000                     # 停止（或 stop all）
```

启动后会打印接入信息：

```
cli2api · codex-8000 (running)
  backend    codex api
  model      gpt-6.1-sol-xhigh
  base url   http://127.0.0.1:8000/v1        (OpenAI: /chat/completions, /responses)
             http://127.0.0.1:8000           (Anthropic: /v1/messages)
  api key    not required (any value works)
```

## 用法

```
cli2api <codex|cursor|claude|agy> [model] [effort] [options]
```

| Provider | model | effort | 说明 |
|---|---|---|---|
| `codex` | 例如 `gpt-6.1-sol`；省略时用 `~/.codex/config.toml` 的默认模型 | `low` … `xhigh` / `max` / `ultra` | 默认 `--transport api`，直连 ChatGPT Codex 后端（真流式、原生工具调用、多账号）；`--transport exec` 改用 `codex exec` |
| `cursor` | `cursor-agent --list-models` 中的模型，默认 `auto` | 拼接到模型名：`gpt-5.6-sol` + `high` → `gpt-5.6-sol-high` | 启动时校验模型名，不存在会列出相近模型 |
| `claude` | `sonnet`、`opus` 或完整模型 ID | 传给 `--effort` | 关闭 Claude Code 内置工具，作为纯模型接口使用 |
| `agy` | `agy models` 列出的完整 ID，或基础模型名 | 按模型支持的档位传给 `--effort` | 由官方 CLI 执行任务、管理工具和上下文，支持流式进度与会话复用 |

只写 effort 时沿用默认模型，例如 `cli2api codex xhigh`。部署会固定模型和 effort，客户端请求里的 `model` 字段会被忽略（任意值都可以）。加 `--allow-model-override` 后，客户端可以按请求指定模型和 `reasoning_effort`。

常用选项：

| 选项 | 说明 |
|---|---|
| `-d, --detach` | 后台运行，命令在 API 就绪后返回 |
| `-p, --port <port>` | 端口；默认从 8000 起自动找空闲端口 |
| `--host <host>` | 监听地址，默认 `127.0.0.1`；对外开放时请配合 `--token` |
| `-t, --token <token>` | 要求客户端携带该 API Key（`Authorization: Bearer` 或 `x-api-key`） |
| `-n, --name <name>` | 部署名，默认 `<provider>[-账号\|-remote]-<端口>` |
| `--ssh <target>` | 在远程主机上运行 CLI（见下文） |
| `-a, --account <...>` | 项目内的单个别名、逗号分隔的多个别名或 `all`，仅限本机部署 |
| `--workspace <dir>` | CLI 的工作目录，默认临时目录下的 `cli2api-workspace` |
| `--bin <path>` | 指定 CLI 可执行文件 |
| `--extra-args "<args>"` | 追加到 CLI 命令后的参数 |
| `--timeout <s>` / `--concurrency <n>` | 单请求超时（默认 900s）/ 最大并发（默认 8） |

其他命令：`ls [-a]`、`stop <name|all>`、`rm <name|stopped>`、`dashboard`、`accounts`、`doctor [provider]`。

## Antigravity CLI

安装并登录支持 [Headless 双向 stream-json](https://antigravity.google/docs/cli/headless/) 的 `agy`（已在 1.6.4 验证）。用 `agy models` 查当前账号可用模型。部署后，`ls`、`stop`、`dashboard`、`--ssh`、`--token` 等用法与其他 CLI 相同。

```bash
cli2api doctor agy                         # 确认可执行文件版本
cli2api doctor agy --account work          # 检查已添加账号当前能否访问模型
cli2api agy gemini-4-neon high -p 8000 -d
# 也可以指定完整模型名，在远程运行
cli2api agy gemini-4-neon-high --ssh user@host -d
```

把完整任务交给 `POST /v1/tasks`。下面的第二次请求只发送追问。也可以在第一轮省略 `session_id`，后续传回响应中的 `session_id`。

```bash
curl http://127.0.0.1:8000/v1/tasks -H 'Content-Type: application/json' \
  -d '{"session_id":"review-42","task":"评审这个迁移计划的风险：先切换读流量，24 小时后再切换写流量。"}'

curl -N http://127.0.0.1:8000/v1/tasks -H 'Content-Type: application/json' \
  -d '{"session_id":"review-42","task":"给出回滚步骤。","stream":true}'
```

- **返回值**。普通请求返回 `response`、`session_id`、`model`、`effort`、`status` 和 `usage`。流式请求依次收到 SSE `start`、若干 `delta`（拼接 `text`）或 `progress`（工具名和状态），最后收到 `result`（含用量）或 `error`。部署时加 `--allow-model-override` 可在请求中指定 `model` 和 `reasoning_effort`。
- **会话**。请求体 `session_id`、`prompt_cache_key` 或请求头 `session_id`、`x-session-id` 都指向有真实历史的会话。为每个独立任务链使用唯一标识（最多 128 字符），同一会话逐轮等待上一轮完成。不同模型或推理强度分开保存。并发写入同一活跃会话会报错。
- **缓存**。同一会话复用 CLI 进程，空闲 5 分钟或空闲进程数超过 `--concurrency` 后关闭。下次追问通过 `--conversation` 恢复。仅在当前部署进程中保留最近 1024 个空闲会话的映射。重启、映射淘汰或任务失败后需重新提供上下文。网关对累计用量逐轮取差值，`usage.prompt_tokens` 包含 `usage.prompt_tokens_details.cached_tokens`。实际缓存命中由上游决定。
- **权限**。agy 可以在本机或 SSH 目标机上读写文件、运行命令。仅向可信客户端开放，使用专用 `--workspace`，并检查 [agy 权限设置](https://antigravity.google/docs/permissions/)。监听非本机地址时必须配置令牌。网关沿用官方登录与权限，不自动批准工具调用。

agy 部署只提供任务、模型信息和健康检查。工具由 agy 自行执行，接口不接受客户端工具定义。使用范围见 [Google Antigravity 附加条款第 6 条](https://antigravity.google/terms/)。

## 远程转发（SSH）

适用于 CLI 只在另一台机器上可用或已登录的情况（例如远程主机上的 Claude Code）。网关运行在本机，每个请求通过 SSH 在远程执行 CLI：提示词经 stdin 发送，输出流式传回。远程主机不需要部署任何东西，只要装好并登录对应 CLI。

```
客户端 ──HTTP──▶ 本机 cli2api ──ssh──▶ 远程主机: claude -p --output-format stream-json
```

```bash
# 先检查远程 CLI 是否可用；远程访问外网需要代理时加 --remote-proxy
cli2api doctor claude --ssh user@remote-host --remote-proxy http://127.0.0.1:7890

cli2api claude claude-opus-5-5 xhigh --ssh user@remote-host --remote-proxy http://127.0.0.1:7890 -d
```

- 需要免密 SSH（密钥或 agent）；`--ssh` 也接受 `~/.ssh/config` 里的别名，`--ssh-port` 指定端口。
- `--remote-proxy` 为远程 CLI 设置 `HTTP(S)_PROXY`；任意环境变量用 `--remote-env KEY=VALUE`（可重复）。
- SSH 连接会复用（ControlMaster），后续请求不必重新握手。
- 同样适用于 `cursor` 和 `codex`（远程 Codex 使用 `codex exec`）。远程模式下 `--workspace` 指远程路径，默认 `/tmp/cli2api-workspace`。

## 多账号和别名

不指定 `--account` 时沿用对应 CLI 的默认登录。需要多账号时，在项目内分别添加，每条命令会启动官方 CLI 的登录流程。下面以两个独立的 AGY 登录为例。

```bash
cli2api accounts add agy work
cli2api accounts add agy personal
cli2api accounts                    # 所有已添加的账号
cli2api accounts list agy
cli2api doctor agy --account all    # 逐个检查登录
```

### 一个端口并行处理多个账号

```bash
cli2api agy gemini-4-neon high --account work,personal --concurrency 4 -d
# 或让该服务使用所有已添加的 AGY 账号
cli2api agy gemini-4-neon high --account all -d
```

并发上限是每个部署的总请求数。AGY 按新会话依次分配账号，追问沿用原账号和原进程，进程回收后仍在原账号下恢复。并行任务使用不同的 `session_id`，也可以省略以自动分配。AGY 任务失败后不会自动在其他账号重放，以免重复执行工具。只使用本人有权使用的独立登录，遵守[服务条款](https://antigravity.google/terms/)，不要跨用户共享个人权益。

### 两个端口各自固定账号

```bash
cli2api agy gemini-4-neon high -a work -p 8101 -d
cli2api agy gemini-4-neon high -a personal -p 8102 -d
```

多账号登录各自独立。需要隔离任务读写的文件时，请给不同部署指定不同的 `--workspace`。本机账号不会经 `--ssh` 发送，远程模式使用目标机的 CLI 登录。

### 其他 Provider 和账号维护

```bash
cli2api accounts add codex work                # 在独立 CODEX_HOME 中登录
cli2api accounts add codex personal --from /path/to/auth.json
cli2api codex gpt-6.1-sol xhigh --account all -d
cli2api accounts add claude work
cli2api accounts add cursor work
cli2api accounts rename codex personal home    # 只改别名，保留登录目录
cli2api accounts login codex home              # 重新登录
cli2api accounts remove codex home --yes       # 永久删除此项目内的账号及会话
```

- 每个 Provider 单独管理别名，支持汉字、字母、数字、点、下划线和连字符，以字母或数字开头。保留 `all` 和 `default`。修改或删除账号前先停止使用它的服务。部署启动时读取账号列表，添加账号后需重启对应的 `--account all` 服务。
- `accounts/<provider>/<别名>.profile` 指向同目录下的独立登录目录。整个 `accounts/` 已由 Git 忽略，包含私密数据，请勿上传、强制提交或开放给不受信任的工作区。CLI 可能使用操作系统凭据存储。AGY 启用独立 HOME、文件登录和 `--no-server`，Claude 使用 `CLAUDE_CONFIG_DIR`，Cursor 使用独立 HOME 和配置目录。可通过 `accounts add ... --bin <path>` 指定可执行文件。
- Codex 的 `--from` 会复制专用 `auth.json`，也可传入包含该文件的目录。不要把仍由其他进程续期的同一份登录复制给多个账号，建议分别登录。部署时 `--account` 只接受已添加的别名、`all` 或单独的 `default`。
- Codex API 使用稳定的提示缓存键和会话绑定，遇到鉴权、额度或上游服务错误时仅在尚未输出前尝试下一账号。Cursor、Claude 和 Codex exec 按显式会话 ID 绑定账号，无 ID 时轮换。
- `registered` 说明配置已添加，使用 `doctor <provider> --account all` 检查账号。Codex 的 `renewable` 表示访问令牌已过期但可尝试续期。`accounts` 与监控页展示 Codex API 最近返回的额度快照和时间，无数据时显示横线。

### AGY 账号检查

`cli2api doctor agy --account work` 检查当前访问令牌能否列出模型。它会先检查本地有效期，再在临时目录中用官方 `agy models` 查询，完成后删除该目录。检查不提供刷新令牌，不运行模型任务，也不改写原登录。通过检查只说明当前可访问模型，不能保证后续续期成功。

AGY 1.6.4 的 `agy login --status` 即使在访问令牌有效时也会访问 OAuth 令牌端点，因此其结果可能与模型访问不同。对系统默认登录和 SSH 登录，网关无法隔离刷新凭据，`doctor` 只检查版本并将访问检查标为 `SKIP`。正常任务仍由 AGY 自行管理登录。

## 部署记录与监控页

所有记录都在 `deployments/`（已加入 `.gitignore`，可用 `CLI2API_HOME` 改位置）：

```
deployments/
├── index.html            # 监控页：所有 API、请求数、token 用量、最近请求、账号别名与各账号用量
├── codex-8000.json       # 单个部署：base url、api key、模型、pid、累计用量、最近 30 次请求
└── logs/codex-8000.log   # 后台运行的日志
```

`index.html` 每次有请求完成就会更新，页面每 5 秒自动刷新（可关闭），可一键复制 Base URL、模型 ID 和 curl 示例。用量优先采用 CLI 返回的 token 数；CLI 没有返回时按字符数估算，页面上以 `≈` 标注。停止的部署会保留记录和累计用量，`cli2api rm stopped` 清理。

## 接入模型客户端（Codex、Cursor、Claude）

| 配置项 | 值 |
|---|---|
| Base URL（OpenAI 格式） | `http://127.0.0.1:<port>/v1` |
| Base URL（Anthropic 格式） | `http://127.0.0.1:<port>` |
| API Key | `--token` 的值；未设置时任意非空字符串 |
| Model | 启动信息中的 model（例如 `gpt-6.1-sol-xhigh`），或 `/v1/models` 返回值 |

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8000/v1", api_key="any")
stream = client.chat.completions.create(
    model="gpt-6.1-sol-xhigh",
    messages=[{"role": "user", "content": "Hello"}],
    stream=True,
)
for chunk in stream:
    print(chunk.choices[0].delta.content or "", end="")
```

```python
from anthropic import Anthropic

client = Anthropic(base_url="http://127.0.0.1:8000", api_key="any")
msg = client.messages.create(model="any", max_tokens=1024, messages=[{"role": "user", "content": "Hello"}])
print(msg.content[0].text)
```

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/healthz` | 健康检查（无需鉴权） |
| `GET` | `/v1/models` | 当前部署的模型 |
| `POST` | `/v1/chat/completions` | OpenAI Chat Completions，支持 `stream`、`tools`，思考内容放在 `reasoning_content` |
| `POST` | `/v1/responses` | OpenAI Responses（非流式） |
| `POST` | `/v1/messages` | Anthropic Messages，支持流式与 `tools` |

流式响应在 CLI 尚未产生输出时每 2 秒发送一次 SSE 心跳；客户端断开时会终止对应的 CLI 进程。

## Tool Call

- **Codex（api）**：原生 function calling，`tools` / `tool_choice` / 多轮 `tool` 消息直接透传。
- **Cursor、Claude、Codex（exec）**：把工具定义写进提示词，模型按约定标记输出调用，网关解析成标准 `tool_calls`。流式时标记之前的文本照常实时输出，从标记开始缓冲解析。

## 配置

环境变量可写入仓库根目录的 `.env`（参考 `.env.example`），命令行参数优先。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `CLI2API_TOKEN` | — | 所有部署默认的 API Key |
| `CLI2API_HOST` / `CLI2API_PORT` | `127.0.0.1` / 自动 | 监听地址 / 固定端口 |
| `CLI2API_TIMEOUT_SECONDS` | `900` | 单请求超时 |
| `CLI2API_MAX_CONCURRENCY` | `8` | 单个部署的最大并发 |
| `CLI2API_KEEPALIVE_SECONDS` | `2` | SSE 心跳间隔 |
| `CLI2API_HOME` | `<repo>/deployments` | 记录、日志与监控页目录 |
| `CLI2API_PROXY` | 自动 | Codex API 直连所用代理；默认依次读取 `HTTPS_PROXY`、macOS 系统代理，`off` 关闭 |
| `CLI2API_CODEX_INSTRUCTIONS` | — | 设为 `codex` 时发送 Codex CLI 自带的系统指令（默认使用简短指令） |
| `CODEX_HOME` | `~/.codex` | Codex 登录目录 |

## 项目结构

```
src/
├── cli.ts                  # 命令行：部署 / ls / stop / rm / dashboard / accounts / doctor
├── config.ts               # 配置类型、.env 加载
├── server.ts               # Hono 路由；所有接口渲染同一个 provider 事件流
├── deployments.ts          # deployments/ 记录、用量统计、端口分配
├── dashboard.ts            # 生成 index.html
├── doctor.ts               # 环境检查
├── lib/
│   ├── openai-compat.ts    # OpenAI 请求转换、提示词工具调用
│   ├── anthropic-compat.ts # Anthropic 请求 / 响应 / SSE 转换
│   ├── accounts.ts         # 项目内账号、别名和子进程环境隔离
│   ├── command.ts          # 本地 / SSH 命令构造
│   ├── proxy.ts            # 出站代理
│   └── log.ts
└── providers/
    ├── codex.ts            # Codex：api / exec 两种方式、账号轮询
    ├── codex-responses.ts  # ChatGPT Codex 后端：鉴权、请求体、SSE
    ├── cursor.ts           # Cursor Agent
    ├── claude.ts           # Claude Code
    ├── agy.ts              # Antigravity CLI 任务、会话复用、逐轮用量
    ├── stream-json-cli.ts  # 子进程 NDJSON 读取与事件解析
    └── types.ts
```

开发命令：`npm run dev -- codex ...`（tsx 直接运行）、`npm run build`、`npm run typecheck`、`npm test`。

## Cite

```bibtex
@software{cli2api2026,
  author = {{cli2api contributors}},
  title  = {cli2api},
  year   = {2026},
  url    = {https://github.com/zzzyzh/cli2api}
}
```

## License

This project is released under the [MIT License](https://github.com/zzzyzh/cli2api/blob/main/LICENSE). Third-party dependencies, pretrained weights, and datasets remain subject to their respective licenses.
