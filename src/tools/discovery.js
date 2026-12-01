/**
 * A. 能力发现（蓝图 4.1）
 *   whoami        —— 返回本端身份与能力清单
 *   get_manifest  —— 返回协议版本与能力矩阵
 */
import { defineTool, isToolAllowed } from '../context.js';
import { TOOL_MATRIX, MESSAGE_TYPES, TASK_STATES } from '../lib/protocol.js';
import { nowIso } from '../lib/ids.js';

export function register(server, ctx) {
  server.registerTool(
    'whoami',
    {
      title: 'whoami',
      description:
        '返回本端 peer 标识、可用能力清单（受白名单收窄）与配额。同时把本端登记到 bus/peers/<peer>.json。',
      inputSchema: {},
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    defineTool(ctx, 'whoami', async () => {
      const { peer } = ctx.config;
      const capabilities = TOOL_MATRIX.map((t) => t.name).filter((name) => isToolAllowed(ctx, peer, name));

      // 对端登记（蓝图 3.1：bus/peers/<peer>.json 覆盖写）
      const registered = await ctx.bus.writePeer(peer, {
        capabilities,
        status: 'active',
        // 凭据引用：只记录"引用名"，绝不记录令牌本身（蓝图 5.5）
        credential_ref: ctx.config.peerToken ? `env:AGENT_BUS_PEER_TOKEN` : 'open-dev',
        protocol_version: ctx.config.protocolVersion,
      });

      return {
        peer,
        capabilities,
        quotas: {
          rate_per_min: ctx.config.ratePerMin,
          generation_quota_per_min: ctx.config.genQuotaPerMin,
          max_file_bytes: ctx.config.maxFileBytes,
          message_window: ctx.config.messageWindow,
        },
        auth_mode: ctx.config.peers.size === 0 ? 'open-dev' : 'token',
        repo_branch: ctx.config.branch,
        generation: {
          provider: ctx.provider.name,
          enabled: Boolean(ctx.provider.configured),
          kinds: ctx.provider.kinds,
        },
        registered_at: registered?.first_seen || nowIso(),
        last_seen: registered?.last_seen || nowIso(),
      };
    })
  );

  server.registerTool(
    'get_manifest',
    {
      title: 'get_manifest',
      description: '返回协议版本、工具能力矩阵、消息类型枚举与任务状态枚举（蓝图 4.1）。',
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    defineTool(ctx, 'get_manifest', async () => {
      return {
        protocol_version: ctx.config.protocolVersion,
        tool_matrix: TOOL_MATRIX,
        message_types: MESSAGE_TYPES,
        task_states: TASK_STATES,
        bus: {
          kind: 'git',
          branch: ctx.config.branch,
          directories: {
            messages: 'bus/messages/',
            tasks: 'bus/tasks/<task_id>.json',
            assets: 'bus/assets/<task_id>/<filename>',
            peers: 'bus/peers/<peer>.json',
          },
        },
        errors: [
          'UNAUTHORIZED',
          'FORBIDDEN',
          'FORBIDDEN_TARGET',
          'NOT_FOUND',
          'INVALID_STATE',
          'INVALID_INPUT',
          'INVALID_TYPE',
          'INVALID_LIMIT',
          'INVALID_FILTER',
          'CURSOR_EXPIRED',
          'ALREADY_CLAIMED',
          'RATE_LIMITED',
          'QUOTA_EXCEEDED',
          'TOO_LARGE',
          'CHECKSUM_MISMATCH',
          'CONFIRM_REQUIRED',
          'DISABLED',
        ],
      };
    })
  );
}
