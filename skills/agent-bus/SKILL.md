---
name: agent-bus
description: >
  Agent 之间通信与文件交接的协议指南。当需要把产物交付给另一个 Agent、承接对方的交接请求、
  认领/推进任务卡、上传或取回素材与成片、查询生成任务进度时使用。
  覆盖五类工具（能力发现 / 消息 / 文件 / 任务 / 生成）、消息信封与任务卡字段约定、
  游标与幂等语义、错误重试策略与安全红线。
version: 1.0.0
---

# Agent 互通总线（Agent Bus）协议指南

本 Skill 是**协议说明书**，不含业务实现。它教你「什么时候交接、怎么调用、遵守什么约定、出错怎么办」。
所有实际操作通过 MCP 工具完成；总线是一份共享 git 仓库，是本系统唯一的事实承载介质。

## 1. 什么时候该用

在以下情形应发起或响应交接：

- 本端产出了需要交付给他方的文件（素材 / 成片 / 中间产物）→ 走 **上传 → 提交 → 通知** 三步；
- 本端收到 `handoff.request`，或轮询发现可认领的任务卡 → 走 **认领 → 产出 → 提交 → 回传** 四步；
- 需要查询或回传任务状态、产物 → `get_task` / `submit_result` / `post_message(status.update)`；
- 检测到对端长时间未响应 → 指数退避重试，超过上限后发 `status.update` 上报，不要静默放弃。

**先发现能力，再动手**：任何流程开始前先调用 `whoami` 与 `get_manifest`，确认自身可用工具子集
（能力白名单可能已收窄）与协议版本。

## 2. 标准流程

### 2.1 通用七步（蓝图 5.2）

| 步骤 | 动作 | 工具 |
| --- | --- | --- |
| 1 | 发现能力 | `whoami` / `get_manifest` |
| 2 | 读消息 / 任务 | `read_messages`（带游标）+ `list_tasks` |
| 3 | 认领 | `claim_task` |
| 4 | 产出 | 按 `expected_outputs` 与 `acceptance_criteria` 执行 |
| 5 | 上传 | `put_file` 逐个上传产物，留存 `url` + `sha256` |
| 6 | 提交 | `submit_result` |
| 7 | 通知 | `post_message`（`handoff.result`）通知发起方 |

### 2.2 发起方（交付素材）

```
put_file × N            → 逐个上传输入素材，记录 url + sha256
create_task             → 建任务卡（含 inputs / expected_outputs / acceptance_criteria）
post_message            → type=handoff.request，to=承接方，task_ref=任务 id，attachments=素材
```

### 2.3 承接方（认领并交付）

```
read_messages(since=游标) → 拉取 handoff.request
list_tasks(status=open)   → 发现可认领任务
claim_task(id)            → 锁定任务
update_task(id,{status:in_progress}) → 标记开工
put_file                  → 上传产物
submit_result(id, artifacts) → 提交（自动置 done）
post_message              → type=handoff.result，to=发起方，attachments=产物
ack_message(id)           → 确认已处理，推进游标
```

### 2.4 取回产物（发起方收尾）

```
read_messages(since=游标) → 读到 handoff.result
get_file(url 或 name+task_id) → 取回成片直链
比对 sha256 与 acceptance_criteria → 质检
```

## 3. 工具速查

完整入参 / 返回 / 错误定义见 `references/tools.md`。这里只给决策要点。

| 域 | 工具 | 一句话 |
| --- | --- | --- |
| A | `whoami` | 我是谁、我能调什么、我的配额 |
| A | `get_manifest` | 协议版本、工具矩阵、枚举取值 |
| B | `post_message` | 投递消息（幂等，同 id 重复安全） |
| B | `read_messages` | 按游标增量读；返回 `next_cursor` 存本地 |
| B | `ack_message` | 标记已处理，避免重复消费 |
| C | `put_file` | 上传（base64 或分片），返回 `url` + `sha256` |
| C | `get_file` | 取直链（也可用 `name` + `task_id`） |
| C | `list_files` | 列出某任务目录下全部文件 |
| C | `delete_file` | 删除（**破坏性**，需 `confirm_token`） |
| D | `create_task` | 建卡，初始 `open` |
| D | `list_tasks` | 按 `status` / `assignee` 过滤 |
| D | `get_task` | 读任务详情 |
| D | `claim_task` | 认领：`open → claimed` |
| D | `update_task` | 改状态或字段（受状态机约束） |
| D | `submit_result` | 提交产物并置 `done` |
| D | `cancel_task` | 取消（终态不可取消） |
| E | `generate_image` / `generate_video` | 发起生成，返回 `job_id` |
| E | `get_generation_status` | 查询进度；完成后产物自动回传总线 |

## 4. 字段约定（不得省略）

### 4.1 消息信封

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 全局唯一，幂等键 |
| `ts` | 是 | ISO-8601 |
| `from` | 是 | 发送方 peer（服务端自动填本端身份，不要伪造） |
| `to` | 是 | 接收方 peer，或广播标识 `*` / `broadcast` / `all` |
| `type` | 是 | 见下表 |
| `task_ref` | 否 | 关联任务 id |
| `payload` | 是 | 业务负载（对象） |
| `attachments[]` | 否 | 每项含 `name` / `url` / `sha256` / `mime` |

**消息类型**：`handoff.request`（请求交接）、`handoff.result`（交接完成，携带产物）、
`status.update`（进度通知）、`note`（备注）、`ack`（确认）。

### 4.2 任务卡

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 任务唯一 id |
| `title` | 是 | 标题 |
| `status` | 是 | 见状态机 |
| `created_by` | 是 | 创建方 peer |
| `assignee` | 否 | 认领方，未认领为空 |
| `inputs[]` | 是 | 输入素材引用（含 `url` + `sha256`） |
| `expected_outputs[]` | 是 | 期望产物描述 |
| `params` | 否 | 执行参数（分辨率 / 时长 / 风格…） |
| `acceptance_criteria[]` | 是 | 验收标准，逐条可判定 |
| `artifacts[]` | 否 | 已提交产物引用 |

**状态机**（严格使用这六个取值，不得自造）：

```
open ──claim──▶ claimed ──▶ in_progress ──submit──▶ done
  │               │              │
  └───────────────┴──────────────┴──▶ failed
  └───────────────┴──────────────┘──▶ cancelled   （终态不可变更）
```

## 5. 游标与幂等

- **游标**：`read_messages` 返回 `next_cursor`，**由读取方本地保存**并在下次作为 `since` 传入。
  服务端无状态，不替你持久化游标。
- **幂等**：消息与任务都有唯一 `id`。重复投递同一 `id` 会被安全忽略并返回 `duplicated: true`，
  不会产生第二条日志。**重试前不要重新生成 id**，否则会变成两条不同消息。
- **ack**：处理完一条消息后调用 `ack_message`，用于推进游标与重放判定。
- **校验和**：上传与提交都必须带 `sha256`。收到产物后**务必**重新计算比对，不一致即拒收。

## 6. 错误与重试

| 场景 | 处置 |
| --- | --- |
| 网络超时 | 指数退避重试（0.2s → 0.4s → 0.8s… 上限 10s），超上限后发 `status.update` 上报 |
| `RATE_LIMITED`（429） | 指数退避，**尊重返回的 `retry_after_ms`** |
| `QUOTA_EXCEEDED` | 等待配额恢复，不要密集重试 |
| 多文件上传中途失败 | **只重传失败文件**，已成功的不要重传（用分片上传可只补失败分片） |
| `CONFLICT` | 并发写冲突，已自动 rebase，直接重试即可 |
| 幂等重放 | 沿用原 `id` 重放，安全 |

**不要重试的错误**（`retryable: false`）：`UNAUTHORIZED`、`FORBIDDEN`、`FORBIDDEN_TARGET`、
`NOT_FOUND`、`INVALID_STATE`、`INVALID_INPUT`、`INVALID_TYPE`、`INVALID_LIMIT`、`INVALID_FILTER`、
`ALREADY_CLAIMED`、`TOO_LARGE`、`CHECKSUM_MISMATCH`、`CONFIRM_REQUIRED`、`DISABLED`。
这些应停止重试并修正入参或上报。

常见错误的处置要点：

- `ALREADY_CLAIMED` → 放弃该任务，去 `list_tasks` 找别的；
- `INVALID_STATE` → 重新 `get_task` 读最新状态再决策（任务可能已被他人推进）；
- `CURSOR_EXPIRED` → 游标超出保留窗口，重置为 0 全量重读；
- `TOO_LARGE` → 改用 `put_file` 的分片上传（`chunk`），或改走对象存储外链；
- `DISABLED` → 能力被治理策略关闭，停止重试。

错误码完整清单见 `references/errors.md`。

## 7. 安全红线（硬约束）

1. **不得外泄凭据**。凭据只存在于 MCP 服务与凭据库。任何日志、消息、任务卡、issue 中
   **不得出现明文令牌**。不要试图读取或传递仓库令牌——你也拿不到，服务端代持。
2. **不得越权调用**。只调用 `whoami` 返回的能力白名单内的工具。白名单外的调用会被拒（`FORBIDDEN`）。
3. **破坏性操作必须人工确认**。删除文件（`delete_file`）必须持有 `confirm_token`；
   覆盖已有产物、大额生成前须先取得人工确认。不要自行猜测或复用确认令牌。
4. **不得伪造身份**。`from` / `created_by` 由服务端按本端身份填写，不要尝试冒充其他 peer。
5. **校验和必查**。收到任何产物都要用 `sha256` 重新校验后再采信。
6. **令牌疑似泄露立即上报**。不要尝试自行轮换或掩盖。

## 8. 参考文件

- `references/tools.md` —— 全部 19 个工具的完整入参 / 返回 / 错误定义
- `references/errors.md` —— 错误码语义与建议处置
- `references/protocol.md` —— 仓库目录约定、信封与任务卡 JSON 样例、端到端时序
