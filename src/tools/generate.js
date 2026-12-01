/**
 * E. 生成能力（蓝图 4.5）—— 可插拔 provider
 *   generate_image / generate_video / get_generation_status
 *
 * 后端由环境变量配置（base URL + api key + model），代码中绝不硬编码任何厂商。
 * 未配置 provider 时，生成类工具返回 DISABLED。
 */
import { z } from 'zod';
import { defineTool, requireConfirm } from '../context.js';
import { err } from '../lib/errors.js';
import { JOB_STATES } from '../providers/generation.js';
import { newJobId, nowIso } from '../lib/ids.js';
import { fetchWithTimeout } from '../lib/retry.js';
import { safeFilename } from '../bus/git-bus.js';

/** 生成类工具共用的守卫。 */
function assertEnabled(ctx) {
  if (!ctx.provider.configured) {
    throw err.disabled(
      `生成能力未启用：provider=${ctx.provider.name}。请配置 AGENT_BUS_GEN_BASE_URL / AGENT_BUS_GEN_API_KEY / 对应模型名`
    );
  }
}

/** 组装入参 schema（image / video 共用）。 */
const genInputSchema = {
  prompt: z.string().optional().describe('生成提示词（缺失或为空返回 INVALID_INPUT）'),
  params: z
    .record(z.any())
    .optional()
    .describe('生成参数（如 size / duration / seed / style），原样透传给 provider'),
  task_ref: z.string().optional().describe('关联任务 id；产物会自动归档到该任务目录'),
  confirm_token: z.string().optional().describe('当启用生成确认时必填'),
};

export function register(server, ctx) {
  for (const kind of ['image', 'video']) {
    const toolName = kind === 'image' ? 'generate_image' : 'generate_video';
    server.registerTool(
      toolName,
      {
        title: toolName,
        description:
          `发起${kind === 'image' ? '图片' : '视频'}生成，返回 job_id，用 get_generation_status 查询进度。` +
          '后端 provider 由环境变量配置（base URL + api key + model），不绑定任何厂商。' +
          '未配置 provider 返回 DISABLED；超出生成配额返回 QUOTA_EXCEEDED。',
        inputSchema: genInputSchema,
        annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
      },
      defineTool(ctx, toolName, async (args) => {
        assertEnabled(ctx);
        if (ctx.config.gen.requireConfirm) {
          requireConfirm(ctx, args);
        }
        if (!args.prompt || !String(args.prompt).trim()) {
          throw err.invalidInput('prompt 不能为空');
        }
        if (args.task_ref && !ctx.bus.readTask(args.task_ref)) {
          throw err.notFound(`task_ref 指向的任务不存在：${args.task_ref}`);
        }

        const jobId = newJobId();
        const submitted = await ctx.provider.submit(kind, {
          prompt: args.prompt,
          params: args.params || {},
        });

        const job = {
          job_id: jobId,
          kind,
          status: submitted.status || JOB_STATES.queued,
          prompt: args.prompt,
          params: args.params || {},
          task_ref: args.task_ref || null,
          requested_by: ctx.config.peer,
          provider: ctx.provider.name,
          external_id: submitted.external_id,
          result: submitted.result || null,
          created_at: nowIso(),
          updated_at: nowIso(),
        };

        // 若上游同步返回结果且开启了自动归档，直接落地到总线
        if (job.status === JOB_STATES.done && job.result && ctx.config.gen.autoArchive) {
          job.result = await tryArchive(ctx, job);
        }

        await ctx.bus.writeJob(job);

        if (args.task_ref) {
          await ctx.bus.appendMessage({
            id: `msg_${jobId}`,
            ts: nowIso(),
            from: ctx.config.peer,
            to: '*',
            type: 'status.update',
            task_ref: args.task_ref,
            payload: { job_id: jobId, kind, status: job.status },
          });
        }

        return { job_id: jobId, status: job.status, kind, ...(job.result ? { result: job.result } : {}) };
      })
    );
  }

  // -------------------------------------------------------------------------
  // get_generation_status
  // -------------------------------------------------------------------------
  server.registerTool(
    'get_generation_status',
    {
      title: 'get_generation_status',
      description:
        '查询生成任务进度。非终态且 provider 可用时，会向上游轮询并更新总线上的 job 记录；' +
        '完成后若 job 关联了 task_ref，产物会自动归档到 bus/assets/<task_ref>/。',
      inputSchema: {
        job_id: z.string().optional().describe('generate_image / generate_video 返回的 job_id'),
      },
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    },
    defineTool(ctx, 'get_generation_status', async (args) => {
      await ctx.bus.pull();
      const job = ctx.bus.readJob(args.job_id);
      if (!job) throw err.notFound(`生成任务不存在：${args.job_id}`);

      const terminal = [JOB_STATES.done, JOB_STATES.failed, JOB_STATES.cancelled].includes(job.status);
      if (terminal || !ctx.provider.configured) {
        return {
          job_id: job.job_id,
          status: job.status,
          kind: job.kind,
          ...(job.result ? { result: job.result } : {}),
          ...(job.error ? { error: job.error } : {}),
          updated_at: job.updated_at,
        };
      }

      const polled = await ctx.provider.poll(job.kind, job.external_id);
      job.status = polled.status;
      job.updated_at = nowIso();
      if (polled.result) {
        job.result = ctx.config.gen.autoArchive ? await tryArchive(ctx, job, polled.result) : polled.result;
      }
      if (polled.error) job.error = polled.error;

      await ctx.bus.writeJob(job);
      return {
        job_id: job.job_id,
        status: job.status,
        kind: job.kind,
        ...(job.result ? { result: job.result } : {}),
        ...(job.error ? { error: job.error } : {}),
        updated_at: job.updated_at,
      };
    })
  );
}

/**
 * 尽力把生成产物回传到总线（best-effort，失败不影响 job 状态）。
 * 蓝图 3.7：产物具有稳定 URL 与 sha256 校验。
 */
async function tryArchive(ctx, job, resultOverride) {
  const result = resultOverride || job.result;
  if (!result) return result;
  if (!ctx.config.gen.autoArchive) return result;
  if (result.bus_url) return result; // 已归档

  try {
    let buf = null;
    let mime = result.mime || 'application/octet-stream';

    if (result.url) {
      const res = await fetchWithTimeout(result.url, { method: 'GET' }, ctx.config.gen.timeoutMs);
      if (!res.ok) throw new Error(`下载产物失败 HTTP ${res.status}`);
      mime = res.headers.get('content-type') || mime;
      buf = Buffer.from(await res.arrayBuffer());
    } else if (result.b64_json) {
      buf = Buffer.from(result.b64_json, 'base64');
    }
    if (!buf) return result;

    const ext = mime.includes('mp4') ? 'mp4' : mime.includes('jpeg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png';
    const filename = safeFilename(`${job.job_id}.${ext}`);
    const put = await ctx.bus.putFile({
      taskId: job.task_ref || undefined,
      name: filename,
      mime,
      buffer: buf,
    });

    return {
      ...result,
      bus_url: put.url,
      sha256: put.sha256,
      size: put.size,
      archived_to: `bus/assets/${job.task_ref || '_shared'}/${filename}`,
      upstream_url: result.url || null,
    };
  } catch (e) {
    // 归档失败不改变 job 状态，仅在结果中标注
    return { ...result, archive_error: String(e.message || e) };
  }
}
