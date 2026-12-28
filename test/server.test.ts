import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createExtractorServer, DEFAULT_MAX_BODY_BYTES } from '../src/index.js';

const xml = readFileSync(new URL('../fixtures/02-sale-interstate.xml', import.meta.url), 'utf8');
const server = createExtractorServer({ maxBodyBytes: 64 * 1024 });
let baseUrl = '';

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();

const post = (path: string, body: string) =>
  fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/xml' }, body });

describe('HTTP server', () => {
  it('answers the health check', async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('extracts and validates a posted XML', async () => {
    const res = await post('/extract', xml);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.invoice.operation.destination).toBe('interstate');
    expect(body.validation.valid).toBe(true);
  });

  it('skips validation with ?validate=false', async () => {
    const body = await json(await post('/extract?validate=false', xml));
    expect(body.validation).toBeUndefined();
  });

  it('returns 422 with issues for an invalid document', async () => {
    const res = await post('/extract', '<NFe><infNFe versao="3.10"/></NFe>');
    expect(res.status).toBe(422);
    expect((await json(res)).issues[0].path).toContain('@versao');
  });

  it('returns 400 for an empty body and 413 for an oversized one', async () => {
    expect((await post('/extract', '')).status).toBe(400);
    expect((await post('/extract', 'x'.repeat(65 * 1024))).status).toBe(413);
  });

  it('returns 405 for the wrong method and 404 for unknown routes', async () => {
    expect((await fetch(`${baseUrl}/extract`)).status).toBe(405);
    expect((await fetch(`${baseUrl}/nope`)).status).toBe(404);
  });
});

describe('HTTP server default body limit', () => {
  const defaults = createExtractorServer();
  let url = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => defaults.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(defaults.address() as AddressInfo).port}/extract`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => defaults.close((err) => (err ? reject(err) : resolve())));
  });

  it('is 2 MiB: one byte over is refused with 413, the limit itself is read and parsed', async () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBe(2 * 1024 * 1024);
    const over = await fetch(url, { method: 'POST', body: 'x'.repeat(DEFAULT_MAX_BODY_BYTES + 1) });
    expect(over.status).toBe(413);
    // Not XML, so the parser rejects it: 422 proves the body got past the size check.
    const atLimit = await fetch(url, { method: 'POST', body: 'x'.repeat(DEFAULT_MAX_BODY_BYTES) });
    expect(atLimit.status).toBe(422);
  });
});
