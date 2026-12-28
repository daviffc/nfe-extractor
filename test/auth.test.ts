import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApiKeyAuth,
  ApiKeyConfigError,
  FixedWindowRateLimiter,
  MemoryInvoiceStore,
  apiKeyId,
  createExtractorServer,
  parseApiKeys,
  readBearerToken,
} from '../src/index.js';

const xml = readFileSync(new URL('../fixtures/02-sale-interstate.xml', import.meta.url), 'utf8');
const KEY_A = 'test-key-aaaaaaaaaaaaaaaa';
const KEY_B = 'test-key-bbbbbbbbbbbbbbbb';

describe('parseApiKeys', () => {
  it('splits on commas and ignores blanks', () => {
    expect(parseApiKeys(` ${KEY_A} ,, ${KEY_B} `)).toEqual([KEY_A, KEY_B]);
    expect(parseApiKeys(undefined)).toEqual([]);
  });

  it('refuses keys shorter than 16 characters', () => {
    expect(() => parseApiKeys(`${KEY_A},short`)).toThrow(ApiKeyConfigError);
  });
});

describe('ApiKeyAuth', () => {
  const auth = new ApiKeyAuth([KEY_A, KEY_B]);

  it('accepts a Bearer token or X-API-Key and returns the non-secret key id', () => {
    expect(auth.authenticate({ authorization: `Bearer ${KEY_A}` })).toEqual({ ok: true, keyId: apiKeyId(KEY_A) });
    expect(auth.authenticate({ 'x-api-key': KEY_B })).toEqual({ ok: true, keyId: apiKeyId(KEY_B) });
    expect(apiKeyId(KEY_A)).toMatch(/^[0-9a-f]{12}$/);
    expect(apiKeyId(KEY_A)).not.toContain(KEY_A.slice(0, 6));
  });

  it('tells a missing key from a wrong one', () => {
    expect(auth.authenticate({})).toMatchObject({ ok: false, error: 'missing_api_key' });
    expect(auth.authenticate({ authorization: 'Basic abc' })).toMatchObject({ ok: false, error: 'missing_api_key' });
    expect(auth.authenticate({ 'x-api-key': `${KEY_A}x` })).toMatchObject({ ok: false, error: 'invalid_api_key' });
  });

  it('needs at least one key', () => {
    expect(() => new ApiKeyAuth([])).toThrow(ApiKeyConfigError);
  });

  it('reads only well-formed Bearer headers', () => {
    expect(readBearerToken('bearer  abc')).toBeUndefined();
    expect(readBearerToken('Bearer abc')).toBe('abc');
    expect(readBearerToken('Bearer ')).toBeUndefined();
  });
});

describe('FixedWindowRateLimiter', () => {
  it('allows `limit` requests per window and per client, then reports when to retry', () => {
    let now = 1_000_000;
    const limiter = new FixedWindowRateLimiter({ limit: 2, windowMs: 60_000, now: () => now });
    expect(limiter.take('a')).toMatchObject({ allowed: true, remaining: 1 });
    expect(limiter.take('a')).toMatchObject({ allowed: true, remaining: 0 });
    now += 15_000;
    expect(limiter.take('a')).toEqual({ allowed: false, limit: 2, remaining: 0, resetSeconds: 45 });
    // Another client has its own bucket.
    expect(limiter.take('b')).toMatchObject({ allowed: true, remaining: 1 });
    // A new window starts once the old one is over.
    now += 45_000;
    expect(limiter.take('a')).toMatchObject({ allowed: true, remaining: 1 });
  });

  it('rejects a non-positive limit', () => {
    expect(() => new FixedWindowRateLimiter({ limit: 0 })).toThrow(RangeError);
  });
});

describe('HTTP server with API keys', () => {
  let now = 0;
  const store = new MemoryInvoiceStore();
  const server = createExtractorServer({
    store,
    auth: { apiKeys: [KEY_A, KEY_B], rateLimitPerMinute: 3, now: () => now },
  });
  let baseUrl = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  const extract = (headers: Record<string, string>) =>
    fetch(`${baseUrl}/extract`, { method: 'POST', headers: { 'content-type': 'application/xml', ...headers }, body: xml });

  it('keeps /health public', async () => {
    expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
  });

  it('denies /extract without a key and does not store anything', async () => {
    now += 60_000;
    const res = await extract({});
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect(await res.json()).toMatchObject({ code: 'missing_api_key' });
    expect(await store.list({ limit: 10, offset: 0 })).toHaveLength(0);
  });

  it('denies /extract with a wrong key', async () => {
    const res = await extract({ authorization: 'Bearer not-a-valid-key-at-all' });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: 'invalid_api_key' });
  });

  it('denies both /invoices routes without a key', async () => {
    expect((await fetch(`${baseUrl}/invoices`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/invoices/${'1'.repeat(44)}`)).status).toBe(401);
  });

  it('accepts a valid key and reports the remaining quota', async () => {
    now += 60_000;
    const res = await extract({ authorization: `Bearer ${KEY_A}` });
    expect(res.status).toBe(200);
    expect(res.headers.get('ratelimit-limit')).toBe('3');
    expect(res.headers.get('ratelimit-remaining')).toBe('2');
    const list = await fetch(`${baseUrl}/invoices`, { headers: { 'x-api-key': KEY_A } });
    expect(list.status).toBe(200);
  });

  it('answers 429 with Retry-After once a key spends its quota, without affecting other keys', async () => {
    now += 60_000;
    for (let i = 0; i < 3; i += 1) expect((await extract({ 'x-api-key': KEY_A })).status).toBe(200);
    now += 20_000;
    const limited = await extract({ 'x-api-key': KEY_A });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('40');
    expect(await limited.json()).toMatchObject({ code: 'rate_limited' });
    expect((await extract({ 'x-api-key': KEY_B })).status).toBe(200);
    now += 40_000;
    expect((await extract({ 'x-api-key': KEY_A })).status).toBe(200);
  });

  it('does not count rejected keys against a valid key', async () => {
    now += 60_000;
    for (let i = 0; i < 5; i += 1) expect((await extract({ 'x-api-key': 'wrong-key-wrong-key-123' })).status).toBe(401);
    expect((await extract({ 'x-api-key': KEY_B })).headers.get('ratelimit-remaining')).toBe('2');
  });
});
