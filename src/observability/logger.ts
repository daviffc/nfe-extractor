import { randomUUID } from 'node:crypto';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Fields attached to one log line. Values must be JSON-serializable. */
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every line (for example the request id). */
  child(fields: LogFields): Logger;
}

export interface JsonLoggerOptions {
  /** Lines below this level are dropped. Defaults to `info`. */
  level?: LogLevel;
  /** Where each line goes. Defaults to `process.stdout`. */
  write?: (line: string) => void;
  /** Clock, injectable for tests. */
  now?: () => Date;
}

/**
 * One JSON object per line on stdout: `{"time":..., "level":"info", "msg":"request", ...}`.
 *
 * Written by hand (about 40 lines) instead of pulling in pino: the server logs one line per request
 * and a few lifecycle events, so throughput is not a concern, and every field is visible here.
 * Fields given to `child` are merged into every line; per-call fields win on a name clash, and
 * `time`, `level` and `msg` always come from the logger.
 */
export function createJsonLogger(options: JsonLoggerOptions = {}, bound: LogFields = {}): Logger {
  const min = LEVEL_ORDER[options.level ?? 'info'];
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());

  function log(level: LogLevel, msg: string, fields: LogFields = {}): void {
    if (LEVEL_ORDER[level] < min) return;
    write(JSON.stringify({ ...bound, ...fields, time: now().toISOString(), level, msg }));
  }

  return {
    debug: (msg, fields) => log('debug', msg, fields),
    info: (msg, fields) => log('info', msg, fields),
    warn: (msg, fields) => log('warn', msg, fields),
    error: (msg, fields) => log('error', msg, fields),
    child: (fields) => createJsonLogger(options, { ...bound, ...fields }),
  };
}

/** Drops everything. Default for library users and tests that build the server directly. */
export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

/** Parses `LOG_LEVEL`; unknown or empty values fall back to `info`. */
export function parseLogLevel(raw: string | undefined): LogLevel {
  const value = raw?.trim().toLowerCase();
  return value !== undefined && value in LEVEL_ORDER ? (value as LogLevel) : 'info';
}

/**
 * Accepted shape for a client-sent `X-Request-Id`: short and limited to characters that cannot
 * break a log line or a header. Anything else is replaced, so a client cannot inject text into logs.
 */
const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** The client's `X-Request-Id` when it is well formed, otherwise a new random UUID. */
export function resolveRequestId(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[0] : header;
  return value !== undefined && REQUEST_ID.test(value) ? value : randomUUID();
}

/** Message and, for `Error`s, name and stack, as plain fields for a log line. */
export function errorFields(error: unknown): LogFields {
  if (error instanceof Error) return { err: { name: error.name, message: error.message, stack: error.stack } };
  return { err: { message: String(error) } };
}
