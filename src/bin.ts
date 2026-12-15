#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { buildServer, createContext, resumePendingJobs, SERVER_ID, SERVER_VERSION } from './server.js';
import { logger } from './logger.js';
import { missingRefreshTokenMessage } from './auth-help.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const ctx = createContext(config);
  // Refresh Token 是必填项：未提供则拒绝启动（exit 2），并在 stderr 给出获取地址。
  if (!ctx.secretStore.has()) {
    process.stderr.write(missingRefreshTokenMessage());
    ctx.jobStore.close();
    process.exit(2);
  }
  const resumed = resumePendingJobs(ctx);
  if (resumed > 0) logger.info('resumed pending jobs', { count: resumed });

  const server = buildServer(ctx);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info('alipan-rt-mcp started', { server_id: SERVER_ID, version: SERVER_VERSION });

  const shutdown = (): void => {
    try {
      ctx.jobStore.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  logger.error('fatal', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
