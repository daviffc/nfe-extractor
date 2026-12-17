import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { NfeParseError } from './errors.js';
import { extract, type ExtractOptions } from './extract.js';

export interface ServerOptions extends ExtractOptions {
  /** Maximum accepted request body, in bytes. Defaults to 5 MiB. */
  maxBodyBytes?: number;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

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

/**
 * Minimal HTTP interface:
 * - `GET /health` -> `{ "status": "ok" }`
 * - `POST /extract` with the XML as body -> `{ invoice, validation }`
 *   (`?validate=false` skips the rules). Parse errors return 422 with issues.
 */
export function createExtractorServer(options: ServerOptions = {}): Server {
  const limit = options.maxBodyBytes ?? 5 * 1024 * 1024;

  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (url.pathname === '/health' && req.method === 'GET') {
      send(res, 200, { status: 'ok' });
      return;
    }
    if (url.pathname !== '/extract') {
      send(res, 404, { error: 'not found' });
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      send(res, 405, { error: 'use POST with the NF-e XML as the request body' });
      return;
    }

    readBody(req, limit)
      .then((xml) => {
        if (xml.trim().length === 0) throw new HttpError(400, 'empty body: send the NF-e XML as the request body');
        const validate = url.searchParams.get('validate') !== 'false';
        send(res, 200, extract(xml, { ...options, validate }));
      })
      .catch((error: unknown) => {
        if (error instanceof HttpError) send(res, error.status, { error: error.message });
        else if (error instanceof NfeParseError) send(res, 422, { error: error.message, issues: error.issues });
        else send(res, 500, { error: 'internal error' });
      });
  });
}
