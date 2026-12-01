/**
 * C. 文件交接（蓝图 4.3）
 *   put_file    —— 上传文件并返回直链与校验和（支持分片）
 *   get_file    —— 获取下载直链
 *   list_files  —— 列出某任务下的文件
 *   delete_file —— 删除文件（破坏性，需 confirm_token）
 *
 * 蓝图 3.7：每个文件具有稳定 URL 与内容校验（sha256）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { defineTool, requireConfirm } from '../context.js';
import { err } from '../lib/errors.js';
import { sha256, isValidSha256 } from '../lib/ids.js';
import { safeFilename } from '../bus/git-bus.js';

/** 分片暂存目录（置于系统临时目录，绝不进仓库、绝不进 git add）。 */
function chunkRoot(workdir) {
  const tag = sha256(Buffer.from(path.resolve(workdir))).slice(0, 12);
  return path.join(os.tmpdir(), 'agent-bus-chunks', tag);
}

/** 严格 base64 解码（拒绝非法字符）。 */
function decodeBase64(b64, label) {
  if (typeof b64 !== 'string' || !b64.length) {
    throw err.invalidInput(`${label} 必须是非空 base64 字符串`);
  }
  const normalized = b64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
    throw err.invalidInput(`${label} 不是合法 base64`);
  }
  return Buffer.from(normalized, 'base64');
}

const chunkSchema = z.object({
  upload_id: z.string().describe('本次分片上传的会话 id（调用方生成，全局唯一）'),
  index: z.number().int().min(0).describe('分片序号，从 0 开始'),
  total: z.number().int().positive().describe('分片总数'),
  data: z.string().describe('该分片的 base64 内容'),
});

export function register(server, ctx) {
  // -------------------------------------------------------------------------
  // put_file
  // -------------------------------------------------------------------------
  server.registerTool(
    'put_file',
    {
      title: 'put_file',
      description:
        '上传文件到 bus/assets/<task_id>/<name>，返回稳定直链与 sha256。' +
        '小文件用 content（base64）；大文件用 chunk 分片，逐片重传失败分片即可（蓝图 5.4 部分失败单件重传）。' +
        '可传 sha256 做服务端校验，不一致返回 CHECKSUM_MISMATCH。',
      inputSchema: {
        task_id: z.string().optional().describe('归档任务 id；省略则落入 bus/assets/_shared/'),
        name: z.string().optional().describe('文件名（仅 basename，禁止路径分隔符）'),
        mime: z.string().optional().describe('媒体类型，默认 application/octet-stream'),
        content: z.string().optional().describe('文件内容的 base64 编码（与 chunk 二选一）'),
        chunk: chunkSchema.optional().describe('分片上传（与 content 二选一）'),
        sha256: z.string().optional().describe('调用方声明的校验和，服务端比对'),
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    defineTool(ctx, 'put_file', async (args) => {
      const { task_id, mime } = args;
      const name = safeFilename(args.name);

      if (!args.content && !args.chunk) {
        throw err.invalidInput('必须提供 content 或 chunk 之一');
      }
      if (args.content && args.chunk) {
        throw err.invalidInput('content 与 chunk 不能同时提供');
      }

      // ---- 分片路径 ---------------------------------------------------------
      if (args.chunk) {
        const { upload_id, index, total, data } = args.chunk;
        if (index >= total) {
          throw err.invalidInput(`chunk.index(${index}) 必须小于 chunk.total(${total})`);
        }
        const dir = path.join(chunkRoot(ctx.config.workdir), safeFilename(upload_id));
        fs.mkdirSync(dir, { recursive: true });
        const buf = decodeBase64(data, 'chunk.data');
        fs.writeFileSync(path.join(dir, `${index}.part`), buf);

        const received = fs.readdirSync(dir).filter((f) => f.endsWith('.part')).length;
        if (received < total) {
          return {
            status: 'chunk_received',
            upload_id,
            received,
            total,
            hint: '继续投递剩余分片；已收到的分片无需重传',
          };
        }

        // 全部分片到齐 → 组装
        const parts = [];
        for (let i = 0; i < total; i++) {
          parts.push(fs.readFileSync(path.join(dir, `${i}.part`)));
        }
        const assembled = Buffer.concat(parts);
        fs.rmSync(dir, { recursive: true, force: true });

        if (args.sha256 && !isValidSha256(args.sha256)) {
          throw err.invalidInput('sha256 格式非法');
        }
        const actual = sha256(assembled);
        if (args.sha256 && args.sha256.toLowerCase() !== actual) {
          throw err.checksumMismatch(`分片组装后校验和不一致：期望 ${args.sha256}，实际 ${actual}`);
        }
        const res = await ctx.bus.putFile({ taskId: task_id, name, mime, buffer: assembled });
        return { ...res, status: 'uploaded', chunks: total };
      }

      // ---- 整文件路径 -------------------------------------------------------
      const buf = decodeBase64(args.content, 'content');
      if (args.sha256 && !isValidSha256(args.sha256)) {
        throw err.invalidInput('sha256 格式非法');
      }
      const actual = sha256(buf);
      if (args.sha256 && args.sha256.toLowerCase() !== actual) {
        throw err.checksumMismatch(`校验和不一致：期望 ${args.sha256}，实际 ${actual}`);
      }
      const res = await ctx.bus.putFile({ taskId: task_id, name, mime, buffer: buf });
      return { ...res, status: 'uploaded' };
    })
  );

  // -------------------------------------------------------------------------
  // get_file
  // -------------------------------------------------------------------------
  server.registerTool(
    'get_file',
    {
      title: 'get_file',
      description:
        '获取文件下载直链与元数据。可传 url（直链或 bus:// 寻址），或传 name + task_id 定位。' +
        'git raw 直链为稳定链接，expires_at 返回 null 表示不过期。',
      inputSchema: {
        url: z.string().optional().describe('文件直链（与 name 二选一）'),
        name: z.string().optional().describe('文件名（需配合 task_id 或落入 _shared）'),
        task_id: z.string().optional().describe('任务 id，用于定位 bus/assets/<task_id>/'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    defineTool(ctx, 'get_file', async (args) => {
      if (!args.url && !args.name) {
        throw err.invalidInput('必须提供 url 或 name 之一');
      }

      await ctx.bus.pull();

      let rel;
      if (args.url) {
        rel = ctx.bus.resolveUrlToRel(args.url);
      } else {
        rel = ctx.bus.assetRel(args.task_id, safeFilename(args.name));
      }

      // 防越界：解析后的相对路径必须仍在 bus/assets 下
      const normalized = path.normalize(rel).split(path.sep).join('/');
      if (!normalized.startsWith('bus/assets/')) {
        throw err.forbidden('仅允许访问 bus/assets/ 下的文件');
      }

      const abs = ctx.bus.abs(rel);
      if (!fs.existsSync(abs)) {
        throw err.notFound(`文件不存在：${args.url || args.name}`);
      }

      const meta = ctx.bus.readFileMeta(rel);
      const stat = fs.statSync(abs);
      return {
        url: ctx.bus.buildUrl(rel),
        sha256: meta?.sha256 ?? sha256(fs.readFileSync(abs)),
        mime: meta?.mime ?? 'application/octet-stream',
        name: path.basename(rel),
        size: meta?.size ?? stat.size,
        expires_at: null, // git raw 直链稳定不过期
      };
    })
  );

  // -------------------------------------------------------------------------
  // list_files
  // -------------------------------------------------------------------------
  server.registerTool(
    'list_files',
    {
      title: 'list_files',
      description: '列出 bus/assets/<task_id>/ 下的全部文件及其 sha256 / mime / size。',
      inputSchema: {
        task_id: z.string().optional().describe('任务 id；省略则列出 _shared'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    defineTool(ctx, 'list_files', async (args) => {
      await ctx.bus.pull();
      const files = ctx.bus.listFiles(args.task_id);
      return { task_id: args.task_id || '_shared', files, count: files.length };
    })
  );

  // -------------------------------------------------------------------------
  // delete_file
  // -------------------------------------------------------------------------
  server.registerTool(
    'delete_file',
    {
      title: 'delete_file',
      description:
        '删除文件（破坏性操作）。必须先取得人工确认令牌（AGENT_BUS_CONFIRM_TOKEN）并作为 confirm_token 传入，' +
        '否则返回 CONFIRM_REQUIRED（蓝图 5.5 安全红线）。',
      inputSchema: {
        url: z.string().optional().describe('要删除的文件直链（或 bus:// 寻址）'),
        confirm_token: z.string().optional().describe('人工确认令牌，须与 AGENT_BUS_CONFIRM_TOKEN 一致'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    defineTool(ctx, 'delete_file', async (args) => {
      requireConfirm(ctx, args);
      await ctx.bus.pull();

      const rel = ctx.bus.resolveUrlToRel(args.url);
      const normalized = path.normalize(rel).split(path.sep).join('/');
      if (!normalized.startsWith('bus/assets/')) {
        throw err.forbidden('仅允许删除 bus/assets/ 下的文件');
      }
      // rel 形如 bus/assets/<task_id>/<filename>
      const parts = normalized.split('/');
      const filename = parts.pop();
      const taskId = parts.pop();

      const res = await ctx.bus.deleteFile({ taskId, filename });
      return { url: args.url, deleted: true, path: normalized };
    })
  );
}

export { chunkRoot };
