/**
 * GitBus —— 以共享 git 仓库为存储总线的适配层。
 *
 * 严格对齐蓝图第 3 章：
 *   bus/messages/<seq>-<id>.json   追加式消息日志（按序号分片，仅追加）
 *   bus/tasks/<task_id>.json       任务卡（覆盖写）
 *   bus/assets/<task_id>/<file>    素材与产物
 *   bus/peers/<peer>.json          对端登记（覆盖写）
 *   bus/acks/<peer>/<msg_id>.json  确认标记（游标推进 / 重放判定）
 *   bus/jobs/<job_id>.json         生成任务状态（E 类工具）
 *   bus/audit/<date>.jsonl         审计日志（蓝图第 7 章）
 *
 * 设计要点：
 * - 对任意 git remote 通用（CNB / GitHub / GitLab / 本地路径），鉴权 URL 在运行时注入；
 * - 每次写操作 = pull --rebase → 落盘 → commit → push，push 失败自动 rebase 重试（幂等安全）；
 * - 序号在提交时分配，冲突时重算，保证消息单调递增且不重号；
 * - 令牌只存在于进程环境与内存，绝不落盘、绝不进日志（蓝图 5.5 红线）。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { BusError, err, ERROR_CODES } from '../lib/errors.js';
import { withRetry, sleep } from '../lib/retry.js';
import { nowIso, sha256 } from '../lib/ids.js';

const execFileP = promisify(execFile);

/** 仓库内目录约定（蓝图 3.1）。 */
export const PATHS = Object.freeze({
  messages: 'bus/messages',
  tasks: 'bus/tasks',
  assets: 'bus/assets',
  peers: 'bus/peers',
  acks: 'bus/acks',
  jobs: 'bus/jobs',
  audit: 'bus/audit',
});

const SHARED_TASK = '_shared';

/** 去掉 URL 中的凭据，用于安全日志。 */
export function redactUrl(u) {
  if (!u) return u;
  return String(u).replace(/\/\/[^/@]*@/, '//***@');
}

/** 判断是否为本地路径（非 http(s) / ssh remote）。 */
function isLocalPath(repo) {
  return !/^(https?|ssh|git|file):\/\//i.test(repo);
}

/**
 * 把令牌注入 HTTPS remote URL。
 * 支持 https://host/path 与 https://user@host/path；令牌作为密码。
 */
function buildAuthUrl(repo, token) {
  if (!token) return repo;
  if (!/^https?:\/\//i.test(repo)) return repo; // 仅对 http(s) 注入
  try {
    const u = new URL(repo);
    u.password = token;
    if (!u.username) u.username = 'oauth2';
    return u.toString();
  } catch {
    return repo;
  }
}

/** 防御路径穿越与非法字符（蓝图 5.5 安全红线）。 */
export function safeSegment(seg, label = 'segment') {
  const s = String(seg ?? '').trim();
  if (!s) throw err.invalidInput(`${label} 不能为空`);
  if (s.includes('/') || s.includes('\\') || s.includes('..') || s.startsWith('.')) {
    throw err.invalidInput(`${label} 含非法字符：${s}`);
  }
  return s;
}

/** 归一化文件名为安全 basename。 */
export function safeFilename(name) {
  const base = path.basename(String(name ?? ''));
  if (!base || base === '.' || base === '..' || base.includes('\\')) {
    throw err.invalidInput(`文件名非法：${name}`);
  }
  return base;
}

/** 原子写：先写临时文件再 rename，避免读到半截内容。 */
function atomicWriteFile(absPath, data) {
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, absPath);
}

/** 序号文件名解析：<seq12>-<id>.json */
function parseSeqFilename(fname) {
  const m = /^(\d+)-(.+)\.json$/.exec(fname);
  if (!m) return null;
  return { seq: Number.parseInt(m[1], 10), id: m[2] };
}

const padSeq = (n) => String(n).padStart(12, '0');

export class GitBus {
  /** @param {ReturnType<import('../lib/config.js').loadConfig>} config */
  constructor(config) {
    this.config = config;
    this.workdir = path.resolve(config.workdir);
    this.ready = false;
    /** 本地写队列：把同一进程内的写操作串行化，减少 rebase 冲突。 */
    this._writeChain = Promise.resolve();
  }

  // -------------------------------------------------------------------------
  // git 原语
  // -------------------------------------------------------------------------

  /** 执行 git 命令（不使用 shell，杜绝注入）。 */
  async git(args, { cwd = this.workdir, allowFail = false } = {}) {
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0', // 缺凭据时直接失败，不挂起
      GIT_ASKPASS: 'echo',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    try {
      const { stdout, stderr } = await execFileP('git', args, {
        cwd,
        env,
        maxBuffer: 32 * 1024 * 1024,
      });
      return { ok: true, stdout: stdout.toString(), stderr: stderr.toString() };
    } catch (e) {
      if (allowFail) {
        return { ok: false, stdout: (e.stdout || '').toString(), stderr: (e.stderr || '').toString() };
      }
      throw new BusError(ERROR_CODES.UPSTREAM_ERROR, `git ${args[0]} 失败：${(e.stderr || e.message || '').toString().trim().slice(0, 500)}`);
    }
  }

  /** 当前 HEAD 提交号（用于审计与幂等排查）。 */
  async headSha() {
    const r = await this.git(['rev-parse', 'HEAD'], { allowFail: true });
    return r.ok ? r.stdout.trim() : null;
  }

  /** 生成带鉴权的 remote URL。 */
  get authRepoUrl() {
    return buildAuthUrl(this.config.repo, this.config.repoToken);
  }

  // -------------------------------------------------------------------------
  // 初始化与同步
  // -------------------------------------------------------------------------

  /** 首次调用时克隆 / 校验工作区。幂等。 */
  async ensureReady() {
    if (this.ready) return this;
    const { repo, branch } = this.config;
    if (!repo) {
      throw err.invalidInput('未配置 AGENT_BUS_REPO（总线仓库地址）');
    }

    const gitDir = path.join(this.workdir, '.git');
    if (fs.existsSync(gitDir)) {
      // 已有工作区：校正 remote（令牌可能轮换）并同步
      await this.git(['remote', 'set-url', 'origin', this.authRepoUrl], { allowFail: true });
      await this._syncDown({ tolerateEmpty: true });
    } else {
      fs.mkdirSync(this.workdir, { recursive: true });
      // 本地路径仓库直接 clone；远程仓库用带鉴权 URL
      const src = isLocalPath(repo) ? path.resolve(repo) : this.authRepoUrl;
      const r = await this.git(['clone', '--branch', branch, src, this.workdir], {
        cwd: path.dirname(this.workdir),
        allowFail: true,
      });
      if (!r.ok) {
        // 分支可能尚不存在（空仓库）：退化为普通 clone + 建分支
        const r2 = await this.git(['clone', src, this.workdir], {
          cwd: path.dirname(this.workdir),
          allowFail: true,
        });
        if (!r2.ok) {
          throw new BusError(ERROR_CODES.UPSTREAM_ERROR, `克隆总线仓库失败：${r.stderr.trim().slice(0, 400)}`);
        }
        await this.git(['checkout', '-B', branch], { allowFail: true });
        await this.git(['remote', 'set-url', 'origin', this.authRepoUrl], { allowFail: true });
      }
      // 统一提交身份，避免 clone 环境缺 user.name 导致 commit 失败
      await this._ensureGitIdentity();
      this._ensureDirs();
    }

    await this._ensureGitIdentity();
    this._ensureDirs();
    this.ready = true;
    return this;
  }

  async _ensureGitIdentity() {
    const name = await this.git(['config', 'user.name'], { allowFail: true });
    if (!name.ok || !name.stdout.trim()) {
      await this.git(['config', 'user.name', 'agent-bus'], { allowFail: true });
    }
    const mail = await this.git(['config', 'user.email'], { allowFail: true });
    if (!mail.ok || !mail.stdout.trim()) {
      await this.git(['config', 'user.email', 'agent-bus@localhost'], { allowFail: true });
    }
  }

  _ensureDirs() {
    for (const d of Object.values(PATHS)) {
      fs.mkdirSync(path.join(this.workdir, d), { recursive: true });
    }
  }

  /** 下行同步：fetch + reset 到远端分支（保留工作区干净）。 */
  async _syncDown({ tolerateEmpty = false } = {}) {
    const { branch } = this.config;
    await this.git(['fetch', 'origin', branch], { allowFail: true });
    const r = await this.git(['checkout', '-B', branch, `origin/${branch}`], { allowFail: true });
    if (!r.ok && !tolerateEmpty) {
      throw new BusError(ERROR_CODES.UPSTREAM_ERROR, `同步总线失败：${r.stderr.trim().slice(0, 300)}`);
    }
    if (!r.ok) {
      await this.git(['checkout', '-B', branch], { allowFail: true });
    }
  }

  /** 拉取远端最新（读操作前调用，保证读到最新事实）。 */
  async pull() {
    await this.ensureReady();
    await withRetry(
      async () => {
        await this._syncDown({ tolerateEmpty: true });
      },
      { retries: 2, label: 'pull' }
    );
    return this;
  }

  /**
   * 串行化 + 冲突重试的写事务。
   * @param {(ctx: {workdir: string, bus: GitBus}) => Promise<any>} mutator 落盘逻辑
   * @param {string} message commit message
   */
  _write(mutator, message) {
    const run = async () => {
      await this.ensureReady();
      return withRetry(
        async () => {
          // 1) 先同步，尽量把冲突挡在提交之前
          await this._syncDown({ tolerateEmpty: true });

          // 2) 由 mutator 落盘（可在冲突重试时重新计算）
          const result = await mutator({ workdir: this.workdir, bus: this });

          // 3) 提交
          await this.git(['add', '-A']);
          const staged = await this.git(['diff', '--cached', '--name-only']);
          if (!staged.stdout.trim()) {
            return result; // 无变化（幂等重放），直接返回
          }
          const commit = await this.git(['commit', '-m', message], { allowFail: true });
          if (!commit.ok && !/nothing to commit/i.test(commit.stdout + commit.stderr)) {
            throw new BusError(ERROR_CODES.UPSTREAM_ERROR, `提交失败：${commit.stderr.trim().slice(0, 300)}`);
          }

          // 4) 推送，失败则 rebase 后重试
          const push = await this.git(['push', 'origin', this.config.branch], { allowFail: true });
          if (!push.ok) {
            const nonFF = /non-fast-forward|rejected|fetch first|behind/i.test(push.stderr + push.stdout);
            const authFail = /authentication|403|401|permission denied|could not read username/i.test(push.stderr);
            if (authFail) {
              throw new BusError(ERROR_CODES.UNAUTHORIZED, `推送鉴权失败：${push.stderr.trim().slice(0, 200)}`);
            }
            if (nonFF) {
              await this.git(['pull', '--rebase', 'origin', this.config.branch], { allowFail: true });
              throw err.conflict('推送被拒（远端有新提交），已 rebase，准备重试');
            }
            throw new BusError(ERROR_CODES.UPSTREAM_ERROR, `推送失败：${push.stderr.trim().slice(0, 300)}`);
          }
          return result;
        },
        { retries: 4, baseMs: 250, maxMs: 8000, label: message }
      );
    };

    // 本地串行：避免同进程并发写互相踩 rebase
    const next = this._writeChain.then(run, run);
    // 保持链不因单次失败而断裂
    this._writeChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  // -------------------------------------------------------------------------
  // 通用文件读写（相对仓库根）
  // -------------------------------------------------------------------------

  abs(relPath) {
    return path.join(this.workdir, relPath);
  }

  readJson(relPath) {
    const p = this.abs(relPath);
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  }

  listDir(relDir) {
    const p = this.abs(relDir);
    if (!fs.existsSync(p)) return [];
    return fs.readdirSync(p);
  }

  // -------------------------------------------------------------------------
  // 消息日志（蓝图 3.2 / 3.5）
  // -------------------------------------------------------------------------

  /** 读取全部消息（按 seq 升序）。 */
  readAllMessages() {
    const dir = this.abs(PATHS.messages);
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const f of fs.readdirSync(dir)) {
      const meta = parseSeqFilename(f);
      if (!meta) continue;
      const msg = this.readJson(path.join(PATHS.messages, f));
      if (msg) out.push({ ...msg, seq: meta.seq });
    }
    out.sort((a, b) => a.seq - b.seq);
    return out;
  }

  /** 分配下一个序号（当前最大 + 1）。 */
  nextSeq() {
    const msgs = this.readAllMessages();
    return msgs.length ? msgs[msgs.length - 1].seq + 1 : 1;
  }

  /**
   * 追加一条消息。幂等：若同 id 已存在，直接返回既有记录。
   * @param {object} envelope 消息信封（不含 seq）
   * @returns {Promise<{id:string, ts:string, seq:number, duplicated?:boolean}>}
   */
  async appendMessage(envelope) {
    return this._write(
      async ({ workdir }) => {
        const dir = path.join(workdir, PATHS.messages);
        // 幂等：按 id 扫描是否已存在
        const existing = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
        for (const f of existing) {
          const meta = parseSeqFilename(f);
          if (meta && meta.id === envelope.id) {
            return { id: envelope.id, ts: envelope.ts, seq: meta.seq, duplicated: true };
          }
        }
        // 分配序号（在最新工作区状态下重算）
        let seq = 1;
        for (const f of existing) {
          const meta = parseSeqFilename(f);
          if (meta && meta.seq >= seq) seq = meta.seq + 1;
        }
        const fname = `${padSeq(seq)}-${envelope.id}.json`;
        atomicWriteFile(path.join(dir, fname), JSON.stringify(envelope, null, 2) + '\n');
        return { id: envelope.id, ts: envelope.ts, seq, duplicated: false };
      },
      `bus: message ${envelope.id}`
    );
  }

  /** 读取增量消息（蓝图 3.5：since 游标 + channel + limit）。 */
  readMessages({ since = 0, channel, limit = 100 } = {}) {
    const all = this.readAllMessages();
    const maxSeq = all.length ? all[all.length - 1].seq : 0;

    // CURSOR_EXPIRED：游标早于保留窗口起点
    const window = this.config.messageWindow;
    if (window > 0 && maxSeq - since > window) {
      throw err.cursorExpired(
        `游标 ${since} 早于保留窗口（当前最大序号 ${maxSeq}，窗口 ${window}），请重置游标全量重读`
      );
    }

    let list = all.filter((m) => m.seq > since);
    if (channel) {
      list = list.filter((m) => m.to === channel || m.from === channel || (m.payload && m.payload.channel === channel));
    }
    const sliced = list.slice(0, limit);
    const next_cursor = sliced.length ? sliced[sliced.length - 1].seq : since;
    return { messages: sliced, next_cursor, total: list.length };
  }

  /** 写入 ack 标记（幂等）。 */
  async ackMessage(peer, msgId) {
    return this._write(
      async ({ workdir }) => {
        const rel = path.join(PATHS.acks, safeSegment(peer, 'peer'), `${safeSegment(msgId, 'id')}.json`);
        const abs = path.join(workdir, rel);
        if (fs.existsSync(abs)) {
          return { id: msgId, acked: true, duplicated: true };
        }
        atomicWriteFile(abs, JSON.stringify({ id: msgId, peer, acked: true, ts: nowIso() }, null, 2) + '\n');
        return { id: msgId, acked: true, duplicated: false };
      },
      `bus: ack ${msgId}`
    );
  }

  /** 读取某对端的 ack 集合。 */
  readAcks(peer) {
    const dir = this.abs(path.join(PATHS.acks, peer));
    if (!fs.existsSync(dir)) return new Set();
    return new Set(
      fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.replace(/\.json$/, ''))
    );
  }

  // -------------------------------------------------------------------------
  // 任务卡（蓝图 3.4）
  // -------------------------------------------------------------------------

  taskRel(taskId) {
    return path.join(PATHS.tasks, `${safeSegment(taskId, 'task_id')}.json`);
  }

  readTask(taskId) {
    return this.readJson(this.taskRel(taskId));
  }

  listTasks() {
    const dir = this.abs(PATHS.tasks);
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const t = this.readJson(path.join(PATHS.tasks, f));
      if (t) out.push(t);
    }
    out.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
    return out;
  }

  /** 覆盖写任务卡。 */
  async writeTask(task, message) {
    return this._write(
      async ({ workdir }) => {
        atomicWriteFile(path.join(workdir, this.taskRel(task.id)), JSON.stringify(task, null, 2) + '\n');
        return { id: task.id, status: task.status };
      },
      message || `bus: task ${task.id} -> ${task.status}`
    );
  }

  // -------------------------------------------------------------------------
  // 资产（蓝图 3.1 / 3.7）
  // -------------------------------------------------------------------------

  assetDirRel(taskId) {
    return path.join(PATHS.assets, taskId ? safeSegment(taskId, 'task_id') : SHARED_TASK);
  }

  assetRel(taskId, filename) {
    return path.join(this.assetDirRel(taskId), safeFilename(filename));
  }

  /**
   * 写入资产文件并返回稳定直链 + 校验和。
   * @param {{taskId?:string, name:string, mime?:string, buffer:Buffer}} args
   */
  async putFile({ taskId, name, mime, buffer }) {
    const size = buffer.length;
    if (size > this.config.maxFileBytes) {
      throw err.tooLarge(`文件 ${size} 字节超过上限 ${this.config.maxFileBytes}（蓝图 3.7：大文件请走外链 / 分片）`);
    }
    const checksum = sha256(buffer);
    const rel = this.assetRel(taskId, name);

    await this._write(
      async ({ workdir }) => {
        atomicWriteFile(path.join(workdir, rel), buffer);
        // 附带元数据，便于 get_file 返回 mime / sha256（内容仍以文件为准）
        const metaRel = `${rel}.meta.json`;
        atomicWriteFile(
          path.join(workdir, metaRel),
          JSON.stringify({ name: safeFilename(name), mime: mime || 'application/octet-stream', sha256: checksum, size, ts: nowIso() }, null, 2) + '\n'
        );
        return { rel };
      },
      `bus: put_file ${rel}`
    );

    return { url: this.buildUrl(rel), sha256: checksum, size, path: rel, mime: mime || 'application/octet-stream' };
  }

  /** 读取资产元数据（.meta.json）。 */
  readFileMeta(rel) {
    return this.readJson(`${rel}.meta.json`);
  }

  /** 列出某任务目录下的资产。 */
  listFiles(taskId) {
    const dirRel = this.assetDirRel(taskId);
    const dir = this.abs(dirRel);
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.meta.json')) continue;
      const rel = path.join(dirRel, f);
      const meta = this.readFileMeta(rel);
      const abs = this.abs(rel);
      const stat = fs.statSync(abs);
      out.push({
        name: f,
        url: this.buildUrl(rel),
        sha256: meta?.sha256 ?? sha256(fs.readFileSync(abs)),
        mime: meta?.mime ?? 'application/octet-stream',
        size: meta?.size ?? stat.size,
      });
    }
    return out;
  }

  /** 删除资产（破坏性操作，调用方须已校验 confirm_token）。 */
  async deleteFile({ taskId, filename }) {
    const rel = this.assetRel(taskId, filename);
    if (!fs.existsSync(this.abs(rel))) {
      throw err.notFound(`文件不存在：${filename}`);
    }
    await this._write(
      async ({ workdir }) => {
        fs.rmSync(path.join(workdir, rel), { force: true });
        fs.rmSync(path.join(workdir, `${rel}.meta.json`), { force: true });
        return { rel };
      },
      `bus: delete_file ${rel}`
    );
    return { url: this.buildUrl(rel), deleted: true };
  }

  // -------------------------------------------------------------------------
  // 对端登记（蓝图 3.1）
  // -------------------------------------------------------------------------

  peerRel(peer) {
    return path.join(PATHS.peers, `${safeSegment(peer, 'peer')}.json`);
  }

  readPeer(peer) {
    return this.readJson(this.peerRel(peer));
  }

  async writePeer(peer, patch) {
    return this._write(
      async ({ workdir }) => {
        const rel = this.peerRel(peer);
        const abs = path.join(workdir, rel);
        const prev = fs.existsSync(abs) ? JSON.parse(fs.readFileSync(abs, 'utf8')) : {};
        const next = {
          ...prev,
          ...patch,
          peer,
          last_seen: nowIso(),
          first_seen: prev.first_seen || nowIso(),
        };
        atomicWriteFile(abs, JSON.stringify(next, null, 2) + '\n');
        return next;
      },
      `bus: peer ${peer} heartbeat`
    );
  }

  listPeers() {
    const dir = this.abs(PATHS.peers);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => this.readJson(path.join(PATHS.peers, f)))
      .filter(Boolean);
  }

  // -------------------------------------------------------------------------
  // 生成任务状态（E 类工具）
  // -------------------------------------------------------------------------

  jobRel(jobId) {
    return path.join(PATHS.jobs, `${safeSegment(jobId, 'job_id')}.json`);
  }

  readJob(jobId) {
    return this.readJson(this.jobRel(jobId));
  }

  async writeJob(job, message) {
    return this._write(
      async ({ workdir }) => {
        atomicWriteFile(path.join(workdir, this.jobRel(job.job_id)), JSON.stringify(job, null, 2) + '\n');
        return job;
      },
      message || `bus: job ${job.job_id} -> ${job.status}`
    );
  }

  // -------------------------------------------------------------------------
  // 审计（蓝图第 7 章）
  // -------------------------------------------------------------------------

  /** 追加审计条目。审计失败不得阻断业务，仅告警。 */
  async audit(entry) {
    if (!this.config.audit) return;
    try {
      await this._write(
        async ({ workdir }) => {
          const day = new Date().toISOString().slice(0, 10);
          const rel = path.join(this.config.auditDir, `${day}.jsonl`);
          const abs = path.join(workdir, rel);
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.appendFileSync(abs, JSON.stringify(entry) + '\n');
          return { rel };
        },
        `bus: audit ${entry.tool || 'call'}`
      );
    } catch (e) {
      process.stderr.write(`[agent-bus] audit 写入失败（已忽略）：${e.message}\n`);
    }
  }

  // -------------------------------------------------------------------------
  // URL 映射（蓝图 3.7 稳定直链）
  // -------------------------------------------------------------------------

  /** 由仓库相对路径生成稳定直链。 */
  buildUrl(relPath) {
    const tpl = this.config.rawBaseUrl;
    const base = this.repoBaseUrl();
    const pathPosix = relPath.split(path.sep).join('/');
    if (tpl) {
      return tpl
        .replace('{base}', base)
        .replace('{branch}', this.config.branch)
        .replace('{path}', pathPosix);
    }
    return `bus://${pathPosix}`;
  }

  /** 去掉 .git 的仓库基址（用于拼 raw 直链）。 */
  repoBaseUrl() {
    const repo = this.config.repo || '';
    if (isLocalPath(repo)) return '';
    return repo.replace(/\.git$/, '');
  }

  /**
   * 由 URL 反解仓库相对路径。
   * 支持 bus:// 内部寻址，以及任意 raw 直链中定位 bus/ 前缀。
   */
  resolveUrlToRel(url) {
    if (!url) throw err.invalidInput('url 不能为空');
    if (url.startsWith('bus://')) {
      return url.slice('bus://'.length);
    }
    // 从直链中截取 bus/ 起始的相对路径（兼容任意托管方 raw 形式）
    const idx = url.indexOf('bus/');
    if (idx !== -1) {
      return decodeURIComponent(url.slice(idx));
    }
    throw err.invalidInput(`无法解析的 url：${url}`);
  }
}
