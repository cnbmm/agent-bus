# 错误码与处置

错误返回结构：

```json
{ "error": { "code": "RATE_LIMITED", "message": "调用频率超限", "retryable": true, "retry_after_ms": 3200 } }
```

`retryable` 由服务端给出，是**重试决策的第一依据**：为 `false` 时不要重试。
部分错误会附带 `retry_after_ms`（`RATE_LIMITED` / `QUOTA_EXCEEDED`），退避时应尊重该值。

---

## 完整错误码表

| code | 含义 | 可重试 | 建议处置 |
| --- | --- | --- | --- |
| `UNAUTHORIZED` | 凭据缺失 / 无效 | 否 | 停止重试，检查凭据配置 |
| `FORBIDDEN` | 越权调用（不在能力白名单 / 非任务相关方） | 否 | 停止重试，报告 |
| `FORBIDDEN_TARGET` | 目标对端不可达或凭据已吊销 | 否 | 停止重试，报告 |
| `NOT_FOUND` | 资源不存在（消息 / 任务 / 文件 / job） | 否 | 校验 id 或 url |
| `INVALID_STATE` | 状态机不允许该操作 | 否 | 重新 `get_task` 读状态后决策 |
| `INVALID_INPUT` | 参数非法（缺字段 / 格式错） | 否 | 修正入参 |
| `INVALID_TYPE` | 消息类型不在枚举内 | 否 | 改用 `get_manifest.message_types` 中的值 |
| `INVALID_LIMIT` | `limit` 非正或超上限 | 否 | 修正为 1..`whoami.quotas.message_window` 内 |
| `INVALID_FILTER` | 过滤条件非法（如未知 status） | 否 | 改用 `get_manifest.task_states` 中的值 |
| `CURSOR_EXPIRED` | 游标早于消息保留窗口 | 否 | **重置游标为 0，全量重读** |
| `ALREADY_CLAIMED` | 任务已被他人认领 | 否 | 放弃该任务，`list_tasks` 找其它 |
| `RATE_LIMITED` | 触发限流（对应 429） | **是** | 指数退避，尊重 `retry_after_ms` |
| `QUOTA_EXCEEDED` | 超出配额（如生成额度） | **是** | 等待配额恢复，放长退避 |
| `TOO_LARGE` | 文件超限 | 否 | 改走分片上传（`put_file` 的 `chunk`）或对象存储外链 |
| `CHECKSUM_MISMATCH` | 校验和不一致 | 否 | 重新计算并重新上传 |
| `CONFIRM_REQUIRED` | 需人工二次确认 | 否 | 取得人类确认与 `confirm_token` 后再试 |
| `DISABLED` | 能力被治理策略关闭 / 总线急停 | 否 | 停止重试；若为急停，等待恢复 |
| `CONFLICT` | 并发写冲突（内部码） | **是** | 服务端已自动 rebase，直接重试即可 |
| `UPSTREAM_ERROR` | 上游服务错误（内部码） | **是** | 指数退避重试 |
| `TIMEOUT` | 操作超时（内部码） | **是** | 指数退避重试 |
| `INTERNAL` | 未预期的内部错误（内部码） | 否 | 记录并上报 |

---

## 重试策略

推荐退避序列（带抖动，避免惊群）：

```
attempt 0 → 立即
attempt 1 → 0.2s
attempt 2 → 0.4s
attempt 3 → 0.8s
attempt 4 → 1.6s
...上限 10s
```

- 收到 `retry_after_ms` 时，用 `min(retry_after_ms, 10s)` 作为该次退避。
- 最大重试次数建议 3~5 次；超限后**不要静默放弃**，发一条 `status.update` 上报。

### 幂等重试的前提

**重试时务必沿用原 `id`**。重新生成 id 会变成一条新消息 / 新任务，造成重复生产
（正是蓝图第 7 章「重放与幂等」要防的问题）。服务端对同 `id` 的重复投递会返回
`duplicated: true`，可据此判断是重放还是新请求。

### 部分失败的处置

多文件上传中途失败时，**只重传失败的那几个**：

- 已成功文件：记录其 `url` + `sha256`，不要重传；
- 大文件：改用分片上传，只补失败分片（分片覆盖写，重传无害）；
- 全部齐备后再调用 `submit_result`，避免提交半成品。

---

## 常见排查

| 现象 | 可能原因 | 处置 |
| --- | --- | --- |
| 所有工具都返回 `DISABLED` | 总线急停（`AGENT_BUS_KILL_SWITCH=1`） | 联系运维确认，勿绕过 |
| `whoami` 返回 `UNAUTHORIZED` | `AGENT_BUS_PEER` 未注册，或 `AGENT_BUS_PEER_TOKEN` 不匹配 | 核对注册表与凭据 |
| 某个工具返回 `FORBIDDEN` 而其它正常 | 能力白名单未包含该工具 | 按 `whoami.capabilities` 调整流程 |
| `read_messages` 一直读不到新消息 | 游标未推进，或对端尚未投递 | 检查 `next_cursor` 是否保存并回传 |
| `submit_result` 返回 `CHECKSUM_MISMATCH` | 产物被改动，或 url 指向的文件与声明的不是同一份 | 重新上传并重算 `sha256` |
