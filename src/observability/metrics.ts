import { collectDefaultMetrics, Counter, Histogram, Registry } from 'prom-client';
import type { ExtractionResult } from '../extract.js';

const KNOWN_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

export type ExtractionOutcome = 'valid' | 'invalid' | 'unvalidated' | 'parse_error';
export type SaveResult = 'created' | 'updated' | 'unavailable';

/**
 * Prometheus metrics for the HTTP server, in their own registry (not prom-client's global one), so
 * each server instance and each test starts from zero.
 *
 * Every label has a bounded set of values: route patterns (`/invoices/:accessKey`, never the raw
 * path), a fixed list of methods, rule ids from the code. A client cannot create new time series by
 * sending odd URLs, which would otherwise grow memory without limit.
 */
export class ExtractorMetrics {
  readonly registry = new Registry();

  readonly httpRequestDuration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request duration, by method, route pattern and status code.',
    labelNames: ['method', 'route', 'status_code'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  readonly extractions = new Counter({
    name: 'nfe_extractions_total',
    help: 'Documents posted to /extract, by outcome (valid, invalid, unvalidated, parse_error).',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });

  readonly validationIssues = new Counter({
    name: 'nfe_validation_issues_total',
    help: 'Validation issues found by /extract, by rule id and severity.',
    labelNames: ['rule', 'severity'] as const,
    registers: [this.registry],
  });

  readonly saves = new Counter({
    name: 'nfe_store_saves_total',
    help: 'Invoice saves, by result: created (new access key), updated (resend), unavailable (database down).',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });

  constructor(options: { processMetrics?: boolean } = {}) {
    // CPU, memory, event-loop lag and garbage collection of this Node.js process.
    if (options.processMetrics ?? false) collectDefaultMetrics({ register: this.registry });
  }

  observeRequest(method: string | undefined, route: string, statusCode: number, seconds: number): void {
    const label = method !== undefined && KNOWN_METHODS.has(method) ? method : 'OTHER';
    this.httpRequestDuration.observe({ method: label, route, status_code: String(statusCode) }, seconds);
  }

  recordExtraction(result: ExtractionResult): void {
    if (!result.validation) {
      this.extractions.inc({ result: 'unvalidated' });
      return;
    }
    this.extractions.inc({ result: result.validation.valid ? 'valid' : 'invalid' });
    for (const issue of result.validation.issues) {
      this.validationIssues.inc({ rule: issue.rule, severity: issue.severity });
    }
  }

  recordParseError(): void {
    this.extractions.inc({ result: 'parse_error' });
  }

  recordSave(result: SaveResult): void {
    this.saves.inc({ result });
  }

  /** Text exposition format, served at `GET /metrics`. */
  render(): Promise<string> {
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }
}

/**
 * Route pattern for the `route` label and the request log. Paths the server does not know all map
 * to `unmatched`, so scanners probing random URLs do not add series.
 */
export function routePattern(path: string): string {
  if (path === '/health' || path === '/extract' || path === '/invoices' || path === '/metrics') return path;
  if (path.startsWith('/invoices/')) return '/invoices/:accessKey';
  return 'unmatched';
}
