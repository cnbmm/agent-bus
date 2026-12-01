# Agent Bus

**Agent 之间互相通信 + 交接文件**的标准接口实现。把一份共享 git 仓库当作总线（Transport），
通过 MCP 工具暴露消息、文件、任务与生成能力。

本实现对应《Agent 互通 MCP + Skill 设计蓝图 v1.0》，架构、总线协议、工具接口、Skill 框架与安全治理
均与蓝图一致。

---

## 1. 它解决什么问题

两个 Agent 之间交付文件，过去是「手工上传到仓库 → 在 issue 里贴链接 → 对方取走再回传」。
动作有效，但没有固化成可复用、可复现的标准。

Agent Bus 把这件事固化成接口：**谁生产、谁消费由任务卡与消息决定，而非由身份决定**。
任何 Agent 只要照接口走就能交付。

```
┌─────────────────────────────┐   ┌─────────────────────────────┐
│      对端 Agent（本平台）     │   │      对端 Agent（外部）       │
└──────────────┬──────────────┘   └──────────────┬──────────────┘
               │  通过 Skill 学会"如何交接"          │
               ▼                                 ▼
        ┌──────────────────────────────────────────────┐
        │             Skill 层（协议指南）               │
        │  触发条件 / 使用步骤 / 约定 / 错误重试 / 红线    │
        └──────────────────────┬───────────────────────┘
                               │ 调用 MCP 工具
                               ▼
        ┌──────────────────────────────────────────────┐
        │          MCP 服务层（无状态封装）              │
        │  鉴权 / 序列化 / 游标管理 / 幂等               │
        │  工具域：消息·文件·任务·生成·能力发现          │
        └──────────────────────┬───────────────────────┘
                               │ 持有仓库凭据
                               ▼
        ┌──────────────────────────────────────────────┐
        │        共享仓库总线（Transport / Bus）         │
        │  bus/messages  bus/tasks  bus/assets  bus/peers│
        └──────────────────────────────────────────────┘
```

---

## 2. 技术选型

**选用 Node.js + 官方 MCP SDK（`@modelcontextprotocol/sdk`）。**

环境探测结果：

| 组件 | 版本 | 结论 |
| --- | --- | --- |
| Node.js | v22.13.1 | ✅ 可用（要求 ≥18） |
| npm | 11.9.0 | ✅ 可用 |
| Python | 3.11.1 | 可用（作为备选方案） |

选 Node 的理由：

- 官方 SDK 一等公民，`McpServer.registerTool` + zod schema 开箱即用；
- Node 22 内置全局 `fetch` / `AbortController` / `node:crypto`，**运行时零外部依赖**
  （除 MCP SDK 外只有一个传递依赖树）；
- 事件循环模型天然适配「git 子进程 + 并发 HTTP 轮询」这类 I/O 密集场景；
- 与后续可能的 Web/SSE 传输（多对端托管）扩展路径一致。

> 若部署环境没有 Node，Python 备选方案：用 `mcp` 包 + `subprocess` 调用 git，
> 工具与总线语义完全一致（协议本身与语言无关）。

---

## 3. 目录结构

```
agent-bus/
├── package.json
├── README.md                       ← 本文件
├── .env.example                    ← 全部配置项样例（复制为 .env）
├── .gitignore                      ← 确保 .env / 令牌 / 工作区不入库
├── src/
│   ├── index.js                    ← MCP 服务入口（stdio），组装 + 注册全部工具
│   ├── context.js                  ← 治理装配：急停→鉴权→白名单→限流→审计→错误包装
│   ├── lib/
│   │   ├── config.js               ← 环境变量加载（含轻量 .env 解析）
│   │   ├── errors.js               ← 蓝图 4.6 错误码模型
│   │   ├── ids.js                  ← 幂等键 / sha256 / ISO 时间
│   │   ├── protocol.js             ← 消息类型、任务状态机、工具矩阵
│   │   └── retry.js                ← 指数退避、带超时 fetch、滑动窗口限流
│   ├── bus/
│   │   └── git-bus.js              ← 总线适配层（git 仓库读写、序号分配、URL 映射）
│   ├── providers/
│   │   └── generation.js           ← 可插拔生成 provider（不绑定任何厂商）
│   └── tools/
│       ├── discovery.js            ← A 能力发现（whoami / get_manifest）
│       ├── messages.js             ← B 消息通信（post / read / ack）
│       ├── files.js                ← C 文件交接（put / get / list / delete）
│       ├── tasks.js                ← D 任务编排（create / claim / update / submit / cancel …）
│       └── generate.js             ← E 生成能力（generate_image / video / status）
├── skills/
│   └── agent-bus/
│       ├── SKILL.md                ← Skill 协议指南（触发条件/步骤/约定/重试/红线）
│       └── references/
│           ├── tools.md            ← 19 个工具的完整入参 / 返回 / 错误
│           ├── errors.md           ← 错误码语义与处置
│           └── protocol.md         ← 目录约定、信封/任务卡样例、状态机、时序
└── test/
    └── smoke.mjs                   ← 本地冒烟测试（87 项断言）
```

---

## 4. 安装

```bash
cd agent-bus
npm install
cp .env.example .env      # 然后按第 5 节填写
```

要求 Node.js ≥ 18（本实现基于 Node 22.13.1 验证）。

---

## 5. 配置

**所有配置一律走环境变量。代码中不存在任何硬编码的令牌或厂商地址。**

### 5.1 总线（git 仓库）

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `AGENT_BUS_REPO` | 是 | 仓库地址。任意 git remote 通用（CNB / GitHub / GitLab / 本地路径） |
| `AGENT_BUS_BRANCH` | 否 | 分支，默认 `main` |
| `AGENT_BUS_REPO_TOKEN` | 远程必填 | 仓库访问令牌，**仅 MCP 服务端持有** |
| `AGENT_BUS_WORKDIR` | 否 | 本地工作区目录，默认 `./.workdir` |

### 5.2 身份与鉴权（分层）

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `AGENT_BUS_PEER` | 是 | 本端 peer 标识，全局稳定不变 |
| `AGENT_BUS_PEERS` | 生产必填 | 对端凭据注册表，格式 `peer:token,peer2:token2` |
| `AGENT_BUS_PEER_TOKEN` | 生产必填 | 本实例出示的对端凭据，须与注册表中本 peer 的 token 一致 |
| `AGENT_BUS_ALLOWED_TOOLS` | 否 | 能力白名单，格式 `peer:tool1\|tool2;peer2:*`；不配置=全开放 |

> **鉴权分层**：MCP 服务端持有仓库令牌；对端用 `AGENT_BUS_PEER_TOKEN` 独立接入。
> 对端**永远接触不到仓库令牌**。若 `AGENT_BUS_PEERS` 未配置则进入 `open-dev` 单机模式。

### 5.3 文件与治理

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `AGENT_BUS_RAW_BASE_URL` | 空 | 直链模板，占位符 `{base}` `{branch}` `{path}`；空则回退 `bus://` 寻址 |
| `AGENT_BUS_MAX_FILE_BYTES` | 52428800 | 单文件上限，超过返回 `TOO_LARGE` |
| `AGENT_BUS_MAX_LIMIT` | 500 | 单次读取条数上限 |
| `AGENT_BUS_MESSAGE_WINDOW` | 10000 | 消息保留窗口，游标早于窗口返回 `CURSOR_EXPIRED` |
| `AGENT_BUS_CONFIRM_TOKEN` | 空 | 破坏性操作（删除文件）二次确认令牌 |
| `AGENT_BUS_RATE_PER_MIN` | 120 | 每对端每分钟调用上限 |
| `AGENT_BUS_GEN_QUOTA_PER_MIN` | 10 | 每对端每分钟生成调用上限 |
| `AGENT_BUS_KILL_SWITCH` | 0 | 设为 `1` 暂停总线（熔断急停） |
| `AGENT_BUS_REVOKED_PEERS` | 空 | 吊销凭据的 peer 列表（逗号分隔） |
| `AGENT_BUS_AUDIT` | 1 | 是否写审计日志 |
| `AGENT_BUS_AUDIT_DIR` | `bus/audit` | 审计目录 |

### 5.4 生成能力 provider（可插拔）

**后端完全由环境变量配置，代码不绑定任何厂商。** 未配置 `BASE_URL` 时生成工具返回 `DISABLED`。

| 变量 | 说明 |
| --- | --- |
| `AGENT_BUS_GEN_PROVIDER` | provider 名，默认 `openai-compatible`（`agnes` / `generic-http` 同实现） |
| `AGENT_BUS_GEN_BASE_URL` | API 基址 |
| `AGENT_BUS_GEN_API_KEY` | API key |
| `AGENT_BUS_GEN_IMAGE_MODEL` | 图片模型名 |
| `AGENT_BUS_GEN_VIDEO_MODEL` | 视频模型名 |
| `AGENT_BUS_GEN_IMAGE_PATH` | 图片端点路径，默认 `/images/generations` |
| `AGENT_BUS_GEN_VIDEO_PATH` | 视频端点路径，默认 `/videos/generations` |
| `AGENT_BUS_GEN_AUTH_HEADER` | 鉴权头名，默认 `Authorization` |
| `AGENT_BUS_GEN_AUTH_SCHEME` | 鉴权方案，默认 `Bearer` |
| `AGENT_BUS_GEN_TIMEOUT_MS` | 请求超时，默认 120000 |
| `AGENT_BUS_GEN_REQUIRE_CONFIRM` | 设为 `1` 时生成需 `confirm_token` |
| `AGENT_BUS_GEN_AUTO_ARCHIVE` | 默认 `1`，生成完成后自动把产物回传总线 |

**Agnes 风格接口配置示例**（示意，按你的实际供应商替换）：

```bash
AGENT_BUS_GEN_PROVIDER=agnes
AGENT_BUS_GEN_BASE_URL=https://api.<your-provider>.com/v1
AGENT_BUS_GEN_API_KEY=<your-api-key>
AGENT_BUS_GEN_IMAGE_MODEL=<your-image-model>
AGENT_BUS_GEN_VIDEO_MODEL=<your-video-model>
```

约定的请求 / 响应形状（`openai-compatible` provider）：

```
提交  POST {BASE_URL}{IMAGE_PATH | VIDEO_PATH}
      body: { model, prompt, ...params }
      resp: { id?, status?, url? | data:[{ url | b64_json }] }

查询  GET  {BASE_URL}{VIDEO_PATH}/{external_id}
      resp: { status, url? | output? | data:[...] }
```

若你的供应商路径不同，改 `*_PATH` 环境变量即可；若协议形态差异较大，
在 `src/providers/generation.js` 的 `REGISTRY` 里新增一个 Provider 类并注册，**工具层无需改动**。

---

## 6. 准备总线仓库

总线仓库可以托管在 CNB，也可以放在任意 git 服务上（实现是通用的）。只需：

```bash
# 1. 建一个空仓库（有 main 分支即可）
git init --bare bus-repo.git          # 或使用任意托管平台的空仓库

# 2. 指向它
export AGENT_BUS_REPO=https://<host>/<org>/bus-repo.git
export AGENT_BUS_REPO_TOKEN=<your-token>
```

目录结构由服务端**首次启动时自动创建**（`bus/messages` / `bus/tasks` / `bus/assets` / `bus/peers`）。

> **建议**：给令牌最小权限（仅该仓库的读写）。大文件走外链或分片，避免仓库体积膨胀导致克隆困难。

---

## 7. MCP 客户端接入

服务以 **stdio** 传输运行：每个进程 = 一个对端身份。

### 7.1 通用 JSON 配置（Claude Desktop / CodeBuddy / 多数 MCP 客户端）

```json
{
  "mcpServers": {
    "agent-bus": {
      "command": "node",
      "args": ["/absolute/path/to/agent-bus/src/index.js"],
      "env": {
        "AGENT_BUS_REPO": "https://<host>/<org>/bus-repo.git",
        "AGENT_BUS_REPO_TOKEN": "<repo-token>",
        "AGENT_BUS_BRANCH": "main",
        "AGENT_BUS_WORKDIR": "/var/lib/agent-bus/workdir",
        "AGENT_BUS_PEER": "peer-studio",
        "AGENT_BUS_PEERS": "peer-studio:<token-studio>,peer-external:<token-external>",
        "AGENT_BUS_PEER_TOKEN": "<token-studio>",
        "AGENT_BUS_CONFIRM_TOKEN": "<confirm-token>",
        "AGENT_BUS_RAW_BASE_URL": "https://<host>/<org>/bus-repo/raw/{branch}/{path}"
      }
    }
  }
}
```

### 7.2 另一个对端（外部 Agent）的配置

只需改身份与凭据，**不接触仓库令牌**：

```json
{
  "mcpServers": {
    "agent-bus": {
      "command": "node",
      "args": ["/absolute/path/to/agent-bus/src/index.js"],
      "env": {
        "AGENT_BUS_REPO": "https://<host>/<org>/bus-repo.git",
        "AGENT_BUS_REPO_TOKEN": "<repo-token>",
        "AGENT_BUS_WORKDIR": "/var/lib/agent-bus/workdir-external",
        "AGENT_BUS_PEER": "peer-external",
        "AGENT_BUS_PEERS": "peer-studio:<token-studio>,peer-external:<token-external>",
        "AGENT_BUS_PEER_TOKEN": "<token-external>"
      }
    }
  }
}
```

### 7.3 手工验证（不经客户端）

```bash
AGENT_BUS_REPO=... AGENT_BUS_PEER=peer-studio AGENT_BUS_PEER_TOKEN=... \
  node src/index.js
# 服务在 stdio 上等待 JSON-RPC；stderr 会打印启动信息
```

### 7.4 Skill 安装

把 `skills/agent-bus/` 整个目录放进你的 Agent 的 skills 目录即可（如 `~/.codebuddy/skills/agent-bus/`）。
Agent 会在需要交接时自动加载 `SKILL.md` 并按其流程调用工具。

---

## 8. 工具一览

五类共 19 个工具。完整入参 / 返回 / 错误见 `skills/agent-bus/references/tools.md`。

| 域 | 工具 |
| --- | --- |
| **A 能力发现** | `whoami`、`get_manifest` |
| **B 消息通信** | `post_message`、`read_messages`、`ack_message` |
| **C 文件交接** | `put_file`、`get_file`、`list_files`、`delete_file` |
| **D 任务编排** | `create_task`、`list_tasks`、`get_task`、`claim_task`、`update_task`、`submit_result`、`cancel_task` |
| **E 生成能力** | `generate_image`、`generate_video`、`get_generation_status` |

**状态机**：`open → claimed → in_progress → done`，任一进行态可转 `failed`，
`open`/`claimed`/`in_progress` 可转 `cancelled`，终态不再变更。

**错误码**：`UNAUTHORIZED`、`FORBIDDEN`、`FORBIDDEN_TARGET`、`NOT_FOUND`、`INVALID_STATE`、
`INVALID_INPUT`、`INVALID_TYPE`、`INVALID_LIMIT`、`INVALID_FILTER`、`CURSOR_EXPIRED`、
`ALREADY_CLAIMED`、`RATE_LIMITED`、`QUOTA_EXCEEDED`、`TOO_LARGE`、`CHECKSUM_MISMATCH`、
`CONFIRM_REQUIRED`、`DISABLED`（另有内部码 `CONFLICT` / `UPSTREAM_ERROR` / `TIMEOUT` / `INTERNAL`）。

> 所有工具失败时返回结构化 `{ error: { code, message, retryable, retry_after_ms? } }`，
> 而不是抛裸异常。为了让蓝图错误码（而非 MCP 协议层的 `-32602`）生效，
> 工具的 zod schema 刻意保持宽松，取值校验在 handler 内完成。

---

## 9. 冒烟测试

```bash
npm run smoke
```

测试**完全离线**，会自建一个临时 git 仓库作为总线，覆盖 87 项断言：

1. **服务启动与工具注册** —— MCP 握手、19 个工具全部列出；
2. **总线适配层读写** —— 克隆、目录约定、对端登记落盘；
3. **鉴权与治理** —— 凭据错误 / 未注册 / 白名单 / 二次确认；
4. **端到端时序**（蓝图第 6 章）—— 制作方上传 → 建任务 → 外部 Agent 认领 → 提交 → 制作方取回 → 质检；
5. **取消流程与生成能力** —— 状态机、`DISABLED`、mock provider 生成闭环与自动归档；
6. **审计 / 限流 / 急停 / 吊销**；
7. **令牌隔离** —— 仓库令牌不写入任何总线文件，对端登记只存凭据引用；
8. **远端可见性** —— 对端能拉取到最新事实；
9. **进程级启动** —— 真实以 stdio 拉起 `src/index.js` 并完成握手。

最近一次运行结果：**87 通过 / 0 失败**。

---

## 10. 安全模型

| 维度 | 实现 |
| --- | --- |
| **鉴权** | MCP 服务持仓库令牌；对端用独立凭据（`AGENT_BUS_PEER_TOKEN`），恒定时间比较 |
| **能力白名单** | `AGENT_BUS_ALLOWED_TOOLS` 按对端收窄工具子集，最小权限 |
| **配额与限流** | 按对端的滑动窗口，超出返回 `RATE_LIMITED` / `QUOTA_EXCEEDED` 并带 `retry_after_ms` |
| **审计** | 每次调用写 `bus/audit/<date>.jsonl`（工具、对端、成功与否、耗时） |
| **熔断与急停** | `AGENT_BUS_KILL_SWITCH` 一键暂停总线；`AGENT_BUS_REVOKED_PEERS` 吊销指定对端 |
| **凭证卫生** | 令牌只存在于进程环境与内存；日志/消息/任务卡/对端登记中一律不出现明文 |
| **破坏性操作确认** | `delete_file` 等需 `confirm_token`；生成可开 `AGENT_BUS_GEN_REQUIRE_CONFIRM` |
| **重放与幂等** | 唯一 `id` + `sha256` 校验和，重复投递安全忽略 |
| **路径穿越防护** | 文件名/任务 id 做安全段校验，文件访问限定在 `bus/assets/` 内 |

> **凭证卫生警示**：蓝图第 7 章提到此前令牌曾在对话中明文出现。若该令牌仍有效，
> 请尽快轮换，并检查相关日志与 issue 是否残留明文。本实现自身不产生明文残留。

---

## 11. 已知边界与未决问题

- **消息分片与保留窗口**：当前一条消息一个文件，`AGENT_BUS_MESSAGE_WINDOW` 控制游标有效期，
  尚无自动归档 / 合并分片策略（蓝图第 10 章 Open Question）。
- **大文件阈值与对象存储**：分片上传已实现（暂存于系统临时目录，不入仓库），
  但对象存储外链的选型与切换阈值未定。
- **限流状态在内存**：为保持服务无状态，限流窗口重启即丢失，属于运行时保护而非强一致配额。
- **git 总线吞吐**：每次写操作 = 一次 commit + push，高频小写入场景下延迟受仓库影响，
  适合交接类中低频交互，不适合当作高频消息队列。
- **多对端托管**：当前为 stdio 每进程一个身份；若要单进程托管多对端（HTTP/SSE），
  需把对端凭据从环境变量改到请求级鉴权。
- **人工确认通道**：`confirm_token` 目前由部署方线下分发，蓝图第 10 章提到的
  issue 评论 / 审批流形态未落地。
