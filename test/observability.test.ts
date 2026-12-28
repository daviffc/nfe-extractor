import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExtractorMetrics,
  MemoryInvoiceStore,
  StoreUnavailableError,
  apiKeyId,
  createExtractorServer,
  createJsonLogger,
  parseLogLevel,
  resolveRequestId,
  routePattern,
  type InvoiceStore,
} from '../src/index.js';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
const validXml = fixture('02-sale-interstate.xml');
const invalidXml = fixture('19-cfop-does-not-match-operation.xml');
const KEY = 'observability-key-0123456789';
const METRICS_TOKEN = 'metrics-token-0123456789';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Collects log lines as parsed objects. */
function memoryLogger() {
  const lines: Record<string, unknown>[] = [];
  const logger = createJsonLogger({ write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>) });
  return { logger, lines };
}

async function start(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const stop = (server: Server) =>
  new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));

/** The request log is written on the response's 'close' event, just after the client gets the body. */
async function waitFor<T>(find: () => T | undefined): Promise<T> {
  for (let i = 0; i < 50; i++) {
    const value = find();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for a log line');
}

/** Value of one sample in the Prometheus text format, or undefined when absent. */
function sample(text: string, name: string, labels: string): number | undefined {
  const line = text.split('\n').find((l) => l.startsWith(`${name}{${labels}}`));
  return line === undefined ? undefined : Number(line.slice(line.lastIndexOf(' ') + 1));
}

describe('JSON logger', () => {
  it('writes one JSON object per line with time, level, msg and bound fields', () => {
    const lines: string[] = [];
    const logger = createJsonLogger({ write: (l) => lines.push(l), now: () => new Date('2026-01-02T03:04:05.000Z') });
    logger.child({ requestId: 'abc' }).info('request', { status: 200, level: 'spoofed' });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({ requestId: 'abc', status: 200, time: '2026-01-02T03:04:05.000Z', level: 'info', msg: 'request' });
  });

  it('drops lines below the configured level', () => {
    const lines: string[] = [];
    const logger = createJsonLogger({ level: 'warn', write: (l) => lines.push(l) });
    logger.info('hidden');
    logger.warn('shown');
    expect(lines.map((l) => (JSON.parse(l) as { msg: string }).msg)).toEqual(['shown']);
  });

  it('parses LOG_LEVEL and falls back to info', () => {
    expect(parseLogLevel(' DEBUG ')).toBe('debug');
    expect(parseLogLevel('verbose')).toBe('info');
    expect(parseLogLevel(undefined)).toBe('info');
  });
});

describe('request id', () => {
  it('keeps a well-formed client id and replaces anything else', () => {
    expect(resolveRequestId('client-123.a_b')).toBe('client-123.a_b');
    expect(resolveRequestId(['first-id', 'second'])).toBe('first-id');
    expect(resolveRequestId(undefined)).toMatch(UUID);
    expect(resolveRequestId('has space')).toMatch(UUID);
    expect(resolveRequestId('x'.repeat(65))).toMatch(UUID);
    expect(resolveRequestId('line\nbreak')).toMatch(UUID);
  });
});

describe('route pattern', () => {
  it('maps paths to a bounded set of labels', () => {
    expect(routePattern('/extract')).toBe('/extract');
    expect(routePattern('/invoices/42261111222333000181550010000010021100370740')).toBe('/invoices/:accessKey');
    expect(routePattern('/wp-admin/setup.php')).toBe('unmatched');
  });
});

describe('HTTP server observability', () => {
  const memory = memoryLogger();
  const metrics = new ExtractorMetrics();
  const server = createExtractorServer({
    store: new MemoryInvoiceStore(),
    auth: { apiKeys: [KEY] },
    logger: memory.logger,
    metrics,
    metricsToken: METRICS_TOKEN,
  });
  let base = '';

  beforeAll(async () => {
    base = await start(server);
  });
  afterAll(() => stop(server));

  const extract = (body: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/extract`, { method: 'POST', headers: { 'x-api-key': KEY, ...headers }, body });

  it('echoes a client X-Request-Id and logs the request with it', async () => {
    const res = await extract(validXml, { 'x-request-id': 'trace-me-001' });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toBe('trace-me-001');
    const line = await waitFor(() => memory.lines.find((l) => l.requestId === 'trace-me-001'));
    expect(line).toMatchObject({ level: 'info', msg: 'request', method: 'POST', route: '/extract', status: 200, keyId: apiKeyId(KEY) });
    expect(typeof line.durationMs).toBe('number');
  });

  it('generates an id when the client sends none or a malformed one, and never logs the key', async () => {
    const res = await extract(validXml, { 'x-request-id': 'bad id with spaces' });
    const id = res.headers.get('x-request-id');
    expect(id).toMatch(UUID);
    await waitFor(() => memory.lines.find((l) => l.requestId === id));
    expect(JSON.stringify(memory.lines)).not.toContain(KEY);
  });

  it('logs rejected requests with the pattern, not the raw path', async () => {
    const res = await fetch(`${base}/invoices/123`, { headers: { 'x-request-id': 'bad-key-001', 'x-api-key': 'wrong-key-0123456789' } });
    expect(res.status).toBe(401);
    const line = await waitFor(() => memory.lines.find((l) => l.requestId === 'bad-key-001'));
    expect(line).toMatchObject({ route: '/invoices/:accessKey', status: 401 });
    expect(line.keyId).toBeUndefined();
  });

  it('protects /metrics with the metrics token, and an API key does not open it', async () => {
    expect((await fetch(`${base}/metrics`)).status).toBe(401);
    expect((await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${KEY}` } })).status).toBe(401);
    const res = await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
  });

  it('counts requests, extraction outcomes, rule issues and saves', async () => {
    await extract(invalidXml);
    await extract('<NFe><infNFe versao="3.10"/></NFe>');
    await fetch(`${base}/no-such-route`, { headers: { 'x-api-key': KEY } });
    const text = await (await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } })).text();

    // Two valid posts above (same access key: one insert, one update), one invalid, one unparseable.
    expect(sample(text, 'nfe_extractions_total', 'result="valid"')).toBe(2);
    expect(sample(text, 'nfe_extractions_total', 'result="invalid"')).toBe(1);
    expect(sample(text, 'nfe_extractions_total', 'result="parse_error"')).toBe(1);
    expect(sample(text, 'nfe_validation_issues_total', 'rule="cfop-operation",severity="error"')).toBeGreaterThanOrEqual(1);
    expect(sample(text, 'nfe_store_saves_total', 'result="created"')).toBe(2);
    expect(sample(text, 'nfe_store_saves_total', 'result="updated"')).toBe(1);
    expect(sample(text, 'http_request_duration_seconds_count', 'method="POST",route="/extract",status_code="200"')).toBe(3);
    expect(sample(text, 'http_request_duration_seconds_count', 'method="GET",route="unmatched",status_code="404"')).toBe(1);
    expect(text).not.toContain('no-such-route');
  });
});

describe('failure logging', () => {
  it('counts unavailable saves and logs a warning with the cause', async () => {
    const memory = memoryLogger();
    const metrics = new ExtractorMetrics();
    const down: InvoiceStore = {
      save: () => Promise.reject(new StoreUnavailableError('database unavailable', { cause: new Error('connect ECONNREFUSED') })),
      get: () => Promise.resolve(null),
      list: () => Promise.resolve([]),
      ping: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const server = createExtractorServer({ store: down, logger: memory.logger, metrics });
    const base = await start(server);
    try {
      const res = await fetch(`${base}/extract`, { method: 'POST', body: validXml, headers: { 'x-request-id': 'db-down-1' } });
      expect(res.status).toBe(503);
      const warn = await waitFor(() => memory.lines.find((l) => l.msg === 'database unavailable'));
      expect(warn).toMatchObject({ level: 'warn', requestId: 'db-down-1', err: { message: 'connect ECONNREFUSED' } });
      expect(sample(await metrics.render(), 'nfe_store_saves_total', 'result="unavailable"')).toBe(1);
    } finally {
      await stop(server);
    }
  });

  it('answers an unexpected error with 500 and the request id, and logs the stack', async () => {
    const memory = memoryLogger();
    const broken: InvoiceStore = {
      save: () => Promise.resolve({ created: true, receivedCount: 1 }),
      get: () => Promise.resolve(null),
      list: () => Promise.reject(new TypeError('boom')),
      ping: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const server = createExtractorServer({ store: broken, logger: memory.logger });
    const base = await start(server);
    try {
      const res = await fetch(`${base}/invoices`);
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: string; requestId: string };
      expect(body.error).toBe('internal error');
      expect(body.requestId).toBe(res.headers.get('x-request-id'));
      expect(JSON.stringify(body)).not.toContain('boom');
      const line = await waitFor(() => memory.lines.find((l) => l.msg === 'unhandled error'));
      expect(line).toMatchObject({ level: 'error', requestId: body.requestId, route: '/invoices', err: { name: 'TypeError', message: 'boom' } });
      const request = await waitFor(() => memory.lines.find((l) => l.msg === 'request' && l.requestId === body.requestId));
      expect(request.level).toBe('error');
    } finally {
      await stop(server);
    }
  });

  it('serves /metrics openly when no token is configured', async () => {
    const server = createExtractorServer({ auth: { apiKeys: [KEY] } });
    const base = await start(server);
    try {
      expect((await fetch(`${base}/metrics`)).status).toBe(200);
    } finally {
      await stop(server);
    }
  });
});
