/**
 * 配置加载：一切走环境变量，代码中不存在任何硬编码令牌或厂商地址。
 *
 * 加载顺序：进程环境变量优先；若存在 .env 文件则做一次「不覆盖已有变量」的补充读取
 * （轻量实现，不引入 dotenv 依赖）。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 解析 .env 文本为键值对（仅支持 KEY=VALUE、# 注释、可选引号）。 */
function parseDotenv(text) {
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/** 从指定目录向上查找 .env 并注入（不覆盖已存在的进程变量）。 */
function loadDotenv(cwd) {
  const file = path.join(cwd, '.env');
  if (!fs.existsSync(file)) return;
  let parsed;
  try {
    parsed = parseDotenv(fs.readFileSync(file, 'utf8'));
  } catch {
    return;
  }
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

function bool(v, dflt = false) {
  if (v === undefined || v === '') return dflt;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

function int(v, dflt) {
  if (v === undefined || v === '') return dflt;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : dflt;
}

/**
 * 解析 "peer:token,peer2:token2" 形式为 Map。
 * token 内允许出现 ':'，故只按第一个 ':' 切分。
 */
function parsePeerTokens(v) {
  const map = new Map();
  if (!v) return map;
  for (const item of v.split(',')) {
    const s = item.trim();
    if (!s) continue;
    const idx = s.indexOf(':');
    if (idx === -1) continue;
    const peer = s.slice(0, idx).trim();
    const token = s.slice(idx + 1).trim();
    if (peer) map.set(peer, token);
  }
  return map;
}

/**
 * 解析 "peer:tool1|tool2;peer2:*" 能力白名单。
 * 对端之间用 ';' 分隔，工具之间用 '|' 分隔（避免与 AGENT_BUS_PEERS 的 ',' 冲突）。
 */
function parseAllowList(v) {
  const map = new Map();
  if (!v) return map;
  for (const item of v.split(';')) {
    const s = item.trim();
    if (!s) continue;
    const idx = s.indexOf(':');
    if (idx === -1) continue;
    const peer = s.slice(0, idx).trim();
    const tools = s
      .slice(idx + 1)
      .split('|')
      .map((t) => t.trim())
      .filter(Boolean);
    if (peer) map.set(peer, tools);
  }
  return map;
}

export function loadConfig(env = process.env, { cwd = process.cwd(), useDotenv = true } = {}) {
  if (useDotenv) loadDotenv(cwd);

  const repo = env.AGENT_BUS_REPO || '';
  const peer = env.AGENT_BUS_PEER || '';
  const peers = parsePeerTokens(env.AGENT_BUS_PEERS);

  return {
    // 总线
    repo,
    branch: env.AGENT_BUS_BRANCH || 'main',
    repoToken: env.AGENT_BUS_REPO_TOKEN || '',
    workdir: env.AGENT_BUS_WORKDIR || path.join(cwd, '.workdir'),

    // 身份 / 鉴权分层
    peer,
    peerToken: env.AGENT_BUS_PEER_TOKEN || '', // 本实例向 MCP 服务端出示的对端凭据
    peers, // Map<peer, token> —— 对端接入 MCP 的独立凭据（注册表）
    allowList: parseAllowList(env.AGENT_BUS_ALLOWED_TOOLS), // 空 => 全开放

    // 文件与直链
    rawBaseUrl: env.AGENT_BUS_RAW_BASE_URL || '',
    maxFileBytes: int(env.AGENT_BUS_MAX_FILE_BYTES, 50 * 1024 * 1024),
    maxLimit: int(env.AGENT_BUS_MAX_LIMIT, 500),
    messageWindow: int(env.AGENT_BUS_MESSAGE_WINDOW, 10000),
    confirmToken: env.AGENT_BUS_CONFIRM_TOKEN || '',

    // 治理
    ratePerMin: int(env.AGENT_BUS_RATE_PER_MIN, 120),
    genQuotaPerMin: int(env.AGENT_BUS_GEN_QUOTA_PER_MIN, 10),
    killSwitch: bool(env.AGENT_BUS_KILL_SWITCH, false),
    revokedPeers: new Set(
      (env.AGENT_BUS_REVOKED_PEERS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    ),

    // 生成 provider（可插拔）
    gen: {
      provider: env.AGENT_BUS_GEN_PROVIDER || 'openai-compatible',
      baseUrl: env.AGENT_BUS_GEN_BASE_URL || '',
      apiKey: env.AGENT_BUS_GEN_API_KEY || '',
      imageModel: env.AGENT_BUS_GEN_IMAGE_MODEL || '',
      videoModel: env.AGENT_BUS_GEN_VIDEO_MODEL || '',
      timeoutMs: int(env.AGENT_BUS_GEN_TIMEOUT_MS, 120000),
      // 端点路径可覆盖：不同厂商路径不同，故不硬编码在代码里
      imagePath: env.AGENT_BUS_GEN_IMAGE_PATH || '/images/generations',
      videoPath: env.AGENT_BUS_GEN_VIDEO_PATH || '/videos/generations',
      authHeader: env.AGENT_BUS_GEN_AUTH_HEADER || 'Authorization',
      authScheme: env.AGENT_BUS_GEN_AUTH_SCHEME || 'Bearer',
      // 大额生成是否强制人工确认（蓝图 4.5 CONFIRM_REQUIRED / 5.5）
      requireConfirm: bool(env.AGENT_BUS_GEN_REQUIRE_CONFIRM, false),
      // 生成完成后是否自动回传产物到总线（bus/assets/<task_ref>/）
      autoArchive: bool(env.AGENT_BUS_GEN_AUTO_ARCHIVE, true),
    },

    // 审计
    auditDir: env.AGENT_BUS_AUDIT_DIR || 'bus/audit',
    audit: bool(env.AGENT_BUS_AUDIT, true),

    // 协议
    protocolVersion: '1.0',
  };
}
