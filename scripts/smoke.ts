/**
 * Smoke test for a running server: a local one, the Docker image or a deployed demo.
 *
 *   BASE_URL=https://<service>.onrender.com API_KEY=<key> METRICS_TOKEN=<token> node scripts/smoke.ts
 *
 * Checks, in order, and stops at the first failure with exit code 1:
 *   1. GET /health answers 200.
 *   2. POST /extract without a key answers 401 with code `missing_api_key`.
 *   3. POST /extract with the key and a FICTITIOUS fixture answers 200, the invoice is valid and the
 *      access key matches the fixture; the X-Request-Id sent comes back.
 *   4. POST /extract with a document that is not an NF-e answers 422.
 *   5. GET /metrics answers 200 with the token when METRICS_TOKEN is set (and 401 without it);
 *      without METRICS_TOKEN it expects /metrics to be open.
 *
 * It uses only fixtures from this repository and sends no real invoice.
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const baseUrl = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const apiKey = process.env.API_KEY;
const metricsToken = process.env.METRICS_TOKEN;

const FIXTURE = new URL('../fixtures/02-sale-interstate.xml', import.meta.url);
const FIXTURE_ACCESS_KEY = '42261111222333000181550010000010021100370740';

if (!apiKey) {
  console.error('API_KEY is required: one of the values in the server\'s API_KEYS.');
  process.exit(2);
}

let step = 0;
async function check(name: string, run: () => Promise<void>): Promise<void> {
  step += 1;
  try {
    await run();
    console.log(`ok ${step} - ${name}`);
  } catch (error) {
    console.error(`not ok ${step} - ${name}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

function expectStatus(res: Response, expected: number): void {
  if (res.status !== expected) throw new Error(`expected HTTP ${expected}, got ${res.status}`);
}

const xml = await readFile(FIXTURE);

await check(`GET ${baseUrl}/health`, async () => {
  expectStatus(await fetch(`${baseUrl}/health`), 200);
});

await check('POST /extract without a key is refused', async () => {
  const res = await fetch(`${baseUrl}/extract`, { method: 'POST', body: xml });
  expectStatus(res, 401);
  const body = (await res.json()) as { code?: string };
  if (body.code !== 'missing_api_key') throw new Error(`expected code missing_api_key, got ${body.code}`);
});

await check('POST /extract with the key returns the valid fixture', async () => {
  const requestId = `smoke-${randomUUID().slice(0, 8)}`;
  const res = await fetch(`${baseUrl}/extract`, {
    method: 'POST',
    headers: { 'content-type': 'application/xml', 'x-api-key': apiKey, 'x-request-id': requestId },
    body: xml,
  });
  expectStatus(res, 200);
  if (res.headers.get('x-request-id') !== requestId) throw new Error('X-Request-Id was not echoed');
  const body = (await res.json()) as {
    invoice?: { accessKey?: string };
    validation?: { valid?: boolean };
  };
  if (body.invoice?.accessKey !== FIXTURE_ACCESS_KEY) throw new Error('unexpected access key');
  if (body.validation?.valid !== true) throw new Error('the fixture should be valid');
});

await check('POST /extract with a non-NF-e document answers 422', async () => {
  const res = await fetch(`${baseUrl}/extract`, {
    method: 'POST',
    headers: { 'content-type': 'application/xml', 'x-api-key': apiKey },
    body: '<note>not an invoice</note>',
  });
  expectStatus(res, 422);
});

if (metricsToken) {
  await check('GET /metrics needs the token', async () => {
    expectStatus(await fetch(`${baseUrl}/metrics`), 401);
    const res = await fetch(`${baseUrl}/metrics`, { headers: { authorization: `Bearer ${metricsToken}` } });
    expectStatus(res, 200);
    if (!(await res.text()).includes('nfe_extractions_total')) throw new Error('metric nfe_extractions_total missing');
  });
} else {
  await check('GET /metrics is open (no METRICS_TOKEN given)', async () => {
    expectStatus(await fetch(`${baseUrl}/metrics`), 200);
  });
}

console.log(`all ${step} checks passed against ${baseUrl}`);
