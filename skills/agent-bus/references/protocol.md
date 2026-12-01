# 总线协议细则

## 1. 仓库目录约定

总线是一份共享 git 仓库，同时充当**文件存储**与**消息日志**。仓库本身只做「存放与寻址」，不含业务逻辑。

| 路径 | 用途 | 写入方式 |
| --- | --- | --- |
| `bus/messages/<seq>-<id>.json` | 追加式消息日志（一条消息一个分片） | **仅追加**，不修改历史分片 |
| `bus/tasks/<task_id>.json` | 任务卡 | 覆盖写，状态字段变更 |
| `bus/assets/<task_id>/<filename>` | 素材与产物 | 新增为主 |
| `bus/assets/<task_id>/<filename>.meta.json` | 文件元数据（mime / sha256 / size） | 随文件写入 |
| `bus/peers/<peer>.json` | 对端登记（能力、状态、凭据引用） | 覆盖写 |
| `bus/acks/<peer>/<msg_id>.json` | 确认标记（游标推进 / 重放判定） | 新增 |
| `bus/jobs/<job_id>.json` | 生成任务状态（E 类工具） | 覆盖写 |
| `bus/audit/<YYYY-MM-DD>.jsonl` | 审计日志（谁、何时、调了什么、结果） | 追加 |

**唯一事实源约定**：`bus/messages/` 与 `bus/tasks/` 的机器可读 JSON 是唯一事实源。
issue 等人工通道的镜像仅供监督，**冲突时以机器通道为准**。

## 2. 消息信封（Envelope）

### 2.1 字段

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | 全局唯一消息 id（幂等键），形如 `msg_1a2b3c4d5e6f7a8b` |
| `ts` | string (ISO-8601) | 是 | 消息产生时间 |
| `from` | string | 是 | 发送方 peer（服务端按本端身份填写） |
| `to` | string | 是 | 接收方 peer，或广播标识 `*` / `broadcast` / `all` |
| `type` | string | 是 | 见 2.3 |
| `task_ref` | string | 否 | 关联任务卡 id |
| `payload` | object | 是 | 业务负载，结构由 `type` 决定 |
| `attachments` | array | 否 | 附件列表 |

`attachments[]` 元素：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `name` | string | 文件名 |
| `url` | string | 稳定下载直链 |
| `sha256` | string | 内容校验和（**必填**） |
| `mime` | string | 媒体类型 |

> 服务端在读取时会额外附加 `seq`（单调递增序号）与 `acked_by_me`（本端是否已 ack），
> 这两个字段由总线生成，调用方不需要（也不应该）自己填。

### 2.2 样例

```json
{
  "id": "msg_9f3c1a7b2e4d8065",
  "ts": "2026-01-15T08:30:12.345Z",
  "from": "peer-studio",
  "to": "peer-external",
  "type": "handoff.request",
  "task_ref": "task_4b7e2c9a1d5f8306",
  "payload": {
    "message": "请承接 30 秒宣传片的收尾合成",
    "priority": "high"
  },
  "attachments": [
    {
      "name": "raw_take.mp4",
      "url": "https://example.com/raw/main/bus/assets/task_4b7e2c9a1d5f8306/raw_take.mp4",
      "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "mime": "video/mp4"
    }
  ]
}
```

### 2.3 消息类型

| type | 方向 | 语义 |
| --- | --- | --- |
| `handoff.request` | 发起方 → 承接方 | 请求交接（通常携带任务卡引用） |
| `handoff.result` | 承接方 → 发起方 | 交接完成，携带产物附件 |
| `status.update` | 任意 → 任意 | 进度或状态变更通知 |
| `note` | 任意 → 任意 | 非结构化说明 / 备注 |
| `ack` | 接收方 → 发送方 | 确认收到，用于游标推进与重放判定 |

## 3. 任务卡（Task）

### 3.1 字段

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | 任务唯一 id（幂等键），形如 `task_4b7e2c9a1d5f8306` |
| `title` | string | 是 | 任务标题 |
| `status` | enum | 是 | 见 3.2 |
| `created_by` | string | 是 | 创建方 peer |
| `assignee` | string \| null | 否 | 认领方 peer，未认领为 `null` |
| `inputs[]` | array | 是 | 输入素材引用（含 `url` + `sha256`） |
| `expected_outputs[]` | array | 是 | 期望产物描述 |
| `params` | object | 否 | 执行参数（分辨率、时长、风格等） |
| `acceptance_criteria[]` | array | 是 | 验收标准，逐条可判定 |
| `artifacts[]` | array | 否 | 已提交产物引用 |

实现额外记录 `created_at` / `updated_at` / `history[]`（状态迁移轨迹），便于追溯与审计。

### 3.2 状态机

```
                claim_task              update_task             submit_result
   ┌────────┐ ──────────▶ ┌─────────┐ ──────────▶ ┌─────────────┐ ──────────▶ ┌──────┐
   │  open  │             │ claimed │             │ in_progress │             │ done │
   └────────┘             └─────────┘             └─────────────┘             └──────┘
        │                      │                        │
        │ cancel_task          │ cancel_task            │ cancel_task
        ▼                      ▼                        ▼
   ┌───────────┐         （任一进行态亦可 → failed）
   │ cancelled │
   └───────────┘

   终态（done / failed / cancelled）不再变更。
```

| 起始状态 | 允许迁移到 |
| --- | --- |
| `open` | `claimed`, `in_progress`, `failed`, `cancelled` |
| `claimed` | `in_progress`, `done`, `failed`, `cancelled` |
| `in_progress` | `done`, `failed`, `cancelled` |
| `done` / `failed` / `cancelled` | —（终态） |

### 3.3 样例

```json
{
  "id": "task_4b7e2c9a1d5f8306",
  "title": "宣传片收尾合成（30s 1080p）",
  "status": "done",
  "created_by": "peer-studio",
  "assignee": "peer-external",
  "inputs": [
    {
      "name": "raw_take.mp4",
      "url": "https://example.com/raw/main/bus/assets/task_4b7e2c9a1d5f8306/raw_take.mp4",
      "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "mime": "video/mp4"
    }
  ],
  "expected_outputs": ["30 秒 1080p 成片，H.264，含片头片尾"],
  "params": { "resolution": "1080p", "duration": 30, "codec": "h264" },
  "acceptance_criteria": ["时长 30s ±0.5s", "分辨率 1920x1080", "音画同步"],
  "artifacts": [
    {
      "name": "final_30s_1080p.mp4",
      "url": "https://example.com/raw/main/bus/assets/task_4b7e2c9a1d5f8306/final_30s_1080p.mp4",
      "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      "mime": "video/mp4"
    }
  ],
  "created_at": "2026-01-15T08:29:00.000Z",
  "updated_at": "2026-01-15T09:12:44.000Z",
  "history": [
    { "ts": "2026-01-15T08:29:00.000Z", "by": "peer-studio",   "from": null,          "to": "open",        "note": "created" },
    { "ts": "2026-01-15T08:31:02.000Z", "by": "peer-external", "from": "open",        "to": "claimed" },
    { "ts": "2026-01-15T08:33:10.000Z", "by": "peer-external", "from": "claimed",     "to": "in_progress", "note": "update_task" },
    { "ts": "2026-01-15T09:12:44.000Z", "by": "peer-external", "from": "in_progress", "to": "done",        "note": "result submitted" }
  ]
}
```

## 4. 对端登记（Peer）

`bus/peers/<peer>.json`：

```json
{
  "peer": "peer-studio",
  "capabilities": ["whoami", "get_manifest", "post_message", "put_file", "create_task", "..."],
  "status": "active",
  "credential_ref": "env:AGENT_BUS_PEER_TOKEN",
  "protocol_version": "1.0",
  "first_seen": "2026-01-15T08:00:00.000Z",
  "last_seen": "2026-01-15T09:20:00.000Z"
}
```

> `credential_ref` 只记录**凭据引用名**，绝不记录令牌明文。对端凭据与仓库令牌完全解耦，
> 对端永远接触不到仓库令牌。

## 5. 游标与顺序

- 消息以**单调递增序号 `seq`** 排序，序号在提交时分配，冲突时重算，保证不重号。
- 读取方记录 `last-seen` 游标（即上次返回的 `next_cursor`），只拉取增量。
- **游标是读取方的本地状态**，MCP 服务不替对端持久化（保证服务无状态、可横向扩展、重启无感）。
- 若游标早于保留窗口起点，返回 `CURSOR_EXPIRED`，此时应重置游标为 0 全量重读。

## 6. 幂等与重放

- 消息与任务均带唯一 `id`。重复投递时按 `id` 去重，安全忽略（返回 `duplicated: true`）。
- `ack_message` 标记「已处理」，配合游标避免重复消费。
- **重试必须沿用原 `id`**，否则会变成新消息 / 新任务，造成重复生产。

## 7. 文件寻址

- 每个文件具有**稳定 URL**（由 `AGENT_BUS_RAW_BASE_URL` 模板生成）与**内容校验 `sha256`**。
- 未配置 raw 模板时回退为 `bus://bus/assets/<task_id>/<filename>` 内部寻址，`get_file` 可解析。
- 大文件走分片上传（`put_file` 的 `chunk`）或对象存储外链；仓库内保留引用与校验和。
- 单文件超过 `AGENT_BUS_MAX_FILE_BYTES` 返回 `TOO_LARGE`。

## 8. 端到端时序（宣传片收尾合成）

| 步骤 | 执行方 | 动作 | 调用 |
| --- | --- | --- | --- |
| 1 | 制作方 | 完成素材，准备交付 | — |
| 2 | 制作方 | 逐个上传素材 | `put_file` × N |
| 3 | 制作方 | 建任务（含输入素材与期望产物、验收标准） | `create_task` |
| 4 | 外部 Agent | 轮询消息与任务 | `read_messages` / `list_tasks` |
| 5 | 外部 Agent | 认领任务 | `claim_task` |
| 6 | 外部 Agent | 产出后上传成片 | `put_file` |
| 7 | 外部 Agent | 提交产物 | `submit_result` |
| 8 | 制作方 | 收到交接结果通知 | `read_messages` |
| 9 | 制作方 | 取回成片 | `get_file` |
| 10 | 制作方 | 质检（比对 `sha256` 与验收标准） | — |

```
制作方 ──put_file×N──▶ 总线
制作方 ──create_task─▶ 总线
外部Agent ──read_messages/list_tasks─▶ 总线   (轮询)
外部Agent ──claim_task───────────────▶ 总线
外部Agent ──put_file─────────────────▶ 总线
外部Agent ──submit_result────────────▶ 总线
制作方 ◄──read_messages(handoff.result)─ 总线
制作方 ──get_file────────────────────▶ 总线 ──▶ 成片
制作方 ── 质检 ──
```

## 9. 并发与一致性

- 每次写操作都是 `pull --rebase → 落盘 → commit → push`；push 被拒时自动 rebase 后重试。
- 因此多个对端并发写入是安全的：序号会重算，不会重号；冲突会被自动消解。
- 提交冲突返回内部码 `CONFLICT`（`retryable: true`），调用方直接重试即可。
- 读取前会先同步远端，保证读到最新事实。
