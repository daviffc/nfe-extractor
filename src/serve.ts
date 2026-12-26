#!/usr/bin/env node
import { createExtractorServer } from './server.js';
import { PostgresInvoiceStore } from './storage/postgres.js';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
const databaseUrl = process.env.DATABASE_URL;

async function main(): Promise<void> {
  let store: PostgresInvoiceStore | undefined;
  if (databaseUrl) {
    store = new PostgresInvoiceStore({ connectionString: databaseUrl });
    // Fail fast: a server that cannot create its table should not report healthy.
    await store.migrate();
  }

  const server = createExtractorServer(store ? { store } : {});
  server.listen(port, host, () => {
    console.log(`nfe-extractor listening on http://${host}:${port} (persistence: ${store ? 'postgres' : 'off'})`);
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
