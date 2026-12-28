#!/usr/bin/env node
import { ApiKeyConfigError, parseApiKeys } from './http/auth.js';
import { createExtractorServer } from './server.js';
import { PostgresInvoiceStore } from './storage/postgres.js';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
const databaseUrl = process.env.DATABASE_URL;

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

  let store: PostgresInvoiceStore | undefined;
  if (databaseUrl) {
    store = new PostgresInvoiceStore({ connectionString: databaseUrl });
    // Fail fast: a server that cannot create its table should not report healthy.
    await store.migrate();
  }

  const server = createExtractorServer(store ? { store, auth } : { auth });
  server.listen(port, host, () => {
    console.log(`nfe-extractor listening on http://${host}:${port} (persistence: ${store ? 'postgres' : 'off'}, ${apiKeys.length} API key(s), ${auth.rateLimitPerMinute} req/min per key)`);
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      server.close(() => {
        void (store?.close() ?? Promise.resolve()).finally(() => process.exit(0));
      });
    });
  }
}

main().catch((error: unknown) => {
  console.error(`nfe-extractor failed to start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
