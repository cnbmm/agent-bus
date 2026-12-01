#!/usr/bin/env node
/**
 * Agent Bus MCP Server —— 入口。
 *
 * 把共享 git 仓库总线（Transport）封装成一组 MCP 工具，按蓝图第 4 章划分五个域：
 *   A 能力发现 / B 消息通信 / C 文件交接 / D 任务编排 / E 生成能力
 *
 * 传输：stdio（默认）。每个进程 = 一个对端身份（AGENT_BUS_PEER）。
 * 服务端持有仓库令牌，对端凭据通过 AGENT_BUS_PEER_TOKEN 出示，二者解耦（蓝图第 7 章）。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './lib/config.js';
import { createContext } from './context.js';
import { register as registerDiscovery } from './tools/discovery.js';
import { register as registerMessages } from './tools/messages.js';
import { register as registerFiles } from './tools/files.js';
import { register as registerTasks } from './tools/tasks.js';
import { register as registerGenerate } from './tools/generate.js';

export const SERVER_NAME = 'agent-bus';
export const SERVER_VERSION = '1.0.0';

/**
 * 组装一个 McpServer 实例并注册全部工具。
 * 与传输解耦，便于测试用 InMemoryTransport 直连。
 *
 * @param {object} [config] 已加载配置；省略则从环境变量加载
 * @param {object} [deps]  可注入 { bus, provider } 便于测试
 */
export function createServer(config, deps = {}) {
  const cfg = config || loadConfig();
  const ctx = createContext(cfg, deps);

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        'Agent 互通总线。用 whoami/get_manifest 发现能力；post_message/read_messages 通信；' +
        'put_file/get_file 交接文件；create_task/claim_task/submit_result 编排任务；' +
        'generate_image/generate_video 调用生成能力。所有工具失败时返回 { error: { code, message } }。',
    }
  );

  // 五个工具域
  registerDiscovery(server, ctx);
  registerMessages(server, ctx);
  registerFiles(server, ctx);
  registerTasks(server, ctx);
  registerGenerate(server, ctx);

  return { server, ctx };
}

/** 以 stdio 传输启动（MCP 客户端通过标准输入输出接入）。 */
export async function main() {
  const config = loadConfig();

  // 启动前置校验：给出明确的可操作提示，而不是运行到一半才报错
  const problems = [];
  if (!config.peer) problems.push('缺少 AGENT_BUS_PEER（本端身份）');
  if (!config.repo) problems.push('缺少 AGENT_BUS_REPO（总线仓库地址）');
  if (problems.length) {
    process.stderr.write(
      `[agent-bus] 配置不完整：${problems.join('；')}\n` +
        `[agent-bus] 请参考 .env.example 配置环境变量后重启。\n`
    );
    process.exit(1);
  }

  const { server, ctx } = createServer(config);

  // 预热：校验总线可达（克隆 / 同步），失败则明确报错退出
  try {
    await ctx.bus.ensureReady();
  } catch (e) {
    process.stderr.write(`[agent-bus] 总线初始化失败：${e.message}\n`);
    process.exit(1);
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(
    `[agent-bus] 已启动：peer=${config.peer} branch=${config.branch} provider=${ctx.provider.name}` +
      `（生成能力 ${ctx.provider.configured ? '可用' : '未启用'}）\n`
  );
}

// 仅在被直接执行时启动（被 import 时不启动，便于测试）
const isMain = (() => {
  try {
    return process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((e) => {
    process.stderr.write(`[agent-bus] 启动失败：${e?.stack || e}\n`);
    process.exit(1);
  });
}
