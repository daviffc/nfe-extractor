import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { NfeParseError } from './errors.js';
import { extract, type ExtractOptions } from './extract.js';
import { ApiKeyAuth } from './http/auth.js';
import { FixedWindowRateLimiter } from './http/rate-limit.js';
import { errorFields, resolveRequestId, silentLogger, type Logger } from './observability/logger.js';
import { ExtractorMetrics, routePattern } from './observability/metrics.js';
import { StoreUnavailableError, type InvoiceStore } from './storage/store.js';

export interface AuthOptions {
  /** Accepted API keys (several allow rotation). `/health` stays public; every other route needs one. */
  apiKeys: readonly string[];
  /** Requests per minute allowed for each API key. Defaults to 60. */
  rateLimitPerMinute?: number;
  /** Clock for the rate limiter, injectable for tests. */
  now?: () => number;
}

export interface ServerOptions extends ExtractOptions {
  /**
   * Maximum accepted request body, in bytes. Defaults to 2 MiB: the largest legal NF-e (990 items)
   * measured about 0.7 MiB, and parsing is synchronous, so a bigger body only blocks the process
   * longer (see docs/benchmark.md).
   */
  maxBodyBytes?: number;
  /** When set, every extracted invoice is saved and the `/invoices` routes are enabled. */
  store?: InvoiceStore;
  /**
   * API keys and rate limit. Without it every route is open: only tests and library users build
   * the server that way; `serve.ts` refuses to start without `API_KEYS`.
   */
  auth?: AuthOptions;
  /** Request and error logs. Defaults to a logger that drops everything. */
  logger?: Logger;
  /** Prometheus metrics served at `/metrics`. Defaults to a fresh registry without process metrics. */
  metrics?: ExtractorMetrics;
  /** When set, `GET /metrics` needs `Authorization: Bearer <metricsToken>`; otherwise it is open. */
  metricsToken?: string;
}

/** Per-request facts filled in while handling, read by the request log. */
interface RequestContext {
  keyId?: string;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Default request body limit: 2 MiB. */
export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;

const ACCESS_KEY = /^\d{44}$/;
const CNPJ = /^\d{14}$/;
const MAX_PAGE = 100;

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(json) });
  res.end(json);
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, `body larger than ${limit} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function intParam(url: URL, name: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) > max) throw new HttpError(400, `${name} must be an integer between 0 and ${max}`);
  return Number(raw);
}

function requireStore(store: InvoiceStore | undefined): InvoiceStore {
  if (!store) throw new HttpError(501, 'persistence is disabled: start the server with DATABASE_URL to enable /invoices');
  return store;
}

/**
 * HTTP interface (with `auth`, every route but `/health` needs an API key and is rate limited:
 * 401 `missing_api_key` / `invalid_api_key`, 429 `rate_limited` with `Retry-After`):
 * - `GET /health` -> `{ "status": "ok" }` (and `"database": "up" | "down"` with a store; 503 when down)
 * - `POST /extract` with the XML as body -> `{ invoice, validation }`
 *   (`?validate=false` skips the rules). Parse errors return 422 with issues.
 *   With a store, the result is saved (idempotent by access key) and the
 *   response gains `stored: { created, receivedCount }`.
 * - `GET /invoices?issuer=<cnpj>&limit=&offset=` -> stored summaries, newest first
 * - `GET /invoices/<accessKey>` -> one stored invoice, 404 when unknown
 * - `GET /metrics` -> Prometheus text format (Bearer `metricsToken` when configured)
 *
 * Every response carries `X-Request-Id` (the client's, when well formed, or a new UUID), and every
 * request produces one log line with that id, the route pattern, status, duration and key id.
 */
export function createExtractorServer(options: ServerOptions = {}): Server {
  const { maxBodyBytes, store, auth, logger: baseLogger, metrics: givenMetrics, metricsToken, ...extractOptions } = options;
  const logger = baseLogger ?? silentLogger;
  const metrics = givenMetrics ?? new ExtractorMetrics();
  const metricsAuth = metricsToken === undefined ? undefined : new ApiKeyAuth([metricsToken]);
  const limit = maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const apiKeys = auth ? new ApiKeyAuth(auth.apiKeys) : undefined;
  const limiter = auth
    ? new FixedWindowRateLimiter({ limit: auth.rateLimitPerMinute ?? 60, ...(auth.now ? { now: auth.now } : {}) })
    : undefined;

  /**
   * Runs before the body is read: a request without a valid key, or over its limit, costs no
   * parsing and no database work.
   */
  function guard(req: IncomingMessage, res: ServerResponse, ctx: RequestContext): void {
    if (!apiKeys || !limiter) return;
    const result = apiKeys.authenticate(req.headers);
    if (!result.ok) {
      res.setHeader('www-authenticate', 'Bearer');
      throw new HttpError(401, result.message, result.error);
    }
    ctx.keyId = result.keyId;
    const decision = limiter.take(result.keyId);
    res.setHeader('ratelimit-limit', String(decision.limit));
    res.setHeader('ratelimit-remaining', String(decision.remaining));
    res.setHeader('ratelimit-reset', String(decision.resetSeconds));
    if (!decision.allowed) {
      res.setHeader('retry-after', String(decision.resetSeconds));
      throw new HttpError(
        429,
        `rate limit of ${decision.limit} requests per minute exceeded, retry in ${decision.resetSeconds}s`,
        'rate_limited',
      );
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, ctx: RequestContext): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    if (path === '/health' && req.method === 'GET') {
      if (!store) return send(res, 200, { status: 'ok' });
      try {
        await store.ping();
        return send(res, 200, { status: 'ok', database: 'up' });
      } catch {
        return send(res, 503, { status: 'degraded', database: 'down' });
      }
    }

    if (path === '/metrics' && req.method === 'GET') {
      if (metricsAuth && !metricsAuth.authenticate(req.headers).ok) {
        res.setHeader('www-authenticate', 'Bearer');
        throw new HttpError(401, 'send the metrics token in "Authorization: Bearer <token>"', 'invalid_metrics_token');
      }
      const body = await metrics.render();
      res.writeHead(200, { 'content-type': metrics.contentType, 'content-length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }

    if (path === '/extract') {
      guard(req, res, ctx);
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        throw new HttpError(405, 'use POST with the NF-e XML as the request body');
      }
      const xml = await readBody(req, limit);
      if (xml.trim().length === 0) throw new HttpError(400, 'empty body: send the NF-e XML as the request body');
      const validate = url.searchParams.get('validate') !== 'false';
      let result;
      try {
        result = extract(xml, { ...extractOptions, validate });
      } catch (error) {
        if (error instanceof NfeParseError) metrics.recordParseError();
        throw error;
      }
      metrics.recordExtraction(result);
      if (!store) return send(res, 200, result);
      // Saved before answering: a 200 means the invoice is in the database.
      // On 503 the client can safely resend, because saving is idempotent.
      let stored;
      try {
        stored = await store.save(result);
      } catch (error) {
        if (error instanceof StoreUnavailableError) metrics.recordSave('unavailable');
        throw error;
      }
      metrics.recordSave(stored.created ? 'created' : 'updated');
      return send(res, 200, { ...result, stored });
    }

    if (path === '/invoices' || path.startsWith('/invoices/')) {
      guard(req, res, ctx);
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        throw new HttpError(405, 'only GET is supported on /invoices');
      }
      const db = requireStore(store);
      if (path === '/invoices') {
        const issuer = url.searchParams.get('issuer') ?? undefined;
        if (issuer !== undefined && !CNPJ.test(issuer)) throw new HttpError(400, 'issuer must be a CNPJ with 14 digits');
        const query = { limit: intParam(url, 'limit', 20, MAX_PAGE), offset: intParam(url, 'offset', 0, 1_000_000) };
        const invoices = await db.list(issuer === undefined ? query : { ...query, issuerCnpj: issuer });
        return send(res, 200, { invoices });
      }
      const key = path.slice('/invoices/'.length);
      if (!ACCESS_KEY.test(key)) throw new HttpError(400, 'access key must have exactly 44 digits');
      const found = await db.get(key);
      if (!found) throw new HttpError(404, `no stored invoice with access key ${key}`);
      return send(res, 200, found);
    }

    throw new HttpError(404, 'not found');
  }

  return createServer((req, res) => {
    const startedAt = process.hrtime.bigint();
    const requestId = resolveRequestId(req.headers['x-request-id']);
    res.setHeader('x-request-id', requestId);
    const route = routePattern(new URL(req.url ?? '/', 'http://localhost').pathname);
    const ctx: RequestContext = {};
    const log = logger.child({ requestId });

    // 'close' fires once the response is done, or when the client hung up first (aborted).
    res.once('close', () => {
      const seconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
      metrics.observeRequest(req.method, route, res.statusCode, seconds);
      const fields = {
        method: req.method,
        route,
        status: res.statusCode,
        durationMs: Math.round(seconds * 1000 * 100) / 100,
        ...(ctx.keyId ? { keyId: ctx.keyId } : {}),
        ...(res.writableFinished ? {} : { aborted: true }),
      };
      if (res.statusCode >= 500) log.error('request', fields);
      else log.info('request', fields);
    });

    handle(req, res, ctx).catch((error: unknown) => {
      if (error instanceof HttpError) {
        send(res, error.status, error.code ? { error: error.message, code: error.code } : { error: error.message });
      }
      else if (error instanceof NfeParseError) send(res, 422, { error: error.message, issues: error.issues });
      else if (error instanceof StoreUnavailableError) {
        log.warn('database unavailable', { route, ...errorFields(error.cause ?? error) });
        res.setHeader('retry-after', '5');
        send(res, 503, { error: 'database unavailable, retry later (saving is idempotent by access key)' });
      } else {
        log.error('unhandled error', { route, ...errorFields(error) });
        // The id lets a client report the failure and an operator find the matching log line.
        send(res, 500, { error: 'internal error', requestId });
      }
    });
  });
}
