import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createExtractorServer, MemoryInvoiceStore, StoreUnavailableError, type InvoiceStore } from '../src/index.js';

const xml = readFileSync(new URL('../fixtures/02-sale-interstate.xml', import.meta.url), 'utf8');
const accessKey = /<chNFe>(\d{44})<\/chNFe>/.exec(xml)?.[1] ?? /Id="NFe(\d{44})"/.exec(xml)![1]!;

/** A store whose database is "down": every call fails like a lost connection. */
const downStore: InvoiceStore = {
  save: () => Promise.reject(new StoreUnavailableError('database unavailable: connect ECONNREFUSED')),
  get: () => Promise.reject(new StoreUnavailableError('database unavailable: connect ECONNREFUSED')),
  list: () => Promise.reject(new StoreUnavailableError('database unavailable: connect ECONNREFUSED')),
  ping: () => Promise.reject(new StoreUnavailableError('database unavailable: connect ECONNREFUSED')),
  close: () => Promise.resolve(),
};

async function start(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const stop = (server: Server) =>
  new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();

const servers = {
  withStore: createExtractorServer({ store: new MemoryInvoiceStore() }),
  noStore: createExtractorServer(),
  dbDown: createExtractorServer({ store: downStore }),
};
const url = { withStore: '', noStore: '', dbDown: '' };

beforeAll(async () => {
  url.withStore = await start(servers.withStore);
  url.noStore = await start(servers.noStore);
  url.dbDown = await start(servers.dbDown);
});

afterAll(async () => {
  await Promise.all(Object.values(servers).map(stop));
});

const post = (base: string) =>
  fetch(`${base}/extract`, { method: 'POST', headers: { 'content-type': 'application/xml' }, body: xml });

describe('HTTP server with persistence', () => {
  it('reports the database in the health check', async () => {
    expect(await json(await fetch(`${url.withStore}/health`))).toEqual({ status: 'ok', database: 'up' });
  });

  it('saves on extract and counts a resend instead of duplicating', async () => {
    const first = await json(await post(url.withStore));
    expect(first.stored).toEqual({ created: true, receivedCount: 1 });
    const second = await json(await post(url.withStore));
    expect(second.stored).toEqual({ created: false, receivedCount: 2 });
    expect(second.invoice.accessKey).toBe(accessKey);
  });

  it('serves a stored invoice by access key', async () => {
    const res = await fetch(`${url.withStore}/invoices/${accessKey}`);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.invoice.accessKey).toBe(accessKey);
    expect(body.valid).toBe(true);
  });

  it('lists stored invoices and filters by issuer', async () => {
    const all = await json(await fetch(`${url.withStore}/invoices`));
    expect(all.invoices).toHaveLength(1);
    expect(all.invoices[0]).not.toHaveProperty('invoice');
    const none = await json(await fetch(`${url.withStore}/invoices?issuer=${'1'.repeat(14)}`));
    expect(none.invoices).toEqual([]);
  });

  it('validates path and query parameters', async () => {
    expect((await fetch(`${url.withStore}/invoices/123`)).status).toBe(400);
    expect((await fetch(`${url.withStore}/invoices/${'0'.repeat(44)}`)).status).toBe(404);
    expect((await fetch(`${url.withStore}/invoices?issuer=abc`)).status).toBe(400);
    expect((await fetch(`${url.withStore}/invoices?limit=101`)).status).toBe(400);
    expect((await fetch(`${url.withStore}/invoices?offset=-1`)).status).toBe(400);
    expect((await fetch(`${url.withStore}/invoices`, { method: 'DELETE' })).status).toBe(405);
  });
});

describe('HTTP server without persistence', () => {
  it('keeps the plain extract response and explains why /invoices is off', async () => {
    const body = await json(await post(url.noStore));
    expect(body).not.toHaveProperty('stored');
    const res = await fetch(`${url.noStore}/invoices`);
    expect(res.status).toBe(501);
    expect((await json(res)).error).toMatch(/DATABASE_URL/);
  });
});

describe('HTTP server with the database down', () => {
  it('answers 503 with Retry-After instead of pretending the invoice was saved', async () => {
    const res = await post(url.dbDown);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    expect((await json(res)).error).toMatch(/idempotent/);
    expect((await fetch(`${url.dbDown}/invoices/${accessKey}`)).status).toBe(503);
  });

  it('reports the outage in the health check', async () => {
    const res = await fetch(`${url.dbDown}/health`);
    expect(res.status).toBe(503);
    expect(await json(res)).toEqual({ status: 'degraded', database: 'down' });
  });

  it('still rejects bad XML with 422 before touching the database', async () => {
    const res = await fetch(`${url.dbDown}/extract`, { method: 'POST', body: '<NFe/>' });
    expect(res.status).toBe(422);
  });
});
