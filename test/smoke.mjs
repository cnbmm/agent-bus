/**
 * Agent Bus 本地冒烟测试（不依赖任何外部服务、不发布任何东西）。
 *
 * 覆盖：
 *   1. 服务能启动、工具能注册（19 个工具全部列出）
 *   2. 总线适配层能读写（真实 git 仓库，消息/任务/资产/对端/审计均落盘）
 *   3. 蓝图第 6 章端到端时序：制作方上传 → 建任务 → 外部 Agent 认领 → 提交 → 制作方取回
 *   4. 鉴权分层、幂等、游标、状态机、错误码、破坏性操作二次确认
 *
 * 运行：npm run smoke
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/index.js';
import { loadConfig } from '../src/lib/config.js';
import { sha256 } from '../src/lib/ids.js';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// 测试框架（极简）
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  \u2713 ${name}`);
  } else {
    failed++;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  \u2717 ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

const git = (args, cwd) =>
  execFileSync('git', args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
    .toString()
    .trim();

// ---------------------------------------------------------------------------
// 准备：一个真实（空）git 仓库作为总线 origin
// ---------------------------------------------------------------------------
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-smoke-'));
const ORIGIN = path.join(ROOT, 'origin.git');
const WORK_A = path.join(ROOT, 'work-a');
const WORK_B = path.join(ROOT, 'work-b');
const REPO_TOKEN = 'smoke-repo-token-xyz';
const PEER_A_TOKEN = 'token-a-111';
const PEER_B_TOKEN = 'token-b-222';
const CONFIRM = 'smoke-confirm-token';

fs.mkdirSync(ORIGIN, { recursive: true });
git(['init', '--bare', '-b', 'main', ORIGIN], ROOT);

console.log(`Agent Bus 冒烟测试`);
console.log(`  临时根目录：${ROOT}`);
console.log(`  总线 origin：${ORIGIN}`);

/** 为某个 peer 组装配置。 */
function cfgFor(peer, workdir, peerToken, extra = {}) {
  const env = {
    AGENT_BUS_REPO: ORIGIN,
    AGENT_BUS_BRANCH: 'main',
    AGENT_BUS_REPO_TOKEN: REPO_TOKEN,
    AGENT_BUS_WORKDIR: workdir,
    AGENT_BUS_PEER: peer,
    AGENT_BUS_PEERS: `peer-a:${PEER_A_TOKEN},peer-b:${PEER_B_TOKEN}`,
    AGENT_BUS_PEER_TOKEN: peerToken,
    AGENT_BUS_CONFIRM_TOKEN: CONFIRM,
    AGENT_BUS_RAW_BASE_URL: 'https://example.invalid/raw/{branch}/{path}',
    AGENT_BUS_GEN_BASE_URL: '',
    AGENT_BUS_GEN_API_KEY: '',
    ...extra,
  };
  return loadConfig(env, { useDotenv: false, cwd: workdir });
}

/** 以 InMemoryTransport 连接一个 MCP 客户端，返回 { client, ctx, close }。 */
async function connectPeer(config) {
  const { server, ctx } = createServer(config);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'smoke-client', version: '1.0.0' }, { capabilities: {} });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return { client, ctx, server };
}

/** 调用工具并解析 JSON 结果。 */
async function call(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content?.[0]?.text ?? '{}';
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { _raw: text };
  }
  return { parsed, isError: Boolean(res.isError) };
}

const expectOk = async (client, name, args) => {
  const { parsed, isError } = await call(client, name, args);
  if (isError) throw new Error(`${name} 意外失败：${JSON.stringify(parsed)}`);
  return parsed;
};

const expectErr = async (client, name, args, code) => {
  const { parsed, isError } = await call(client, name, args);
  const got = parsed?.error?.code;
  return { ok: isError && got === code, parsed, isError, got };
};

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  // =========================================================================
  section('1) 服务启动与工具注册');
  // =========================================================================
  const a = await connectPeer(cfgFor('peer-a', WORK_A, PEER_A_TOKEN));
  const listed = await a.client.listTools();
  const names = listed.tools.map((t) => t.name).sort();
  const expected = [
    'whoami', 'get_manifest',
    'post_message', 'read_messages', 'ack_message',
    'put_file', 'get_file', 'list_files', 'delete_file',
    'create_task', 'list_tasks', 'get_task', 'claim_task', 'update_task', 'submit_result', 'cancel_task',
    'generate_image', 'generate_video', 'get_generation_status',
  ].sort();

  check('MCP 服务启动并完成握手', true);
  check(`工具全部注册（${names.length} 个）`, names.length === expected.length, `实际 ${names.length}`);
  const missing = expected.filter((n) => !names.includes(n));
  check('五类工具无缺失', missing.length === 0, missing.join(','));

  // =========================================================================
  section('2) 总线适配层：初始化与对端登记');
  // =========================================================================
  await a.ctx.bus.ensureReady();
  check('总线工作区已克隆', fs.existsSync(path.join(WORK_A, '.git')));
  check('总线目录约定已建立（bus/messages）', fs.existsSync(path.join(WORK_A, 'bus/messages')));

  const who = await expectOk(a.client, 'whoami');
  check('whoami 返回本端身份', who.peer === 'peer-a', JSON.stringify(who.peer));
  check('whoami 返回能力清单', Array.isArray(who.capabilities) && who.capabilities.includes('post_message'));
  check('whoami 鉴权模式为 token', who.auth_mode === 'token');
  check('对端已登记 bus/peers/peer-a.json', fs.existsSync(path.join(WORK_A, 'bus/peers/peer-a.json')));

  const man = await expectOk(a.client, 'get_manifest');
  check('get_manifest 返回协议版本', man.protocol_version === '1.0');
  check('get_manifest 含消息类型枚举', man.message_types.includes('handoff.result'));
  check('get_manifest 含任务状态枚举', man.task_states.includes('in_progress'));

  // =========================================================================
  section('3) 鉴权分层与治理');
  // =========================================================================
  const badCfg = cfgFor('peer-a', path.join(ROOT, 'work-bad'), 'wrong-token');
  const bad = await connectPeer(badCfg);
  const unauth = await expectErr(bad.client, 'whoami', {}, 'UNAUTHORIZED');
  check('凭据错误返回 UNAUTHORIZED', unauth.ok, JSON.stringify(unauth.parsed));

  const unregCfg = cfgFor('peer-x', path.join(ROOT, 'work-x'), 'whatever');
  const unreg = await connectPeer(unregCfg);
  const unregRes = await expectErr(unreg.client, 'whoami', {}, 'UNAUTHORIZED');
  check('未注册对端返回 UNAUTHORIZED', unregRes.ok, JSON.stringify(unregRes.parsed));

  // 能力白名单收窄
  const limitedCfg = cfgFor('peer-b', WORK_B, PEER_B_TOKEN, {
    AGENT_BUS_ALLOWED_TOOLS: `peer-a:*;peer-b:whoami|read_messages|ack_message|post_message|list_tasks|get_task|claim_task|update_task|put_file|submit_result`,
  });
  const b = await connectPeer(limitedCfg);
  const denied = await expectErr(b.client, 'delete_file', { url: 'bus://bus/assets/x/y', confirm_token: CONFIRM }, 'FORBIDDEN');
  check('白名单外工具返回 FORBIDDEN', denied.ok, JSON.stringify(denied.parsed));

  // 破坏性操作二次确认
  const noConfirm = await expectErr(a.client, 'delete_file', { url: 'bus://bus/assets/none/none', confirm_token: 'bad' }, 'CONFIRM_REQUIRED');
  check('delete_file 缺正确确认令牌返回 CONFIRM_REQUIRED', noConfirm.ok, JSON.stringify(noConfirm.parsed));

  // =========================================================================
  section('4) 蓝图第 6 章端到端时序：宣传片收尾合成');
  // =========================================================================
  // --- 步骤 1-2：制作方（peer-a）上传素材 ---
  const rawAsset = Buffer.from('FAKE_RAW_VIDEO_BYTES_FOR_SMOKE');
  const put1 = await expectOk(a.client, 'put_file', {
    name: 'raw_take.mp4',
    mime: 'video/mp4',
    content: rawAsset.toString('base64'),
    sha256: sha256(rawAsset),
  });
  check('put_file 返回直链', typeof put1.url === 'string' && put1.url.includes('raw_take.mp4'), put1.url);
  check('put_file 返回 sha256', put1.sha256 === sha256(rawAsset));
  check('put_file 返回 size', put1.size === rawAsset.length);
  check('素材落盘 bus/assets/_shared/', fs.existsSync(path.join(WORK_A, 'bus/assets/_shared/raw_take.mp4')));

  // 校验和不一致必须被拒
  const badSum = await expectErr(a.client, 'put_file', {
    name: 'bad.bin', mime: 'application/octet-stream',
    content: rawAsset.toString('base64'),
    sha256: 'a'.repeat(64),
  }, 'CHECKSUM_MISMATCH');
  check('声明校验和不符返回 CHECKSUM_MISMATCH', badSum.ok, JSON.stringify(badSum.parsed));

  // --- 步骤 3：制作方建任务 ---
  const task = await expectOk(a.client, 'create_task', {
    title: '宣传片收尾合成（30s 1080p）',
    inputs: [{ name: 'raw_take.mp4', url: put1.url, sha256: put1.sha256, mime: 'video/mp4' }],
    expected_outputs: ['30 秒 1080p 成片，H.264，含片头片尾'],
    params: { resolution: '1080p', duration: 30, codec: 'h264' },
    acceptance_criteria: ['时长 30s ±0.5s', '分辨率 1920x1080', '音画同步'],
  });
  check('create_task 返回 id 与 open 状态', Boolean(task.id) && task.status === 'open', JSON.stringify(task));
  check('任务卡落盘 bus/tasks/<id>.json', fs.existsSync(path.join(WORK_A, `bus/tasks/${task.id}.json`)));

  // --- 步骤 4：外部 Agent 轮询消息与任务 ---
  await b.ctx.bus.pull();
  const tasksForB = await expectOk(b.client, 'list_tasks', { status: 'open' });
  check('peer-b 能列出 open 任务', tasksForB.tasks.some((t) => t.id === task.id));

  const readEmpty = await expectOk(b.client, 'read_messages', { since: 0 });
  check('peer-b 初始游标可读消息流', typeof readEmpty.next_cursor === 'number');

  // --- 制作方发 handoff.request ---
  const posted = await expectOk(a.client, 'post_message', {
    to: 'peer-b',
    type: 'handoff.request',
    task_ref: task.id,
    payload: { message: '请承接该合成任务', priority: 'high' },
    attachments: [{ name: 'raw_take.mp4', url: put1.url, sha256: put1.sha256, mime: 'video/mp4' }],
  });
  check('post_message 返回 id/ts/seq', Boolean(posted.id) && Boolean(posted.ts) && posted.seq >= 1, JSON.stringify(posted));

  // 幂等：同 id 重复投递
  const postedDup = await expectOk(a.client, 'post_message', {
    id: posted.id, to: 'peer-b', type: 'note', payload: { again: true },
  });
  check('重复投递同 id 被幂等忽略', postedDup.duplicated === true && postedDup.seq === posted.seq);
  const msgFiles = fs.readdirSync(path.join(WORK_A, 'bus/messages')).filter((f) => f.endsWith('.json'));
  check('消息日志仅追加一条（无重复分片）', msgFiles.length === 1, msgFiles.join(','));

  // 非法消息类型
  const badType = await expectErr(a.client, 'post_message', { to: 'peer-b', type: 'nope', payload: {} }, 'INVALID_TYPE');
  check('非法消息类型返回 INVALID_TYPE', badType.ok, JSON.stringify(badType.parsed));

  // 附件缺 sha256
  const badAtt = await expectErr(a.client, 'post_message', {
    to: 'peer-b', type: 'note', payload: {}, attachments: [{ name: 'x', url: 'u', mime: 'text/plain' }],
  }, 'INVALID_INPUT');
  check('附件缺 sha256 返回 INVALID_INPUT', badAtt.ok, JSON.stringify(badAtt.parsed));

  // --- 步骤 4b：peer-b 增量读取 + ack ---
  const readB = await expectOk(b.client, 'read_messages', { since: 0, limit: 10 });
  check('peer-b 增量读到 handoff.request', readB.messages.some((m) => m.id === posted.id));
  const gotMsg = readB.messages.find((m) => m.id === posted.id);
  check('消息信封字段完整', ['id', 'ts', 'from', 'to', 'type', 'payload'].every((k) => k in gotMsg));
  check('信封 from 为 peer-a', gotMsg.from === 'peer-a');
  check('信封含 attachments.sha256', gotMsg.attachments?.[0]?.sha256 === put1.sha256);

  const acked = await expectOk(b.client, 'ack_message', { id: posted.id });
  check('ack_message 成功', acked.acked === true);
  const ackedAgain = await expectOk(b.client, 'ack_message', { id: posted.id });
  check('ack_message 幂等', ackedAgain.duplicated === true);
  const ackMissing = await expectErr(b.client, 'ack_message', { id: 'msg_does_not_exist' }, 'NOT_FOUND');
  check('ack 不存在消息返回 NOT_FOUND', ackMissing.ok, JSON.stringify(ackMissing.parsed));

  // 游标推进
  const readB2 = await expectOk(b.client, 'read_messages', { since: readB.next_cursor });
  check('游标推进后不再重复返回旧消息', readB2.messages.every((m) => m.id !== posted.id));

  // --- 步骤 5：peer-b 认领任务 ---
  const claim = await expectOk(b.client, 'claim_task', { id: task.id });
  check('claim_task 成功，状态 claimed', claim.status === 'claimed' && claim.assignee === 'peer-b');
  const claimAgain = await expectOk(b.client, 'claim_task', { id: task.id });
  check('本人重复认领幂等', claimAgain.duplicated === true);

  // 他人抢认领
  const steal = await expectErr(a.client, 'claim_task', { id: task.id }, 'ALREADY_CLAIMED');
  check('他人认领已占用任务返回 ALREADY_CLAIMED', steal.ok, JSON.stringify(steal.parsed));

  // --- 步骤 5b：状态机推进 in_progress ---
  const inProg = await expectOk(b.client, 'update_task', { id: task.id, patch: { status: 'in_progress' } });
  check('update_task 推进到 in_progress', inProg.status === 'in_progress');

  // 非法状态迁移（in_progress -> claimed）
  const badTrans = await expectErr(b.client, 'update_task', { id: task.id, patch: { status: 'claimed' } }, 'INVALID_STATE');
  check('非法状态迁移返回 INVALID_STATE', badTrans.ok, JSON.stringify(badTrans.parsed));

  // --- 步骤 6：peer-b 上传成片 ---
  const finalBytes = Buffer.from('FAKE_FINAL_30S_1080P_VIDEO_BYTES');
  const put2 = await expectOk(b.client, 'put_file', {
    task_id: task.id,
    name: 'final_30s_1080p.mp4',
    mime: 'video/mp4',
    content: finalBytes.toString('base64'),
  });
  check('peer-b 上传成片成功', put2.sha256 === sha256(finalBytes));
  check('成片归档到任务目录', fs.existsSync(path.join(WORK_B, `bus/assets/${task.id}/final_30s_1080p.mp4`)));

  // 分片上传（大文件路径 + 部分失败单件重传）
  const part1 = Buffer.from('CHUNK_ONE_');
  const part2 = Buffer.from('CHUNK_TWO');
  const upId = 'up_smoke_1';
  const c1 = await expectOk(b.client, 'put_file', {
    task_id: task.id, name: 'chunked.mp4', mime: 'video/mp4',
    chunk: { upload_id: upId, index: 0, total: 2, data: part1.toString('base64') },
  });
  check('分片 1 已接收（未完成）', c1.status === 'chunk_received' && c1.received === 1);
  // 故意重传分片 0（模拟失败重传），不应破坏组装
  await expectOk(b.client, 'put_file', {
    task_id: task.id, name: 'chunked.mp4', mime: 'video/mp4',
    chunk: { upload_id: upId, index: 0, total: 2, data: part1.toString('base64') },
  });
  const c2 = await expectOk(b.client, 'put_file', {
    task_id: task.id, name: 'chunked.mp4', mime: 'video/mp4',
    chunk: { upload_id: upId, index: 1, total: 2, data: part2.toString('base64') },
  });
  check('分片重传后组装成功', c2.status === 'uploaded' && c2.sha256 === sha256(Buffer.concat([part1, part2])));

  // --- 步骤 7：peer-b 提交产物 ---
  const submit = await expectOk(b.client, 'submit_result', {
    id: task.id,
    artifacts: [{ name: 'final_30s_1080p.mp4', url: put2.url, sha256: put2.sha256, mime: 'video/mp4' }],
    note: '合成完成，已过初检',
  });
  check('submit_result 推进到 done', submit.status === 'done');

  const submitDup = await expectOk(b.client, 'submit_result', {
    id: task.id,
    artifacts: [{ name: 'final_30s_1080p.mp4', url: put2.url, sha256: put2.sha256, mime: 'video/mp4' }],
  });
  check('重复提交同产物幂等', submitDup.duplicated === true);

  const submitWrongSum = await expectErr(b.client, 'submit_result', {
    id: task.id,
    artifacts: [{ name: 'final_30s_1080p.mp4', url: put2.url, sha256: 'b'.repeat(64), mime: 'video/mp4' }],
  }, 'INVALID_STATE');
  check('终态任务再提交被拒（INVALID_STATE）', submitWrongSum.ok, JSON.stringify(submitWrongSum.parsed));

  // 终态不可取消
  const cancelDone = await expectErr(a.client, 'cancel_task', { id: task.id }, 'INVALID_STATE');
  check('终态任务不可取消', cancelDone.ok, JSON.stringify(cancelDone.parsed));

  // --- 步骤 8：制作方收到 handoff.result 通知 ---
  const resultMsg = await expectOk(b.client, 'post_message', {
    to: 'peer-a', type: 'handoff.result', task_ref: task.id,
    payload: { status: 'done', artifacts: 1 },
    attachments: [{ name: 'final_30s_1080p.mp4', url: put2.url, sha256: put2.sha256, mime: 'video/mp4' }],
  });
  check('peer-b 回发 handoff.result', Boolean(resultMsg.id));

  await a.ctx.bus.pull();
  const readA = await expectOk(a.client, 'read_messages', { since: 0, channel: 'peer-a' });
  check('制作方读到交接结果通知', readA.messages.some((m) => m.type === 'handoff.result' && m.task_ref === task.id));

  // --- 步骤 9：制作方取回成片 ---
  const got = await expectOk(a.client, 'get_file', { url: put2.url });
  check('get_file 返回 url/sha256/mime', got.sha256 === put2.sha256 && got.mime === 'video/mp4');
  check('get_file 返回不过期的稳定链接', got.expires_at === null);

  const listed2 = await expectOk(a.client, 'list_files', { task_id: task.id });
  check('list_files 列出任务下全部文件', listed2.files.length >= 2, `count=${listed2.files.length}`);

  const getMissing = await expectErr(a.client, 'get_file', { name: 'nope.mp4', task_id: task.id }, 'NOT_FOUND');
  check('get_file 不存在返回 NOT_FOUND', getMissing.ok, JSON.stringify(getMissing.parsed));

  // 越界访问防护
  const traversal = await expectErr(a.client, 'get_file', { url: 'bus://bus/peers/peer-a.json' }, 'FORBIDDEN');
  check('get_file 越界访问被拒（FORBIDDEN）', traversal.ok, JSON.stringify(traversal.parsed));

  // --- 步骤 10：质检（比对 sha256） ---
  const finalOnDisk = fs.readFileSync(path.join(WORK_A, `bus/assets/${task.id}/final_30s_1080p.mp4`));
  check('质检：取回产物 sha256 与声明一致', sha256(finalOnDisk) === put2.sha256);

  const finalTask = await expectOk(a.client, 'get_task', { id: task.id });
  check('任务卡含完整蓝图字段', ['id', 'title', 'status', 'created_by', 'assignee', 'inputs', 'expected_outputs', 'params', 'acceptance_criteria', 'artifacts'].every((k) => k in finalTask.task));
  check('任务历史可追溯（open→claimed→in_progress→done）', (finalTask.task.history || []).length >= 4, JSON.stringify(finalTask.task.history?.map((h) => h.to)));

  // =========================================================================
  section('5) 取消流程与生成能力');
  // =========================================================================
  const t2 = await expectOk(a.client, 'create_task', {
    title: '待取消任务', inputs: [], expected_outputs: ['x'], acceptance_criteria: ['y'],
  });
  const c2res = await expectOk(a.client, 'cancel_task', { id: t2.id, reason: '需求变更' });
  check('cancel_task 成功', c2res.status === 'cancelled');

  const listCancelled = await expectOk(a.client, 'list_tasks', { status: 'cancelled' });
  check('list_tasks 按状态过滤生效', listCancelled.tasks.some((t) => t.id === t2.id));
  const badFilter = await expectErr(a.client, 'list_tasks', { status: 'bogus' }, 'INVALID_FILTER');
  check('非法过滤返回 INVALID_FILTER', badFilter.ok, JSON.stringify(badFilter.parsed));

  const badLimit = await expectErr(a.client, 'read_messages', { limit: 0 }, 'INVALID_LIMIT');
  check('非法 limit 返回 INVALID_LIMIT', badLimit.ok, JSON.stringify(badLimit.parsed));

  // 未配置 provider → DISABLED
  const genDisabled = await expectErr(a.client, 'generate_image', { prompt: '一只猫' }, 'DISABLED');
  check('未配置 provider 时生成返回 DISABLED', genDisabled.ok, JSON.stringify(genDisabled.parsed));

  // 注入一个 mock provider，验证生成闭环（不联网）
  const mockCfg = cfgFor('peer-a', WORK_A, PEER_A_TOKEN, {
    AGENT_BUS_GEN_BASE_URL: 'https://mock.invalid/v1',
    AGENT_BUS_GEN_API_KEY: 'mock-key',
    AGENT_BUS_GEN_IMAGE_MODEL: 'mock-image-1',
  });
  const mockProvider = {
    name: 'mock',
    kinds: ['image', 'video'],
    configured: true,
    async submit() {
      return { external_id: 'ext_1', status: 'queued' };
    },
    async poll() {
      return { status: 'done', result: { kind: 'image', url: null, b64_json: Buffer.from('MOCK_IMAGE').toString('base64'), mime: 'image/png' } };
    },
  };
  const a2 = await connectPeer(mockCfg);
  a2.ctx.provider = mockProvider;
  const genJob = await expectOk(a2.client, 'generate_image', { prompt: '一只猫', task_ref: t2.id });
  check('generate_image 返回 job_id 与状态', Boolean(genJob.job_id) && genJob.status === 'queued', JSON.stringify(genJob));
  const genStatus = await expectOk(a2.client, 'get_generation_status', { job_id: genJob.job_id });
  check('get_generation_status 轮询到 done', genStatus.status === 'done', JSON.stringify(genStatus));
  check('生成产物自动归档到总线', Boolean(genStatus.result?.bus_url) && Boolean(genStatus.result?.sha256), JSON.stringify(genStatus.result));
  const genMissing = await expectErr(a2.client, 'get_generation_status', { job_id: 'job_nope' }, 'NOT_FOUND');
  check('查询不存在 job 返回 NOT_FOUND', genMissing.ok, JSON.stringify(genMissing.parsed));

  // =========================================================================
  section('6) 治理：审计、限流、急停');
  // =========================================================================
  const auditDir = path.join(WORK_A, 'bus/audit');
  check('审计目录已生成', fs.existsSync(auditDir));
  const auditFiles = fs.existsSync(auditDir) ? fs.readdirSync(auditDir) : [];
  const auditLines = auditFiles.length
    ? fs.readFileSync(path.join(auditDir, auditFiles[0]), 'utf8').trim().split('\n').filter(Boolean)
    : [];
  check('审计记录了每次调用（含工具名/对端/结果）', auditLines.length > 0, `lines=${auditLines.length}`);
  const sampleAudit = auditLines.length ? JSON.parse(auditLines[0]) : {};
  check('审计条目含 tool/peer/ok 字段', 'tool' in sampleAudit && 'peer' in sampleAudit && 'ok' in sampleAudit);
  check('审计未泄露任何令牌明文', !auditLines.join('\n').includes(PEER_A_TOKEN) && !auditLines.join('\n').includes(REPO_TOKEN));

  // 限流
  const rlCfg = cfgFor('peer-a', path.join(ROOT, 'work-rl'), PEER_A_TOKEN, { AGENT_BUS_RATE_PER_MIN: '2' });
  const rl = await connectPeer(rlCfg);
  await expectOk(rl.client, 'get_manifest');
  await expectOk(rl.client, 'get_manifest');
  const limited = await expectErr(rl.client, 'get_manifest', {}, 'RATE_LIMITED');
  check('超出频率返回 RATE_LIMITED', limited.ok, JSON.stringify(limited.parsed));
  check('限流返回 retry_after_ms 供退避', typeof limited.parsed?.error?.retry_after_ms === 'number');

  // 急停
  const ksCfg = cfgFor('peer-a', path.join(ROOT, 'work-ks'), PEER_A_TOKEN, { AGENT_BUS_KILL_SWITCH: '1' });
  const ks = await connectPeer(ksCfg);
  const killed = await expectErr(ks.client, 'get_manifest', {}, 'DISABLED');
  check('急停开关生效返回 DISABLED', killed.ok, JSON.stringify(killed.parsed));

  // 吊销
  const revCfg = cfgFor('peer-a', path.join(ROOT, 'work-rev'), PEER_A_TOKEN, { AGENT_BUS_REVOKED_PEERS: 'peer-a' });
  const rev = await connectPeer(revCfg);
  const revoked = await expectErr(rev.client, 'whoami', {}, 'FORBIDDEN');
  check('吊销对端返回 FORBIDDEN', revoked.ok, JSON.stringify(revoked.parsed));

  // =========================================================================
  section('7) 仓库令牌隔离与删除确认');
  // =========================================================================
  // 令牌不得出现在仓库任何文件中
  const repoFiles = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d)) {
      if (f === '.git') continue;
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) walk(p);
      else repoFiles.push(p);
    }
  };
  walk(WORK_A);
  const leaked = repoFiles.filter((f) => fs.readFileSync(f, 'utf8').includes(REPO_TOKEN));
  check('仓库令牌未写入任何总线文件', leaked.length === 0, leaked.join(','));
  const peerFile = fs.readFileSync(path.join(WORK_A, 'bus/peers/peer-a.json'), 'utf8');
  check('对端登记只存凭据引用不存明文', peerFile.includes('credential_ref') && !peerFile.includes(PEER_A_TOKEN));

  // 删除（正确确认令牌）
  const del = await expectOk(a.client, 'delete_file', { url: put1.url, confirm_token: CONFIRM });
  check('delete_file 带正确确认令牌成功', del.deleted === true);
  check('文件已从工作区删除', !fs.existsSync(path.join(WORK_A, 'bus/assets/_shared/raw_take.mp4')));

  // =========================================================================
  section('8) 远端可见性（对端拉取到最新事实）');
  // =========================================================================
  await b.ctx.bus.pull();
  const bTasks = await expectOk(b.client, 'list_tasks', {});
  check('peer-b 能看到 peer-a 的删除等最新状态', bTasks.tasks.some((t) => t.id === task.id && t.status === 'done'));

  const originLog = git(['log', '--oneline', 'main'], ORIGIN);
  check('总线 origin 已收到全部提交', originLog.split('\n').length > 10, `commits=${originLog.split('\n').length}`);

  // =========================================================================
  section('9) 进程级启动：以 stdio 真实拉起 src/index.js');
  // =========================================================================
  const stdioWork = path.join(ROOT, 'work-stdio');
  const stdioTransport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(PKG_ROOT, 'src/index.js')],
    env: {
      AGENT_BUS_REPO: ORIGIN,
      AGENT_BUS_BRANCH: 'main',
      AGENT_BUS_WORKDIR: stdioWork,
      AGENT_BUS_PEER: 'peer-a',
      AGENT_BUS_PEERS: `peer-a:${PEER_A_TOKEN}`,
      AGENT_BUS_PEER_TOKEN: PEER_A_TOKEN,
      AGENT_BUS_AUDIT: '0',
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
    },
    stderr: 'pipe',
  });

  try {
    const stdioClient = new Client({ name: 'stdio-smoke', version: '1.0.0' }, { capabilities: {} });
    await stdioClient.connect(stdioTransport);
    const t = await stdioClient.listTools();
    const w = await call(stdioClient, 'whoami');
    check('stdio 子进程完成 MCP 握手', true);
    check(`stdio 子进程注册全部工具（${t.tools.length}）`, t.tools.length === expected.length);
    check('stdio 子进程可调用 whoami', w.parsed.peer === 'peer-a', JSON.stringify(w.parsed));
    await stdioClient.close();
  } catch (e) {
    check('stdio 子进程完成 MCP 握手', false, e.message);
  }

  // -------------------------------------------------------------------------
  // 结果
  // -------------------------------------------------------------------------
  console.log(`\n${'='.repeat(60)}`);
  console.log(`冒烟测试结果：${passed} 通过 / ${failed} 失败`);
  if (failures.length) {
    console.log('\n失败项：');
    for (const f of failures) console.log(`  - ${f}`);
  }
  console.log('='.repeat(60));
  console.log(`\n总线仓库（可用 git log 查看）：${ORIGIN}`);
  console.log(`peer-a 工作区：${WORK_A}`);
  console.log(`peer-b 工作区：${WORK_B}`);

  return failed === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error('\n冒烟测试异常终止：', e?.stack || e);
    process.exit(1);
  });
