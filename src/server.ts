import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { NfeParseError } from './errors.js';
import { extract, type ExtractOptions } from './extract.js';
import { StoreUnavailableError, type InvoiceStore } from './storage/store.js';

export interface ServerOptions extends ExtractOptions {
  /** Maximum accepted request body, in bytes. Defaults to 5 MiB. */
  maxBodyBytes?: number;
  /** When set, every extracted invoice is saved and the `/invoices` routes are enabled. */
  store?: InvoiceStore;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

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
 * HTTP interface:
 * - `GET /health` -> `{ "status": "ok" }` (and `"database": "up" | "down"` with a store; 503 when down)
 * - `POST /extract` with the XML as body -> `{ invoice, validation }`
 *   (`?validate=false` skips the rules). Parse errors return 422 with issues.
 *   With a store, the result is saved (idempotent by access key) and the
 *   response gains `stored: { created, receivedCount }`.
 * - `GET /invoices?issuer=<cnpj>&limit=&offset=` -> stored summaries, newest first
 * - `GET /invoices/<accessKey>` -> one stored invoice, 404 when unknown
 */
export function createExtractorServer(options: ServerOptions = {}): Server {
  const { maxBodyBytes, store, ...extractOptions } = options;
  const limit = maxBodyBytes ?? 5 * 1024 * 1024;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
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

    if (path === '/extract') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        throw new HttpError(405, 'use POST with the NF-e XML as the request body');
      }
      const xml = await readBody(req, limit);
      if (xml.trim().length === 0) throw new HttpError(400, 'empty body: send the NF-e XML as the request body');
      const validate = url.searchParams.get('validate') !== 'false';
      const result = extract(xml, { ...extractOptions, validate });
      if (!store) return send(res, 200, result);
      // Saved before answering: a 200 means the invoice is in the database.
      // On 503 the client can safely resend, because saving is idempotent.
      const stored = await store.save(result);
      return send(res, 200, { ...result, stored });
    }

    if (path === '/invoices' || path.startsWith('/invoices/')) {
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
    handle(req, res).catch((error: unknown) => {
      if (error instanceof HttpError) send(res, error.status, { error: error.message });
      else if (error instanceof NfeParseError) send(res, 422, { error: error.message, issues: error.issues });
      else if (error instanceof StoreUnavailableError) {
        res.setHeader('retry-after', '5');
        send(res, 503, { error: 'database unavailable, retry later (saving is idempotent by access key)' });
      } else send(res, 500, { error: 'internal error' });
    });
  });
}
