/**
 * D. 任务编排（蓝图 4.4）
 *   create_task / list_tasks / get_task / claim_task / update_task / submit_result / cancel_task
 *
 * 任务卡字段严格对齐蓝图 3.4：
 *   id / title / status / created_by / assignee? / inputs[] / expected_outputs[] /
 *   params? / acceptance_criteria[] / artifacts[]
 *
 * 状态机（蓝图 3.4）：open → claimed → in_progress → done，
 * 任一进行态可转 failed；open/claimed/in_progress 可转 cancelled；终态不再变更。
 */
import fs from 'node:fs';
import { z } from 'zod';
import { defineTool } from '../context.js';
import { err } from '../lib/errors.js';
import { TASK_STATES, TERMINAL_STATES, canTransition } from '../lib/protocol.js';
import { newTaskId, nowIso, isValidSha256, sha256 } from '../lib/ids.js';

const assetRefSchema = z.object({
  name: z.string().describe('文件名'),
  url: z.string().describe('稳定下载直链'),
  sha256: z.string().optional().describe('内容校验和（必填，服务端强制校验，缺失返回 INVALID_INPUT）'),
  mime: z.string().optional().describe('媒体类型'),
});

export function register(server, ctx) {
  // -------------------------------------------------------------------------
  // create_task
  // -------------------------------------------------------------------------
  server.registerTool(
    'create_task',
    {
      title: 'create_task',
      description:
        '创建任务卡（status 初始为 open）。inputs[] 为输入素材引用（含 url + sha256），' +
        'expected_outputs[] 描述期望产物，acceptance_criteria[] 为逐条可判定的验收标准。',
      inputSchema: {
        title: z.string().optional().describe('任务标题'),
        inputs: z.array(assetRefSchema).optional().describe('输入素材引用（可为空数组，缺省为空）'),
        expected_outputs: z.array(z.string()).optional().describe('期望产物描述（至少一条）'),
        params: z.record(z.any()).optional().describe('执行参数（分辨率、时长、风格等）'),
        acceptance_criteria: z.array(z.string()).optional().describe('验收标准，逐条可判定（至少一条）'),
      },
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    defineTool(ctx, 'create_task', async (args) => {
      if (!args.title || !String(args.title).trim()) {
        throw err.invalidInput('title 不能为空');
      }
      if (!Array.isArray(args.expected_outputs) || args.expected_outputs.length === 0) {
        throw err.invalidInput('expected_outputs 至少需要一条');
      }
      if (!Array.isArray(args.acceptance_criteria) || args.acceptance_criteria.length === 0) {
        throw err.invalidInput('acceptance_criteria 至少需要一条（蓝图 3.4 要求逐条可判定）');
      }
      for (const [i, a] of (args.inputs || []).entries()) {
        if (!isValidSha256(a.sha256)) {
          throw err.invalidInput(`inputs[${i}].sha256 缺失或格式非法`);
        }
      }

      const task = {
        id: newTaskId(),
        title: args.title,
        status: 'open',
        created_by: ctx.config.peer,
        assignee: null,
        inputs: args.inputs || [],
        expected_outputs: args.expected_outputs,
        params: args.params || {},
        acceptance_criteria: args.acceptance_criteria,
        artifacts: [],
        created_at: nowIso(),
        updated_at: nowIso(),
        history: [{ ts: nowIso(), by: ctx.config.peer, from: null, to: 'open', note: 'created' }],
      };

      await ctx.bus.writeTask(task);
      return { id: task.id, status: task.status, created_at: task.created_at };
    })
  );

  // -------------------------------------------------------------------------
  // list_tasks
  // -------------------------------------------------------------------------
  server.registerTool(
    'list_tasks',
    {
      title: 'list_tasks',
      description: '按状态 / 认领方过滤任务列表。status 必须是蓝图 3.4 枚举之一，否则返回 INVALID_FILTER。',
      inputSchema: {
        status: z.string().optional().describe(`按状态过滤：${TASK_STATES.join(' / ')}（非法值返回 INVALID_FILTER）`),
        assignee: z.string().optional().describe('按认领方过滤'),
        limit: z.number().int().optional().describe('最多返回条数'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    defineTool(ctx, 'list_tasks', async (args) => {
      if (args.status && !TASK_STATES.includes(args.status)) {
        throw err.invalidFilter(`未知状态：${args.status}（允许：${TASK_STATES.join(', ')}）`);
      }
      if (args.limit != null && (!Number.isInteger(args.limit) || args.limit <= 0)) {
        throw err.invalidFilter(`limit 必须为正整数，收到：${args.limit}`);
      }
      if (args.limit != null && args.limit > ctx.config.maxLimit) {
        throw err.invalidFilter(`limit 超过上限 ${ctx.config.maxLimit}`);
      }

      await ctx.bus.pull();
      let tasks = ctx.bus.listTasks();
      if (args.status) tasks = tasks.filter((t) => t.status === args.status);
      if (args.assignee) tasks = tasks.filter((t) => t.assignee === args.assignee);

      const limit = args.limit ?? ctx.config.maxLimit;
      const sliced = tasks.slice(0, limit);
      return {
        tasks: sliced,
        next_cursor: sliced.length ? sliced[sliced.length - 1].id : null,
        total: tasks.length,
        has_more: tasks.length > sliced.length,
      };
    })
  );

  // -------------------------------------------------------------------------
  // get_task
  // -------------------------------------------------------------------------
  server.registerTool(
    'get_task',
    {
      title: 'get_task',
      description: '读取单个任务卡详情。',
      inputSchema: { id: z.string().describe('任务 id') },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    defineTool(ctx, 'get_task', async (args) => {
      await ctx.bus.pull();
      const task = ctx.bus.readTask(args.id);
      if (!task) throw err.notFound(`任务不存在：${args.id}`);
      return { task };
    })
  );

  // -------------------------------------------------------------------------
  // claim_task
  // -------------------------------------------------------------------------
  server.registerTool(
    'claim_task',
    {
      title: 'claim_task',
      description: '认领任务：open → claimed。若已被他人认领返回 ALREADY_CLAIMED；本人重复认领幂等返回。',
      inputSchema: { id: z.string().describe('任务 id') },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    defineTool(ctx, 'claim_task', async (args) => {
      await ctx.bus.pull();
      const task = ctx.bus.readTask(args.id);
      if (!task) throw err.notFound(`任务不存在：${args.id}`);

      const me = ctx.config.peer;
      if (task.assignee && task.assignee !== me) {
        throw err.alreadyClaimed(`任务 ${args.id} 已被 ${task.assignee} 认领`);
      }
      if (task.assignee === me && task.status === 'claimed') {
        return { id: task.id, status: 'claimed', assignee: me, duplicated: true };
      }
      if (TERMINAL_STATES.includes(task.status)) {
        throw err.invalidState(`任务处于终态 ${task.status}，不可认领`);
      }
      if (!canTransition(task.status, 'claimed')) {
        throw err.invalidState(`状态 ${task.status} 不允许转为 claimed`);
      }

      task.assignee = me;
      task.status = 'claimed';
      task.updated_at = nowIso();
      task.history = [...(task.history || []), { ts: task.updated_at, by: me, from: 'open', to: 'claimed' }];
      await ctx.bus.writeTask(task);
      return { id: task.id, status: task.status, assignee: me };
    })
  );

  // -------------------------------------------------------------------------
  // update_task
  // -------------------------------------------------------------------------
  server.registerTool(
    'update_task',
    {
      title: 'update_task',
      description:
        '更新任务状态或字段。patch 可含 status / title / params / expected_outputs / acceptance_criteria。' +
        '状态迁移必须符合蓝图 3.4 状态机，否则返回 INVALID_STATE；仅创建方或认领方可更新，否则 FORBIDDEN。',
      inputSchema: {
        id: z.string().describe('任务 id'),
        patch: z
          .object({
            status: z.string().optional(),
            title: z.string().optional(),
            params: z.record(z.any()).optional(),
            expected_outputs: z.array(z.string()).optional(),
            acceptance_criteria: z.array(z.string()).optional(),
            assignee: z.string().optional(),
          })
          .describe('要更新的字段（status 非法或迁移不合法返回 INVALID_STATE）'),
      },
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    defineTool(ctx, 'update_task', async (args) => {
      await ctx.bus.pull();
      const task = ctx.bus.readTask(args.id);
      if (!task) throw err.notFound(`任务不存在：${args.id}`);

      const me = ctx.config.peer;
      if (task.created_by !== me && task.assignee !== me) {
        throw err.forbidden(`仅创建方(${task.created_by})或认领方(${task.assignee || '-'})可更新任务`);
      }

      const patch = args.patch || {};
      const from = task.status;
      if (patch.status && patch.status !== from) {
        if (!TASK_STATES.includes(patch.status)) {
          throw err.invalidState(`未知状态：${patch.status}（允许：${TASK_STATES.join(', ')}）`);
        }
        if (TERMINAL_STATES.includes(from)) {
          throw err.invalidState(`任务已处于终态 ${from}，不可再变更`);
        }
        if (!canTransition(from, patch.status)) {
          throw err.invalidState(`状态迁移非法：${from} → ${patch.status}`);
        }
        task.status = patch.status;
        task.history = [
          ...(task.history || []),
          { ts: nowIso(), by: me, from, to: patch.status, note: 'update_task' },
        ];
      }
      if (patch.title !== undefined) task.title = patch.title;
      if (patch.params !== undefined) task.params = patch.params;
      if (patch.expected_outputs !== undefined) task.expected_outputs = patch.expected_outputs;
      if (patch.acceptance_criteria !== undefined) task.acceptance_criteria = patch.acceptance_criteria;
      if (patch.assignee !== undefined) task.assignee = patch.assignee;

      task.updated_at = nowIso();
      await ctx.bus.writeTask(task);
      return { id: task.id, status: task.status, updated_at: task.updated_at };
    })
  );

  // -------------------------------------------------------------------------
  // submit_result
  // -------------------------------------------------------------------------
  server.registerTool(
    'submit_result',
    {
      title: 'submit_result',
      description:
        '提交产物：把 artifacts[] 写入任务卡并把状态推进到 done。' +
        '每个 artifact 必须含 sha256；若 url 指向本总线文件，服务端会重新计算并比对，不一致返回 CHECKSUM_MISMATCH。',
      inputSchema: {
        id: z.string().describe('任务 id'),
        artifacts: z.array(assetRefSchema).describe('产物引用列表'),
        note: z.string().optional().describe('备注'),
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    defineTool(ctx, 'submit_result', async (args) => {
      await ctx.bus.pull();
      const task = ctx.bus.readTask(args.id);
      if (!task) throw err.notFound(`任务不存在：${args.id}`);

      const me = ctx.config.peer;
      if (task.assignee && task.assignee !== me && task.created_by !== me) {
        throw err.forbidden(`仅认领方(${task.assignee})或创建方可提交产物`);
      }
      if (TERMINAL_STATES.includes(task.status)) {
        // 幂等：已 done 且产物一致，直接返回
        const same = JSON.stringify(task.artifacts || []) === JSON.stringify(args.artifacts || []);
        if (task.status === 'done' && same) {
          return { id: task.id, status: 'done', duplicated: true };
        }
        throw err.invalidState(`任务处于终态 ${task.status}，不可提交产物`);
      }
      if (!canTransition(task.status, 'done')) {
        throw err.invalidState(`状态 ${task.status} 不允许提交产物`);
      }
      if (!Array.isArray(args.artifacts) || args.artifacts.length === 0) {
        throw err.invalidInput('artifacts 至少需要一件');
      }

      // 校验和比对（蓝图 4.4：CHECKSUM_MISMATCH）
      for (const [i, a] of args.artifacts.entries()) {
        if (!isValidSha256(a.sha256)) {
          throw err.invalidInput(`artifacts[${i}].sha256 缺失或格式非法`);
        }
        if (!a.url || a.url.startsWith('bus://')) {
          try {
            const rel = ctx.bus.resolveUrlToRel(a.url || '');
            const abs = ctx.bus.abs(rel);
            if (abs.startsWith(ctx.bus.abs('bus/assets/')) && !abs.includes('..')) {
              if (fs.existsSync(abs)) {
                const actual = sha256(fs.readFileSync(abs));
                if (actual !== a.sha256.toLowerCase()) {
                  throw err.checksumMismatch(
                    `artifacts[${i}] 校验和不一致：声明 ${a.sha256}，实际 ${actual}`
                  );
                }
              }
            }
          } catch (e) {
            if (e?.code === 'CHECKSUM_MISMATCH') throw e;
            // 无法解析的 url 交由上层验收，不阻断
          }
        }
      }

      const from = task.status;
      task.artifacts = args.artifacts;
      task.status = 'done';
      task.updated_at = nowIso();
      task.history = [
        ...(task.history || []),
        { ts: task.updated_at, by: me, from, to: 'done', note: args.note || 'result submitted' },
      ];
      await ctx.bus.writeTask(task);
      return { id: task.id, status: task.status, artifacts: task.artifacts.length };
    })
  );

  // -------------------------------------------------------------------------
  // cancel_task
  // -------------------------------------------------------------------------
  server.registerTool(
    'cancel_task',
    {
      title: 'cancel_task',
      description:
        '取消任务：open/claimed/in_progress → cancelled。终态任务不可取消。' +
        '仅创建方或认领方可取消，否则 FORBIDDEN。',
      inputSchema: {
        id: z.string().describe('任务 id'),
        reason: z.string().optional().describe('取消原因'),
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    defineTool(ctx, 'cancel_task', async (args) => {
      await ctx.bus.pull();
      const task = ctx.bus.readTask(args.id);
      if (!task) throw err.notFound(`任务不存在：${args.id}`);

      const me = ctx.config.peer;
      if (task.created_by !== me && task.assignee !== me) {
        throw err.forbidden(`仅创建方(${task.created_by})或认领方(${task.assignee || '-'})可取消任务`);
      }
      if (task.status === 'cancelled') {
        return { id: task.id, status: 'cancelled', duplicated: true };
      }
      if (TERMINAL_STATES.includes(task.status)) {
        throw err.invalidState(`任务处于终态 ${task.status}，不可取消`);
      }
      if (!canTransition(task.status, 'cancelled')) {
        throw err.invalidState(`状态 ${task.status} 不允许取消`);
      }

      const from = task.status;
      task.status = 'cancelled';
      task.updated_at = nowIso();
      task.history = [
        ...(task.history || []),
        { ts: task.updated_at, by: me, from, to: 'cancelled', note: args.reason || 'cancelled' },
      ];
      await ctx.bus.writeTask(task);
      return { id: task.id, status: 'cancelled' };
    })
  );
}
