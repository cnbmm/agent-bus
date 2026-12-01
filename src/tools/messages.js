/**
 * B. 消息通信（蓝图 4.2）
 *   post_message  —— 投递一条消息到总线
 *   read_messages —— 按游标增量读取消息
 *   ack_message   —— 确认已处理某消息
 *
 * 消息信封字段严格对齐蓝图 3.2：
 *   id / ts / from / to / type / task_ref? / payload / attachments?
 */
import { z } from 'zod';
import { defineTool } from '../context.js';
import { err } from '../lib/errors.js';
import { MESSAGE_TYPES } from '../lib/protocol.js';
import { newMessageId, nowIso, isValidSha256 } from '../lib/ids.js';

/** 广播标识（蓝图 3.2：接收方 peer 标识，或广播标识）。 */
const BROADCAST = new Set(['*', 'broadcast', 'all']);

/**
 * 附件元素（蓝图 3.2）。
 *
 * 注意：schema 刻意保持「宽松」，把取值校验留给 handler —— 这样非法输入会返回
 * 蓝图 4.6 定义的结构化错误码（INVALID_TYPE / INVALID_INPUT…），
 * 而不是 MCP 协议层的 -32602 校验错误。
 */
const attachmentSchema = z.object({
  name: z.string().describe('文件名'),
  url: z.string().describe('稳定下载直链'),
  sha256: z.string().optional().describe('内容校验和（蓝图 5.3 要求必填，服务端强制校验）'),
  mime: z.string().optional().describe('媒体类型'),
});

export function register(server, ctx) {
  // -------------------------------------------------------------------------
  // post_message
  // -------------------------------------------------------------------------
  server.registerTool(
    'post_message',
    {
      title: 'post_message',
      description:
        '向总线追加一条消息（幂等：同 id 重复投递安全忽略）。type 取值见 get_manifest.message_types；' +
        'attachments[] 必须含 sha256。',
      inputSchema: {
        to: z.string().optional().describe('接收方 peer 标识，或广播标识（* / broadcast / all）'),
        type: z
          .string()
          .optional()
          .describe(`消息类型：${MESSAGE_TYPES.join(' / ')}（非法取值返回 INVALID_TYPE）`),
        task_ref: z.string().optional().describe('关联任务卡 id'),
        payload: z.record(z.any()).optional().describe('业务负载，结构由 type 决定'),
        attachments: z.array(attachmentSchema).optional().describe('附件列表'),
        id: z.string().optional().describe('幂等键；不传则服务端生成'),
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    defineTool(ctx, 'post_message', async (args) => {
      const { to, type, task_ref, payload, attachments, id } = args;

      if (!to || !String(to).trim()) {
        throw err.invalidInput('to 不能为空（接收方 peer 标识或广播标识）');
      }
      if (!MESSAGE_TYPES.includes(type)) {
        throw err.invalidType(`未知消息类型：${type}（允许：${MESSAGE_TYPES.join(', ')}）`);
      }
      if (ctx.config.revokedPeers.has(to)) {
        throw err.forbiddenTarget(`目标对端 ${to} 凭据已被吊销，拒绝投递`);
      }
      if (attachments) {
        for (const [i, a] of attachments.entries()) {
          if (!isValidSha256(a.sha256)) {
            throw err.invalidInput(`attachments[${i}].sha256 缺失或格式非法（蓝图 5.3 要求必填）`);
          }
        }
      }
      if (task_ref && !ctx.bus.readTask(task_ref)) {
        // 不阻断投递，但明确告知引用悬空（对端可能先发消息后建卡）
        process.stderr.write(`[agent-bus] post_message 引用了不存在的 task_ref=${task_ref}\n`);
      }

      const envelope = {
        id: id || newMessageId(),
        ts: nowIso(),
        from: ctx.config.peer,
        to,
        type,
        ...(task_ref ? { task_ref } : {}),
        payload: payload ?? {},
        ...(attachments && attachments.length ? { attachments } : {}),
      };

      const res = await ctx.bus.appendMessage(envelope);
      return { id: res.id, ts: res.ts, seq: res.seq, ...(res.duplicated ? { duplicated: true } : {}) };
    })
  );

  // -------------------------------------------------------------------------
  // read_messages
  // -------------------------------------------------------------------------
  server.registerTool(
    'read_messages',
    {
      title: 'read_messages',
      description:
        '按单调递增游标增量读取消息。游标由读取方本地保存（服务端无状态，不替对端持久化）。' +
        '返回 next_cursor 作为下次调用的 since。',
      inputSchema: {
        since: z.number().int().optional().describe('上次返回的 next_cursor；首次读传 0 或省略'),
        channel: z.string().optional().describe('按频道过滤（匹配 to / from / payload.channel）'),
        limit: z.number().int().optional().describe('本次最多返回条数（非法值返回 INVALID_LIMIT）'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    defineTool(ctx, 'read_messages', async (args) => {
      const since = args.since ?? 0;
      const limit = args.limit ?? 100;

      if (!Number.isInteger(since) || since < 0) {
        throw err.invalidInput(`since 必须为非负整数，收到：${args.since}`);
      }
      if (!Number.isInteger(limit) || limit <= 0) {
        throw err.invalidLimit(`limit 必须为正整数，收到：${args.limit}`);
      }
      if (limit > ctx.config.maxLimit) {
        throw err.invalidLimit(`limit 超过上限 ${ctx.config.maxLimit}，收到：${limit}`);
      }

      await ctx.bus.pull(); // 读前同步，保证读到最新事实
      const { messages, next_cursor, total } = ctx.bus.readMessages({
        since,
        channel: args.channel,
        limit,
      });

      // 标注本端是否已 ack（便于对端做重放判定，蓝图 3.6）
      const acked = ctx.bus.readAcks(ctx.config.peer);
      const decorated = messages.map((m) => ({ ...m, acked_by_me: acked.has(m.id) }));

      return { messages: decorated, next_cursor, total, has_more: total > messages.length };
    })
  );

  // -------------------------------------------------------------------------
  // ack_message
  // -------------------------------------------------------------------------
  server.registerTool(
    'ack_message',
    {
      title: 'ack_message',
      description: '确认已处理某条消息，用于游标推进与重放判定。幂等。',
      inputSchema: {
        id: z.string().describe('要确认的消息 id'),
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    defineTool(ctx, 'ack_message', async (args) => {
      await ctx.bus.pull();
      const all = ctx.bus.readAllMessages();
      const found = all.find((m) => m.id === args.id);
      if (!found) {
        throw err.notFound(`消息不存在：${args.id}`);
      }
      const res = await ctx.bus.ackMessage(ctx.config.peer, args.id);
      return { id: args.id, acked: true, ...(res.duplicated ? { duplicated: true } : {}) };
    })
  );
}

export { BROADCAST };
