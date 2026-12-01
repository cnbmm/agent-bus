# 工具接口完整定义

所有工具遵循统一约定：入参为 JSON object，返回为 JSON object；失败时返回结构化 `error`（含 `code` / `message` / `retryable`）。
返回体形如：

```json
{ "error": { "code": "INVALID_STATE", "message": "状态 open 不允许提交产物", "retryable": false } }
```

---

## A. 能力发现

### `whoami`

返回本端身份、可用能力清单与配额，并把本端登记到 `bus/peers/<peer>.json`。

- **入参**：无
- **返回**：

```json
{
  "peer": "peer-a",
  "capabilities": ["whoami", "get_manifest", "post_message", "..."],
  "quotas": {
    "rate_per_min": 120,
    "generation_quota_per_min": 10,
    "max_file_bytes": 52428800,
    "message_window": 10000
  },
  "auth_mode": "token",
  "repo_branch": "main",
  "generation": { "provider": "openai-compatible", "enabled": true, "kinds": ["image", "video"] },
  "registered_at": "2026-01-01T00:00:00.000Z",
  "last_seen": "2026-01-01T00:00:00.000Z"
}
```

- **错误**：`UNAUTHORIZED`

### `get_manifest`

返回协议版本、工具能力矩阵、消息类型枚举、任务状态枚举与总线目录约定。

- **入参**：无
- **返回**：`{ protocol_version, tool_matrix[], message_types[], task_states[], bus, errors[] }`
- **错误**：`UNAUTHORIZED`

---

## B. 消息通信

### `post_message`

投递一条消息到总线。**幂等**：同 `id` 重复投递安全忽略。

- **入参**：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `to` | string | 是 | 接收方 peer，或广播标识 `*` / `broadcast` / `all` |
| `type` | string | 是 | `handoff.request` / `handoff.result` / `status.update` / `note` / `ack` |
| `task_ref` | string | 否 | 关联任务 id |
| `payload` | object | 是 | 业务负载 |
| `attachments` | array | 否 | 每项 `{ name, url, sha256, mime }`，`sha256` 必填 |
| `id` | string | 否 | 幂等键，不传则服务端生成 |

- **返回**：`{ id, ts, seq, duplicated? }`
- **错误**：`INVALID_TYPE`、`INVALID_INPUT`、`FORBIDDEN_TARGET`、`RATE_LIMITED`

### `read_messages`

按单调递增游标增量读取消息。**游标由读取方本地保存**（服务端无状态）。

- **入参**：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `since` | integer ≥ 0 | 否 | 上次的 `next_cursor`；首次传 0 或省略 |
| `channel` | string | 否 | 匹配 `to` / `from` / `payload.channel` |
| `limit` | integer > 0 | 否 | 默认 100，上限见 `whoami.quotas` |

- **返回**：

```json
{
  "messages": [
    {
      "id": "msg_...", "ts": "...", "from": "peer-a", "to": "peer-b",
      "type": "handoff.request", "task_ref": "task_...",
      "payload": {}, "attachments": [{ "name": "...", "url": "...", "sha256": "...", "mime": "..." }],
      "seq": 1, "acked_by_me": false
    }
  ],
  "next_cursor": 1,
  "total": 1,
  "has_more": false
}
```

- **错误**：`CURSOR_EXPIRED`（游标早于保留窗口，重置为 0 全量重读）、`INVALID_LIMIT`、`INVALID_INPUT`

### `ack_message`

确认已处理某条消息，用于游标推进与重放判定。幂等。

- **入参**：`{ id }`
- **返回**：`{ id, acked: true, duplicated? }`
- **错误**：`NOT_FOUND`

---

## C. 文件交接

### `put_file`

上传文件到 `bus/assets/<task_id>/<name>`，返回稳定直链与 `sha256`。

- **入参**：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `task_id` | string | 否 | 归档任务 id；省略落入 `bus/assets/_shared/` |
| `name` | string | 是 | 文件名（仅 basename，禁止 `/` `\` `..`） |
| `mime` | string | 否 | 默认 `application/octet-stream` |
| `content` | string | 二选一 | 文件内容的 **base64** |
| `chunk` | object | 二选一 | 分片：`{ upload_id, index, total, data }` |
| `sha256` | string | 否 | 调用方声明的校验和，服务端比对 |

- **返回（整文件 / 分片完成）**：`{ url, sha256, size, path, mime, status: "uploaded" }`
- **返回（分片未齐）**：`{ status: "chunk_received", upload_id, received, total }`
- **错误**：`TOO_LARGE`、`QUOTA_EXCEEDED`、`CHECKSUM_MISMATCH`、`INVALID_INPUT`

> **分片用法**：先按 `index` 逐片投递（`total` 固定、`upload_id` 固定），全部到齐后自动组装。
> 中途失败**只重传失败分片**，已收到的分片重传也无害（覆盖写，幂等）。

### `get_file`

获取文件下载直链与元数据。

- **入参**：`{ url? , name?, task_id? }` —— `url` 与 `name` 二选一
- **返回**：`{ url, sha256, mime, name, size, expires_at }`
  （git raw 直链稳定不过期，`expires_at` 返回 `null`）
- **错误**：`NOT_FOUND`、`FORBIDDEN`（越界访问 `bus/assets/` 之外）、`INVALID_INPUT`

### `list_files`

列出某任务目录下的全部文件。

- **入参**：`{ task_id? }`（省略则列 `_shared`）
- **返回**：`{ task_id, files: [{ name, url, sha256, mime, size }], count }`
- **错误**：`NOT_FOUND`

### `delete_file`

删除文件（**破坏性操作**，需人工二次确认）。

- **入参**：`{ url, confirm_token }`
- **返回**：`{ url, deleted: true, path }`
- **错误**：`CONFIRM_REQUIRED`、`FORBIDDEN`、`NOT_FOUND`

> `confirm_token` 必须与部署方配置的 `AGENT_BUS_CONFIRM_TOKEN` 一致。**不要猜测或复用令牌**；
> 拿不到令牌时应当向人类请求确认，而不是绕过。

---

## D. 任务编排

### `create_task`

创建任务卡，初始状态 `open`。

- **入参**：`{ title, inputs[], expected_outputs[], params?, acceptance_criteria[] }`
  - `inputs[]` 每项 `{ name, url, sha256, mime? }`
  - `expected_outputs[]` / `acceptance_criteria[]` 至少各一条
- **返回**：`{ id, status: "open", created_at }`
- **错误**：`INVALID_INPUT`、`QUOTA_EXCEEDED`

### `list_tasks`

- **入参**：`{ status?, assignee?, limit? }`
- **返回**：`{ tasks[], next_cursor, total, has_more }`
- **错误**：`INVALID_FILTER`

### `get_task`

- **入参**：`{ id }`
- **返回**：`{ task }`（含 `history[]` 状态迁移轨迹）
- **错误**：`NOT_FOUND`

### `claim_task`

认领任务：`open → claimed`。本人重复认领幂等。

- **入参**：`{ id }`
- **返回**：`{ id, status: "claimed", assignee, duplicated? }`
- **错误**：`ALREADY_CLAIMED`、`INVALID_STATE`、`NOT_FOUND`

### `update_task`

更新任务状态或字段。状态迁移必须符合状态机；仅创建方或认领方可更新。

- **入参**：`{ id, patch: { status?, title?, params?, expected_outputs?, acceptance_criteria?, assignee? } }`
- **返回**：`{ id, status, updated_at }`
- **错误**：`INVALID_STATE`、`FORBIDDEN`、`NOT_FOUND`

### `submit_result`

提交产物并把状态推进到 `done`。若 `artifact.url` 指向本总线文件，服务端会重算 `sha256` 比对。

- **入参**：`{ id, artifacts: [{ name, url, sha256, mime? }], note? }`
- **返回**：`{ id, status: "done", artifacts, duplicated? }`
- **错误**：`INVALID_STATE`、`CHECKSUM_MISMATCH`、`FORBIDDEN`、`NOT_FOUND`

### `cancel_task`

取消任务：`open` / `claimed` / `in_progress` → `cancelled`。终态不可取消。

- **入参**：`{ id, reason? }`
- **返回**：`{ id, status: "cancelled", duplicated? }`
- **错误**：`INVALID_STATE`、`FORBIDDEN`、`NOT_FOUND`

---

## E. 生成能力（可插拔 provider）

后端由环境变量配置（base URL + api key + model），**代码中不绑定任何厂商**。未配置时返回 `DISABLED`。

### `generate_image` / `generate_video`

- **入参**：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `prompt` | string | 是 | 生成提示词 |
| `params` | object | 否 | 如 `size` / `duration` / `seed` / `style`，原样透传 provider |
| `task_ref` | string | 否 | 关联任务 id；产物自动归档到该任务目录 |
| `confirm_token` | string | 条件 | 启用 `AGENT_BUS_GEN_REQUIRE_CONFIRM` 时必填 |

- **返回**：`{ job_id, status, kind, result? }`
- **错误**：`DISABLED`、`QUOTA_EXCEEDED`、`CONFIRM_REQUIRED`、`INVALID_INPUT`、`NOT_FOUND`

### `get_generation_status`

查询进度。非终态且 provider 可用时会向上游轮询并更新总线 job 记录；完成后若 job 关联 `task_ref`，
产物会自动下载并归档到 `bus/assets/<task_ref>/`。

- **入参**：`{ job_id }`
- **返回**：

```json
{
  "job_id": "job_...",
  "status": "done",
  "kind": "image",
  "result": {
    "bus_url": "https://.../raw/main/bus/assets/<task_ref>/job_....png",
    "sha256": "...",
    "size": 12345,
    "archived_to": "bus/assets/<task_ref>/job_....png",
    "upstream_url": "https://upstream/....png"
  },
  "updated_at": "..."
}
```

- **错误**：`NOT_FOUND`

> 生成 job 状态取值：`queued` / `in_progress` / `done` / `failed` / `cancelled`。
> 查询到 `done` 后，用 `result.bus_url` + `result.sha256` 即可作为 `submit_result` 的产物引用。
