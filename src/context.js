/**
 * 运行时上下文：把 config / bus / provider / 治理组件组装成一个 context，
 * 并提供 defineTool() —— 所有工具统一经过「急停 → 鉴权 → 白名单 → 限流 → 审计 → 错误包装」。
 *
 * 蓝图第 7 章治理要求的落地位置就在本文件。
 */
import { GitBus } from './bus/git-bus.js';
import { createProvider } from './providers/generation.js';
import { BusError, err, ERROR_CODES } from './lib/errors.js';
import { SlidingWindowLimiter } from './lib/retry.js';
import { nowIso } from './lib/ids.js';

/** 需要人工二次确认的工具（蓝图 5.5 / 7）。 */
const CONFIRM_REQUIRED_TOOLS = new Set(['delete_file']);

/** 生成类工具，走独立配额桶。 */
const GENERATION_TOOLS = new Set(['generate_image', 'generate_video']);

export function createContext(config, { bus, provider } = {}) {
  return {
    config,
    bus: bus || new GitBus(config),
    provider: provider || createProvider(config.gen),
    limiter: new SlidingWindowLimiter(config.ratePerMin),
    genLimiter: new SlidingWindowLimiter(config.genQuotaPerMin),
    startedAt: nowIso(),
  };
}

/**
 * 鉴权：校验本端 peer 与其出示的凭据。
 * 蓝图 2.2 / 7：MCP 服务持有仓库凭据；对端凭据与仓库凭据解耦。
 *
 * - 未配置 AGENT_BUS_PEERS：单机开发模式，只要声明了 peer 即放行；
 * - 已配置注册表：peer 必须在表内，且出示的 token 必须与注册值一致（恒定时间比较）。
 */
export function authenticate(ctx) {
  const { peer, peerToken, peers } = ctx.config;
  if (!peer) {
    throw err.unauthorized('未配置 AGENT_BUS_PEER（本端身份）');
  }
  if (ctx.config.revokedPeers.has(peer)) {
    throw err.forbidden(`对端 ${peer} 凭据已被吊销`);
  }
  if (peers.size === 0) {
    return { peer, mode: 'open-dev' };
  }
  const registered = peers.get(peer);
  if (registered === undefined) {
    throw err.unauthorized(`对端 ${peer} 未在 AGENT_BUS_PEERS 注册`);
  }
  if (!peerToken || !timingSafeEqual(peerToken, registered)) {
    throw err.unauthorized('对端凭据无效');
  }
  return { peer, mode: 'token' };
}

/** 恒定时间字符串比较，避免时序侧信道。 */
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/** 能力白名单（蓝图第 7 章：即使全局全开放，仍按对端收窄工具子集）。 */
export function isToolAllowed(ctx, peer, tool) {
  const list = ctx.config.allowList;
  if (!list || list.size === 0) return true; // 未配置 => 全开放
  const allowed = list.get(peer);
  if (allowed === undefined) return false;
  return allowed.includes('*') || allowed.includes(tool);
}

/** 统一返回体：成功。 */
export function ok(obj) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
    structuredContent: obj,
  };
}

/** 统一返回体：失败（蓝图 4.6 结构化 error）。 */
export function fail(e) {
  const payload =
    e instanceof BusError
      ? { error: e.toJSON() }
      : { error: { code: ERROR_CODES.INTERNAL, message: e?.message || String(e), retryable: false } };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: true,
  };
}

/**
 * 定义一个工具：统一治理与错误包装。
 * @param {object} ctx
 * @param {string} name 工具名
 * @param {(args:object, ctx:object)=>Promise<object>} handler 业务实现
 */
export function defineTool(ctx, name, handler) {
  return async (args = {}) => {
    const t0 = Date.now();
    let identity = null;
    try {
      // 1) 急停（蓝图第 7 章熔断）
      if (ctx.config.killSwitch) {
        throw err.disabled('总线已进入急停状态（AGENT_BUS_KILL_SWITCH=1）');
      }

      // 2) 鉴权
      identity = authenticate(ctx);

      // 3) 能力白名单
      if (!isToolAllowed(ctx, identity.peer, name)) {
        throw err.forbidden(`对端 ${identity.peer} 未被授权调用 ${name}`);
      }

      // 4) 限流 / 配额
      const bucket = GENERATION_TOOLS.has(name) ? 'gen' : 'call';
      const limiter = GENERATION_TOOLS.has(name) ? ctx.genLimiter : ctx.limiter;
      const rl = limiter.check(identity.peer, bucket);
      if (!rl.ok) {
        if (GENERATION_TOOLS.has(name)) {
          throw err.quotaExceeded('生成配额已用尽', { retry_after_ms: rl.retryAfterMs });
        }
        throw err.rateLimited('调用频率超限', { retry_after_ms: rl.retryAfterMs });
      }

      // 5) 破坏性操作二次确认（蓝图 5.5）
      if (CONFIRM_REQUIRED_TOOLS.has(name)) {
        requireConfirm(ctx, args);
      }

      // 6) 执行业务
      const result = await handler(args, ctx);

      // 7) 审计（成功）
      await auditSafe(ctx, {
        ts: nowIso(),
        tool: name,
        peer: identity.peer,
        ok: true,
        ms: Date.now() - t0,
      });
      return ok(result);
    } catch (e) {
      await auditSafe(ctx, {
        ts: nowIso(),
        tool: name,
        peer: identity?.peer ?? null,
        ok: false,
        code: e instanceof BusError ? e.code : ERROR_CODES.INTERNAL,
        ms: Date.now() - t0,
      });
      return fail(e);
    }
  };
}

/** 破坏性操作确认令牌校验。 */
export function requireConfirm(ctx, args) {
  const expected = ctx.config.confirmToken;
  const provided = args && args.confirm_token;
  if (!expected) {
    throw err.confirmRequired(
      '未配置 AGENT_BUS_CONFIRM_TOKEN，破坏性操作被拒绝（蓝图 5.5：删除文件须人工确认）'
    );
  }
  if (!provided || !timingSafeEqual(String(provided), expected)) {
    throw err.confirmRequired('confirm_token 缺失或不正确，需人工二次确认');
  }
}

/** 审计写失败不阻断业务（蓝图第 7 章：审计是硬约束，但不应导致业务雪崩）。 */
async function auditSafe(ctx, entry) {
  try {
    await ctx.bus.audit(entry);
  } catch (e) {
    process.stderr.write(`[agent-bus] audit 异常（已忽略）：${e.message}\n`);
  }
}

export { CONFIRM_REQUIRED_TOOLS, GENERATION_TOOLS };
