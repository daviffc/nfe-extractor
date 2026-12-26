import type { ExtractionIssue } from './errors.js';
import type { ExtractionResult } from './extract.js';
import type { Severity } from './validation/index.js';

/** Result of processing one file of a batch. Exactly one of `extraction` and `error` is set. */
export interface FileOutcome {
  file: string;
  extraction?: ExtractionResult;
  error?: { message: string; issues: ExtractionIssue[] };
}

export type DocumentStatus = 'valid' | 'invalid' | 'failed' | 'duplicate';

export interface DocumentRow {
  file: string;
  status: DocumentStatus;
  accessKey: string | null;
  number: string | null;
  issuedAt: string | null;
  issuerCnpj: string | null;
  issuerName: string | null;
  invoiceTotal: number | null;
  errors: number;
  warnings: number;
}

/** One problem found in the batch: a failed rule, a parse error or a repeated access key. */
export interface ReportIssue {
  file: string;
  accessKey: string | null;
  /** Rule id, `parse-error` or `duplicate-access-key`. */
  rule: string;
  severity: Severity;
  path: string;
  message: string;
}

export type TotalDimension = 'cfop' | 'ncm' | 'issuer';

export interface TotalRow {
  dimension: TotalDimension;
  key: string;
  /** Issuer name for `issuer`; empty for CFOP and NCM. */
  label: string;
  /** Items for CFOP and NCM, invoices for issuer. */
  count: number;
  /** Sum of item gross values (vProd) for CFOP and NCM; sum of invoice totals (vNF) for issuer. */
  value: number;
}

export interface BatchReport {
  summary: {
    files: number;
    valid: number;
    invalid: number;
    failed: number;
    duplicates: number;
    /** Sum of vNF over the parsed, non-duplicate documents (valid and invalid). */
    invoiceTotal: number;
  };
  documents: DocumentRow[];
  totals: TotalRow[];
  issues: ReportIssue[];
}

/** Sums money in integer cents, so 0.1 + 0.2 stays 0.30 instead of 0.30000000000000004. */
class CentsAccumulator {
  private readonly groups = new Map<string, { label: string; count: number; cents: number }>();

  add(key: string, label: string, value: number): void {
    const group = this.groups.get(key) ?? { label, count: 0, cents: 0 };
    group.count += 1;
    group.cents += Math.round(value * 100);
    this.groups.set(key, group);
  }

  rows(dimension: TotalDimension): TotalRow[] {
    return [...this.groups.entries()]
      .map(([key, g]) => ({ dimension, key, label: g.label, count: g.count, value: g.cents / 100 }))
      .sort((a, b) => b.value - a.value || a.key.localeCompare(b.key));
  }
}

/**
 * Consolidate the outcomes of a batch into one report.
 *
 * A document whose access key already appeared earlier in the batch is marked `duplicate` and left
 * out of every total, so the same XML saved in two folders is not counted twice.
 */
export function buildBatchReport(outcomes: readonly FileOutcome[]): BatchReport {
  const byCfop = new CentsAccumulator();
  const byNcm = new CentsAccumulator();
  const byIssuer = new CentsAccumulator();
  const seen = new Map<string, string>();
  const documents: DocumentRow[] = [];
  const issues: ReportIssue[] = [];
  let totalCents = 0;

  for (const outcome of outcomes) {
    if (!outcome.extraction) {
      const error = outcome.error ?? { message: 'unknown error', issues: [] };
      documents.push(emptyRow(outcome.file, 'failed'));
      const details = error.issues.length > 0 ? error.issues : [{ path: '', message: error.message }];
      for (const d of details) {
        issues.push({ file: outcome.file, accessKey: null, rule: 'parse-error', severity: 'error', path: d.path, message: d.message });
      }
      continue;
    }

    const { invoice, validation } = outcome.extraction;
    const ruleIssues = validation?.issues ?? [];
    const row: DocumentRow = {
      file: outcome.file,
      status: validation === undefined || validation.valid ? 'valid' : 'invalid',
      accessKey: invoice.accessKey,
      number: invoice.number,
      issuedAt: invoice.issuedAt,
      issuerCnpj: invoice.issuer.cnpj,
      issuerName: invoice.issuer.name,
      invoiceTotal: invoice.totals.invoice,
      errors: ruleIssues.filter((i) => i.severity === 'error').length,
      warnings: ruleIssues.filter((i) => i.severity === 'warning').length,
    };

    const firstFile = seen.get(invoice.accessKey);
    if (firstFile !== undefined) {
      documents.push({ ...row, status: 'duplicate' });
      issues.push({
        file: outcome.file,
        accessKey: invoice.accessKey,
        rule: 'duplicate-access-key',
        severity: 'warning',
        path: 'accessKey',
        message: `same access key as ${firstFile}; left out of the totals`,
      });
      continue;
    }
    seen.set(invoice.accessKey, outcome.file);
    documents.push(row);

    for (const i of ruleIssues) {
      issues.push({ file: outcome.file, accessKey: invoice.accessKey, rule: i.rule, severity: i.severity, path: i.path, message: i.message });
    }
    totalCents += Math.round(invoice.totals.invoice * 100);
    byIssuer.add(invoice.issuer.cnpj, invoice.issuer.name, invoice.totals.invoice);
    for (const item of invoice.items) {
      byCfop.add(item.cfop, '', item.grossValue);
      byNcm.add(item.ncm, '', item.grossValue);
    }
  }

  const count = (status: DocumentStatus) => documents.filter((d) => d.status === status).length;
  return {
    summary: {
      files: outcomes.length,
      valid: count('valid'),
      invalid: count('invalid'),
      failed: count('failed'),
      duplicates: count('duplicate'),
      invoiceTotal: totalCents / 100,
    },
    documents,
    totals: [...byCfop.rows('cfop'), ...byNcm.rows('ncm'), ...byIssuer.rows('issuer')],
    issues,
  };
}

function emptyRow(file: string, status: DocumentStatus): DocumentRow {
  return {
    file,
    status,
    accessKey: null,
    number: null,
    issuedAt: null,
    issuerCnpj: null,
    issuerName: null,
    invoiceTotal: null,
    errors: 1,
    warnings: 0,
  };
}

// ---------------------------------------------------------------------------------------------
// CSV

type Cell = string | number | null;

/**
 * Quote a CSV cell (RFC 4180). Text that starts with `=`, `+`, `-`, `@`, tab or carriage return is
 * prefixed with `'`, so a spreadsheet does not run a name taken from an XML as a formula.
 */
export function csvCell(value: Cell): string {
  if (value === null) return '';
  if (typeof value === 'number') return value.toFixed(Number.isInteger(value) ? 0 : 2);
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function toCsv(header: string[], rows: Cell[][]): string {
  return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export function documentsCsv(report: BatchReport): string {
  return toCsv(
    ['file', 'status', 'access_key', 'number', 'issued_at', 'issuer_cnpj', 'issuer_name', 'invoice_total', 'errors', 'warnings'],
    report.documents.map((d) => [d.file, d.status, d.accessKey, d.number, d.issuedAt, d.issuerCnpj, d.issuerName, d.invoiceTotal, d.errors, d.warnings]),
  );
}

export function totalsCsv(report: BatchReport): string {
  return toCsv(
    ['dimension', 'key', 'label', 'count', 'value'],
    report.totals.map((t) => [t.dimension, t.key, t.label, t.count, t.value.toFixed(2)]),
  );
}

export function issuesCsv(report: BatchReport): string {
  return toCsv(
    ['file', 'access_key', 'rule', 'severity', 'path', 'message'],
    report.issues.map((i) => [i.file, i.accessKey, i.rule, i.severity, i.path, i.message]),
  );
}

// ---------------------------------------------------------------------------------------------
// Markdown

const brl = (value: number) => value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const md = (value: string) => value.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replaceAll(/\r?\n/g, ' ');

function table(header: string[], rows: string[][]): string {
  const lines = [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`];
  for (const r of rows) lines.push(`| ${r.map(md).join(' | ')} |`);
  return lines.join('\n');
}

export function reportMarkdown(report: BatchReport): string {
  const { summary } = report;
  const totals = (dimension: TotalDimension) => report.totals.filter((t) => t.dimension === dimension);
  const parts = [
    '# NF-e batch report',
    '',
    table(
      ['Files', 'Valid', 'Invalid', 'Failed to parse', 'Duplicates', 'Invoice total (BRL)'],
      [[summary.files, summary.valid, summary.invalid, summary.failed, summary.duplicates].map(String).concat(brl(summary.invoiceTotal))],
    ),
    '',
    'Totals exclude documents that failed to parse and repeated access keys. Invalid documents are included.',
    '',
    '## Totals by CFOP',
    '',
    table(['CFOP', 'Items', 'Gross value (BRL)'], totals('cfop').map((t) => [t.key, String(t.count), brl(t.value)])),
    '',
    '## Totals by NCM',
    '',
    table(['NCM', 'Items', 'Gross value (BRL)'], totals('ncm').map((t) => [t.key, String(t.count), brl(t.value)])),
    '',
    '## Totals by issuer',
    '',
    table(['CNPJ', 'Name', 'Invoices', 'Invoice total (BRL)'], totals('issuer').map((t) => [t.key, t.label, String(t.count), brl(t.value)])),
    '',
    '## Issues',
    '',
    report.issues.length === 0
      ? 'No issues found.'
      : table(['File', 'Rule', 'Severity', 'Path', 'Message'], report.issues.map((i) => [i.file, i.rule, i.severity, i.path, i.message])),
    '',
  ];
  return parts.join('\n');
}
