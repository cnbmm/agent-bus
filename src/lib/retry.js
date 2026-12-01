/**
 * 重试与退避 —— 对齐蓝图 5.4 错误与重试约定。
 *
 * - 网络超时 / 429 / CONFLICT：指数退避重试
 * - RATE_LIMITED 尊重上游给出的 Retry-After
 * - 不可重试的错误码立即抛出
 */
import { BusError, ERROR_CODES } from './errors.js';

const RETRYABLE_CODES = new Set([
  ERROR_CODES.RATE_LIMITED,
  ERROR_CODES.CONFLICT,
  ERROR_CODES.UPSTREAM_ERROR,
  ERROR_CODES.TIMEOUT,
  ERROR_CODES.INTERNAL,
  ERROR_CODES.QUOTA_EXCEEDED, // 配额恢复后可重试，但退避更长
]);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 指数退避执行。
 * @template T
 * @param {() => Promise<T>} fn
 * @param {object} opts
 * @param {number} [opts.retries=3] 最大重试次数
 * @param {number} [opts.baseMs=200] 初始退避
 * @param {number} [opts.maxMs=10000] 退避上限
 * @param {string} [opts.label] 用于错误信息
 * @returns {Promise<T>}
 */
export async function withRetry(fn, opts = {}) {
  const { retries = 3, baseMs = 200, maxMs = 10000, label = 'operation' } = opts;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn(attempt);
    } catch (e) {
      lastErr = e;
      const isBus = e instanceof BusError;
      const code = isBus ? e.code : null;
      const retryable = isBus ? RETRYABLE_CODES.has(code) : true; // 未知错误（网络层）默认可重试
      if (!retryable || attempt === retries) throw e;

      // 尊重 Retry-After
      let delay;
      const retryAfter = isBus && e.extra && e.extra.retry_after_ms;
      if (retryAfter != null) {
        delay = Math.min(retryAfter, maxMs);
      } else {
        // 指数退避 + 抖动，避免对端同时重试造成惊群
        const exp = Math.min(baseMs * 2 ** attempt, maxMs);
        delay = Math.round(exp * (0.7 + Math.random() * 0.6));
      }
      await sleep(delay);
    }
  }
  throw lastErr;
}

/**
 * 带超时的 fetch。
 * @param {string} url
 * @param {object} init
 * @param {number} timeoutMs
 */
export async function fetchWithTimeout(url, init = {}, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (e) {
    if (e && e.name === 'AbortError') {
      throw new BusError(ERROR_CODES.TIMEOUT, `请求超时（${timeoutMs}ms）：${url}`);
    }
    throw new BusError(ERROR_CODES.UPSTREAM_ERROR, `网络请求失败：${e.message}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 按对端的滑动窗口限流器（内存态，best-effort）。
 * 蓝图 2.2：MCP 服务本身不持久化业务状态；限流窗口属于运行时保护，允许重启丢失。
 */
export class SlidingWindowLimiter {
  constructor(limitPerMin) {
    this.limit = limitPerMin;
    this.hits = new Map(); // key -> number[]
  }

  /**
   * @param {string} key 限流维度（通常是 peer）
   * @param {string} [bucket] 子桶（如 'gen' 用于生成配额）
   * @param {number} [limitOverride]
   * @returns {{ok: true} | {ok: false, retryAfterMs: number}}
   */
  check(key, bucket = '', limitOverride) {
    const limit = limitOverride ?? this.limit;
    if (!limit || limit <= 0) return { ok: true }; // <=0 视为不限流
    const k = `${key}::${bucket}`;
    const now = Date.now();
    const windowStart = now - 60000;
    const arr = (this.hits.get(k) || []).filter((t) => t > windowStart);
    if (arr.length >= limit) {
      const retryAfterMs = Math.max(1, arr[0] + 60000 - now);
      this.hits.set(k, arr);
      return { ok: false, retryAfterMs };
    }
    arr.push(now);
    this.hits.set(k, arr);
    return { ok: true };
  }
}
