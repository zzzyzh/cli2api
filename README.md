# cli2api

把 **Codex**、**Cursor Agent**、**Claude Code** 三个 CLI 变成 OpenAI / Anthropic 兼容的 HTTP API。一条命令部署一个 API：

```bash
cli2api codex gpt-6.1-sol xhigh
```

- **三种 Provider**：Codex（直连 ChatGPT Codex 后端或 `codex exec`）、Cursor Agent、Claude Code
- **远程转发**：`--ssh user@host` 让 CLI 在远程主机上运行，本机只提供 API，请求内容实际在远程执行
- **多账号**：读取 ctc（codex-tools）保存的多个 Codex 账号，单账号部署或多账号轮询
- **部署记录 + 监控页**：每个 API 的地址、密钥、模型和用量写入被 git 忽略的 `deployments/`，`index.html` 自动刷新
- **标准接口**：`/v1/chat/completions`（流式 / 非流式）、`/v1/responses`、`/v1/messages`、`/v1/models`
- **Tool Call**：Codex API 原生支持；Cursor / Claude 通过提示词模拟，流式输出不会泄漏标记

## 安装

前置：Node.js ≥ 20，并已登录要用的 CLI（`codex login`、`cursor-agent login`、`claude auth login`）。

```bash
npm install
npm run link        # 构建并 npm link，之后任意目录可用 `cli2api`
cli2api doctor      # 检查三个 CLI 的安装与登录状态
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
cli2api <codex|cursor|claude> [model] [effort] [options]
```

| Provider | model | effort | 说明 |
|---|---|---|---|
| `codex` | 例如 `gpt-6.1-sol`；省略时用 `~/.codex/config.toml` 的默认模型 | `low` … `xhigh` / `max` / `ultra` | 默认 `--transport api`，直连 ChatGPT Codex 后端（真流式、原生工具调用、多账号）；`--transport exec` 改用 `codex exec` |
| `cursor` | `cursor-agent --list-models` 中的模型，默认 `auto` | 拼接到模型名：`gpt-5.6-sol` + `high` → `gpt-5.6-sol-high` | 启动时校验模型名，不存在会列出相近模型 |
| `claude` | `sonnet`、`opus` 或完整模型 ID | 传给 `--effort` | 关闭 Claude Code 内置工具，作为纯模型接口使用 |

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
| `-a, --account <...>` | Codex 账号（见下文） |
| `--workspace <dir>` | CLI 的工作目录，默认临时目录下的 `cli2api-workspace` |
| `--bin <path>` | 指定 CLI 可执行文件 |
| `--extra-args "<args>"` | 追加到 CLI 命令后的参数 |
| `--timeout <s>` / `--concurrency <n>` | 单请求超时（默认 900s）/ 最大并发（默认 8） |

其他命令：`ls [-a]`、`stop <name|all>`、`rm <name|stopped>`、`dashboard`、`accounts`、`doctor [provider]`。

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

## 多账号（Codex）

cli2api 会读取 ctc（codex-tools 账号管理器）的账号库（macOS 默认位于 `~/Library/Application Support/com.carry.codex-tools`，可用 `CLI2API_CTC_DIR` 指定）：

```bash
cli2api accounts                                  # 列出账号、套餐、额度和登录状态
cli2api codex gpt-6.1-sol xhigh --account work -d       # 某个账号单独一个 API
cli2api codex gpt-6.1-sol xhigh --account work,home -d  # 多账号合成一个 API
cli2api codex gpt-6.1-sol xhigh --account all -d        # 所有可用账号
```

- 多账号部署按请求轮询；某个账号在输出前遇到额度或鉴权错误（429/401/403/5xx）时自动换下一个。
- 与 `~/.codex/auth.json` 是同一登录的账号直接使用该文件，由 Codex CLI 负责续期。
- 其余账号的令牌由 ctc 管理，cli2api 只读不续期，避免轮换掉 ctc 仍在使用的 refresh token。登录过期的账号在 `all` 中会被跳过，需要先在 ctc 里重新登录。
- `--account` 也接受任意包含 `auth.json` 的目录（与 `CODEX_HOME` 结构相同）。

## 部署记录与监控页

所有记录都在 `deployments/`（已加入 `.gitignore`，可用 `CLI2API_HOME` 改位置）：

```
deployments/
├── index.html            # 监控页：所有 API、请求数、token 用量、最近请求、Codex 账号额度
├── codex-8000.json       # 单个部署：base url、api key、模型、pid、累计用量、最近 30 次请求
└── logs/codex-8000.log   # 后台运行的日志
```

`index.html` 每次有请求完成就会更新，页面每 5 秒自动刷新（可关闭），可一键复制 Base URL、模型 ID 和 curl 示例。用量优先采用 CLI 返回的 token 数；CLI 没有返回时按字符数估算，页面上以 `≈` 标注。停止的部署会保留记录和累计用量，`cli2api rm stopped` 清理。

## 接入客户端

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
| `CLI2API_CTC_DIR` | 自动 | ctc 账号库目录 |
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
│   ├── accounts.ts         # ctc 多账号
│   ├── command.ts          # 本地 / SSH 命令构造
│   ├── proxy.ts            # 出站代理
│   └── log.ts
└── providers/
    ├── codex.ts            # Codex：api / exec 两种方式、账号轮询
    ├── codex-responses.ts  # ChatGPT Codex 后端：鉴权、请求体、SSE
    ├── cursor.ts           # Cursor Agent
    ├── claude.ts           # Claude Code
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
