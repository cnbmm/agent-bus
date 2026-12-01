/**
 * 统一错误模型 —— 严格对齐蓝图 4.6 通用错误码。
 *
 * 所有工具失败时返回结构化 error：{ code, message, retryable, retry_after_ms? }
 * 抛出 BusError 会被工具包装层捕获并转成该结构。
 */

/** 蓝图 4.6 定义的全部错误码。 */
export const ERROR_CODES = Object.freeze({
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  FORBIDDEN_TARGET: 'FORBIDDEN_TARGET',
  NOT_FOUND: 'NOT_FOUND',
  INVALID_STATE: 'INVALID_STATE',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_TYPE: 'INVALID_TYPE',
  INVALID_LIMIT: 'INVALID_LIMIT',
  INVALID_FILTER: 'INVALID_FILTER',
  CURSOR_EXPIRED: 'CURSOR_EXPIRED',
  ALREADY_CLAIMED: 'ALREADY_CLAIMED',
  RATE_LIMITED: 'RATE_LIMITED',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  TOO_LARGE: 'TOO_LARGE',
  CHECKSUM_MISMATCH: 'CHECKSUM_MISMATCH',
  CONFIRM_REQUIRED: 'CONFIRM_REQUIRED',
  DISABLED: 'DISABLED',
  // 以下为本实现补充的内部码（不改变蓝图语义）
  CONFLICT: 'CONFLICT',
  UPSTREAM_ERROR: 'UPSTREAM_ERROR',
  TIMEOUT: 'TIMEOUT',
  INTERNAL: 'INTERNAL',
});

/** 蓝图 4.6 建议处置中「不可重试」的码，其余默认按可重试处理。 */
const NON_RETRYABLE = new Set([
  ERROR_CODES.UNAUTHORIZED,
  ERROR_CODES.FORBIDDEN,
  ERROR_CODES.FORBIDDEN_TARGET,
  ERROR_CODES.NOT_FOUND,
  ERROR_CODES.INVALID_STATE,
  ERROR_CODES.INVALID_INPUT,
  ERROR_CODES.INVALID_TYPE,
  ERROR_CODES.INVALID_LIMIT,
  ERROR_CODES.INVALID_FILTER,
  ERROR_CODES.ALREADY_CLAIMED,
  ERROR_CODES.TOO_LARGE,
  ERROR_CODES.CHECKSUM_MISMATCH,
  ERROR_CODES.CONFIRM_REQUIRED,
  ERROR_CODES.DISABLED,
]);

export class BusError extends Error {
  /**
   * @param {string} code  蓝图 4.6 错误码
   * @param {string} message 人类可读说明
   * @param {object} [extra] 附加字段，如 { retry_after_ms, detail }
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'BusError';
    this.code = code;
    this.extra = extra;
    this.retryable = extra.retryable ?? !NON_RETRYABLE.has(code);
  }

  /** 序列化为工具返回体中的 error 对象。 */
  toJSON() {
    const out = { code: this.code, message: this.message, retryable: this.retryable };
    if (this.extra.retry_after_ms != null) out.retry_after_ms = this.extra.retry_after_ms;
    if (this.extra.detail != null) out.detail = this.extra.detail;
    return out;
  }
}

/** 便捷构造器。 */
export const err = {
  unauthorized: (m = '凭据缺失或无效', e) => new BusError(ERROR_CODES.UNAUTHORIZED, m, e),
  forbidden: (m = '越权调用', e) => new BusError(ERROR_CODES.FORBIDDEN, m, e),
  forbiddenTarget: (m = '目标不可达或不在白名单', e) => new BusError(ERROR_CODES.FORBIDDEN_TARGET, m, e),
  notFound: (m = '资源不存在', e) => new BusError(ERROR_CODES.NOT_FOUND, m, e),
  invalidState: (m = '状态机不允许该操作', e) => new BusError(ERROR_CODES.INVALID_STATE, m, e),
  invalidInput: (m = '参数非法', e) => new BusError(ERROR_CODES.INVALID_INPUT, m, e),
  invalidType: (m = '消息类型非法', e) => new BusError(ERROR_CODES.INVALID_TYPE, m, e),
  invalidLimit: (m = 'limit 非法', e) => new BusError(ERROR_CODES.INVALID_LIMIT, m, e),
  invalidFilter: (m = '过滤条件非法', e) => new BusError(ERROR_CODES.INVALID_FILTER, m, e),
  cursorExpired: (m = '游标超出保留窗口，请全量重读', e) => new BusError(ERROR_CODES.CURSOR_EXPIRED, m, e),
  alreadyClaimed: (m = '任务已被他人认领', e) => new BusError(ERROR_CODES.ALREADY_CLAIMED, m, e),
  rateLimited: (m = '触发限流', e) => new BusError(ERROR_CODES.RATE_LIMITED, m, e),
  quotaExceeded: (m = '超出配额', e) => new BusError(ERROR_CODES.QUOTA_EXCEEDED, m, e),
  tooLarge: (m = '文件超限', e) => new BusError(ERROR_CODES.TOO_LARGE, m, e),
  checksumMismatch: (m = '校验和不一致', e) => new BusError(ERROR_CODES.CHECKSUM_MISMATCH, m, e),
  confirmRequired: (m = '需人工二次确认', e) => new BusError(ERROR_CODES.CONFIRM_REQUIRED, m, e),
  disabled: (m = '能力被治理策略关闭', e) => new BusError(ERROR_CODES.DISABLED, m, e),
  conflict: (m = '并发冲突，可安全重试', e) => new BusError(ERROR_CODES.CONFLICT, m, e),
  upstream: (m = '上游服务错误', e) => new BusError(ERROR_CODES.UPSTREAM_ERROR, m, e),
  timeout: (m = '操作超时', e) => new BusError(ERROR_CODES.TIMEOUT, m, e),
  internal: (m = '内部错误', e) => new BusError(ERROR_CODES.INTERNAL, m, e),
};
