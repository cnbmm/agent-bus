/**
 * 生成能力 provider —— 可插拔，绝不硬编码任何厂商。
 *
 * 蓝图 4.5：generate_image / generate_video / get_generation_status 三个工具，
 * 后端由环境变量配置（base URL + api key + model）。
 *
 * 本文件只定义 Provider 接口 + 一个通用的 openai-compatible 实现。
 * 接入其它厂商时新增一个 Provider 类并在 createProvider 中注册即可，
 * 不需要改动任何工具代码。
 */
import { err, BusError, ERROR_CODES } from '../lib/errors.js';
import { fetchWithTimeout, withRetry } from '../lib/retry.js';
import { newId, nowIso } from '../lib/ids.js';

/** 生成任务状态取值（与总线任务卡终态语义保持一致）。 */
export const JOB_STATES = Object.freeze({
  queued: 'queued',
  in_progress: 'in_progress',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
});

/** Provider 基类：子类实现 submit / poll。 */
export class GenerationProvider {
  constructor(cfg) {
    this.cfg = cfg;
  }
  /** 是否已正确配置（未配置则工具返回 DISABLED）。 */
  get configured() {
    return false;
  }
  get name() {
    return 'base';
  }
  /** 支持的生成种类 */
  get kinds() {
    return [];
  }
  /** @returns {Promise<{external_id:string, status:string, result?:object}>} */
  async submit(_kind, _args) {
    throw err.disabled('provider 未实现 submit');
  }
  /** @returns {Promise<{status:string, result?:object, error?:object}>} */
  async poll(_kind, _externalId) {
    throw err.disabled('provider 未实现 poll');
  }
}

/**
 * 通用 openai-compatible provider。
 *
 * 约定（Agnes 风格 / OpenAI 风格兼容）：
 *   提交  POST {base}{imagePath|videoPath}
 *         body: { model, prompt, ...params }
 *         resp: { id? | data:[{url|b64_json}] , status?, url? }
 *   查询  GET  {base}{videoPath}/{external_id}
 *         resp: { status, url? | output? | data:[...] }
 *
 * 厂商差异全部通过环境变量吸收：base URL / 路径 / 鉴权头 / 模型名。
 */
export class OpenAICompatibleProvider extends GenerationProvider {
  get name() {
    return 'openai-compatible';
  }
  get configured() {
    return Boolean(this.cfg.baseUrl && this.cfg.apiKey);
  }
  get kinds() {
    return ['image', 'video'];
  }

  _headers() {
    const h = { 'Content-Type': 'application/json' };
    const scheme = this.cfg.authScheme || 'Bearer';
    const key = this.cfg.apiKey || '';
    h[this.cfg.authHeader || 'Authorization'] = scheme ? `${scheme} ${key}` : key;
    return h;
  }

  _url(pathSuffix) {
    return `${String(this.cfg.baseUrl).replace(/\/+$/, '')}${pathSuffix}`;
  }

  _modelFor(kind) {
    const m = kind === 'image' ? this.cfg.imageModel : this.cfg.videoModel;
    if (!m) {
      throw err.disabled(`未配置 ${kind} 模型名（AGENT_BUS_GEN_${kind.toUpperCase()}_MODEL）`);
    }
    return m;
  }

  async _request(url, init) {
    return withRetry(
      async () => {
        const res = await fetchWithTimeout(url, init, this.cfg.timeoutMs);
        if (res.status === 429) {
          const ra = Number.parseInt(res.headers.get('retry-after') || '5', 10);
          throw err.rateLimited('上游限流（429）', { retry_after_ms: (Number.isFinite(ra) ? ra : 5) * 1000 });
        }
        if (res.status === 401 || res.status === 403) {
          throw err.unauthorized(`上游鉴权失败（${res.status}）`);
        }
        if (res.status >= 500) {
          throw err.upstream(`上游服务错误（${res.status}）`);
        }
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw err.invalidInput(`上游拒绝请求（${res.status}）：${text.slice(0, 300)}`);
        }
        return res.json();
      },
      { retries: 3, baseMs: 500, label: 'generate' }
    );
  }

  async submit(kind, { prompt, params = {} }) {
    const pathSuffix = kind === 'image' ? this.cfg.imagePath : this.cfg.videoPath;
    const body = { model: this._modelFor(kind), prompt, ...params };
    const data = await this._request(this._url(pathSuffix), {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify(body),
    });

    // 同步返回结果（部分厂商图片接口是同步的）
    const inline = extractResult(kind, data);
    if (inline) {
      return { external_id: data.id || newId('ext'), status: JOB_STATES.done, result: inline };
    }
    const external_id = data.id || data.job_id || data.task_id;
    if (!external_id) {
      throw err.upstream('上游未返回任务 id，无法跟踪状态');
    }
    return { external_id, status: mapStatus(data.status) };
  }

  async poll(kind, externalId) {
    const pathSuffix = kind === 'image' ? this.cfg.imagePath : this.cfg.videoPath;
    const data = await this._request(this._url(`${pathSuffix}/${encodeURIComponent(externalId)}`), {
      method: 'GET',
      headers: this._headers(),
    });
    const status = mapStatus(data.status);
    if (status === JOB_STATES.done) {
      return { status, result: extractResult(kind, data) || { raw: data } };
    }
    if (status === JOB_STATES.failed) {
      return { status, error: { code: ERROR_CODES.UPSTREAM_ERROR, message: data.error?.message || '上游生成失败' } };
    }
    return { status };
  }
}

/** 从未知形状的响应里尽力提取产物（url / b64）。 */
function extractResult(kind, data) {
  if (!data || typeof data !== 'object') return null;
  const first = Array.isArray(data.data) ? data.data[0] : null;
  const url = data.url || data.output_url || (first && (first.url || first.image_url)) || null;
  const b64 = (first && first.b64_json) || data.b64_json || null;
  if (url) return { kind, url, mime: kind === 'image' ? 'image/png' : 'video/mp4' };
  if (b64) return { kind, b64_json: b64, mime: kind === 'image' ? 'image/png' : 'video/mp4' };
  return null;
}

/** 上游状态字符串 → 本系统 job 状态。 */
function mapStatus(s) {
  const v = String(s || '').toLowerCase();
  if (['succeeded', 'success', 'completed', 'complete', 'done', 'finished'].includes(v)) return JOB_STATES.done;
  if (['failed', 'error', 'canceled', 'cancelled'].includes(v)) return JOB_STATES.failed;
  if (['running', 'processing', 'in_progress', 'generating'].includes(v)) return JOB_STATES.in_progress;
  return JOB_STATES.queued;
}

/** 未知 provider 占位：始终以 DISABLED 报错，提示可选的 provider 名。 */
export class UnknownProvider extends GenerationProvider {
  constructor(cfg, key) {
    super(cfg);
    this.key = key;
  }
  get name() {
    return `unknown:${this.key}`;
  }
  get configured() {
    return false;
  }
  get kinds() {
    return [];
  }
}

/**
 * 工厂：按 AGENT_BUS_GEN_PROVIDER 选择实现。
 * 新增厂商时在此注册即可，工具层无需改动。
 */
const REGISTRY = new Map([
  ['openai-compatible', OpenAICompatibleProvider],
  ['agnes', OpenAICompatibleProvider], // Agnes 风格接口，同一兼容实现
  ['generic-http', OpenAICompatibleProvider],
]);

export function createProvider(cfg) {
  const key = String(cfg.provider || 'openai-compatible').toLowerCase();
  const Impl = REGISTRY.get(key);
  if (!Impl) {
    // 未知 provider：返回一个未配置的占位，工具会以 DISABLED 报错，便于排查
    return new UnknownProvider(cfg, key);
  }
  return new Impl(cfg);
}

export { nowIso };
