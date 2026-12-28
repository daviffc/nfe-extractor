#!/usr/bin/env node
import { ApiKeyConfigError, MIN_API_KEY_LENGTH, parseApiKeys } from './http/auth.js';
import { createJsonLogger, errorFields, parseLogLevel } from './observability/logger.js';
import { ExtractorMetrics } from './observability/metrics.js';
import { createExtractorServer } from './server.js';
import { PostgresInvoiceStore } from './storage/postgres.js';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
const databaseUrl = process.env.DATABASE_URL;
const logger = createJsonLogger({ level: parseLogLevel(process.env.LOG_LEVEL) });

function readMetricsToken(raw: string | undefined): string | undefined {
  const token = raw?.trim();
  if (token === undefined || token === '') return undefined;
  if (token.length < MIN_API_KEY_LENGTH) {
    throw new ApiKeyConfigError(`METRICS_TOKEN needs at least ${MIN_API_KEY_LENGTH} characters`);
  }
  return token;
}

function readRateLimit(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 60;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 10_000) {
    throw new ApiKeyConfigError('RATE_LIMIT_PER_MINUTE must be an integer between 1 and 10000');
  }
  return value;
}

async function main(): Promise<void> {
  const apiKeys = parseApiKeys(process.env.API_KEYS);
  if (apiKeys.length === 0) {
    throw new ApiKeyConfigError(
      'API_KEYS is required (comma-separated, at least 16 characters each). Generate one with: ' +
        `node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))"`,
    );
  }
  const auth = { apiKeys, rateLimitPerMinute: readRateLimit(process.env.RATE_LIMIT_PER_MINUTE) };
  const metricsToken = readMetricsToken(process.env.METRICS_TOKEN);

  let store: PostgresInvoiceStore | undefined;
  if (databaseUrl) {
    store = new PostgresInvoiceStore({ connectionString: databaseUrl });
    // Fail fast: a server that cannot create its table should not report healthy.
    await store.migrate();
  }

  const server = createExtractorServer({
    auth,
    logger,
    metrics: new ExtractorMetrics({ processMetrics: true }),
    ...(store ? { store } : {}),
    ...(metricsToken ? { metricsToken } : {}),
  });
  server.listen(port, host, () => {
    logger.info('listening', {
      url: `http://${host}:${port}`,
      persistence: store ? 'postgres' : 'off',
      apiKeys: apiKeys.length,
      rateLimitPerMinute: auth.rateLimitPerMinute,
      metrics: metricsToken ? 'token' : 'open',
    });
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      logger.info('shutting down', { signal });
      server.close(() => {
        void (store?.close() ?? Promise.resolve()).finally(() => process.exit(0));
      });
    });
  }
}

main().catch((error: unknown) => {
  // Human-readable on stderr (CI greps it), structured on stdout for log collectors.
  console.error(`nfe-extractor failed to start: ${error instanceof Error ? error.message : String(error)}`);
  logger.error('failed to start', errorFields(error));
  process.exit(1);
});
