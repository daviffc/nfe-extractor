import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildBatchReport,
  csvCell,
  documentsCsv,
  extract,
  issuesCsv,
  reportMarkdown,
  totalsCsv,
  type FileOutcome,
} from '../src/index.js';

const dir = fileURLToPath(new URL('../fixtures/', import.meta.url));

interface Expected {
  validation: { valid: boolean };
  invoice: { accessKey: string; totals: { invoice: number }; items: { cfop: string; ncm: string; grossValue: number }[] };
}

async function loadFixtures(): Promise<{ outcomes: FileOutcome[]; expected: Expected[] }> {
  const names = (await readdir(dir)).filter((n) => n.endsWith('.xml')).sort();
  const outcomes: FileOutcome[] = [];
  const expected: Expected[] = [];
  for (const name of names) {
    outcomes.push({ file: name, extraction: extract(await readFile(dir + name, 'utf8')) });
    expected.push(JSON.parse(await readFile(dir + name.replace(/\.xml$/, '.expected.json'), 'utf8')) as Expected);
  }
  return { outcomes, expected };
}

/** Independent sum in cents over the expected JSON written by the fixture generator. */
function sumBy(expected: Expected[], key: 'cfop' | 'ncm'): Map<string, number> {
  const sums = new Map<string, number>();
  for (const e of expected) {
    for (const item of e.invoice.items) sums.set(item[key], (sums.get(item[key]) ?? 0) + Math.round(item.grossValue * 100));
  }
  return sums;
}

describe('buildBatchReport', () => {
  it('counts valid and invalid fixtures and matches totals computed from the expected JSON', async () => {
    const { outcomes, expected } = await loadFixtures();
    const report = buildBatchReport(outcomes);

    expect(report.summary.files).toBe(20);
    expect(report.summary.valid).toBe(expected.filter((e) => e.validation.valid).length);
    expect(report.summary.invalid).toBe(expected.filter((e) => !e.validation.valid).length);
    expect(report.summary.failed).toBe(0);
    const totalCents = expected.reduce((sum, e) => sum + Math.round(e.invoice.totals.invoice * 100), 0);
    expect(Math.round(report.summary.invoiceTotal * 100)).toBe(totalCents);

    for (const key of ['cfop', 'ncm'] as const) {
      const rows = report.totals.filter((t) => t.dimension === key);
      expect(new Map(rows.map((r) => [r.key, Math.round(r.value * 100)]))).toEqual(sumBy(expected, key));
    }
  });

  it('sorts each dimension by value, largest first', async () => {
    const { outcomes } = await loadFixtures();
    const issuers = buildBatchReport(outcomes).totals.filter((t) => t.dimension === 'issuer');
    expect(issuers.length).toBeGreaterThan(1);
    expect(issuers.map((r) => r.value)).toEqual([...issuers.map((r) => r.value)].sort((a, b) => b - a));
    expect(issuers.every((r) => r.label.length > 0)).toBe(true);
  });

  it('lists every failed rule with the file and the reason', async () => {
    const { outcomes } = await loadFixtures();
    const report = buildBatchReport(outcomes);
    const cfop = report.issues.find((i) => i.rule === 'cfop-operation');
    expect(cfop?.file).toBe('19-cfop-does-not-match-operation.xml');
    expect(cfop?.message.length).toBeGreaterThan(0);
    expect(new Set(report.issues.map((i) => i.file)).size).toBe(report.summary.invalid);
  });

  it('marks a repeated access key as duplicate and leaves it out of the totals', async () => {
    const { outcomes } = await loadFixtures();
    const first = outcomes[0] as FileOutcome;
    const once = buildBatchReport([first]);
    const twice = buildBatchReport([first, { ...first, file: 'copy/of/first.xml' }]);

    expect(twice.summary).toMatchObject({ files: 2, valid: 1, duplicates: 1 });
    expect(twice.summary.invoiceTotal).toBe(once.summary.invoiceTotal);
    expect(twice.totals).toEqual(once.totals);
    expect(twice.issues).toEqual([
      expect.objectContaining({ file: 'copy/of/first.xml', rule: 'duplicate-access-key', severity: 'warning' }),
    ]);
  });

  it('reports files that could not be parsed, one issue per parser finding', () => {
    const report = buildBatchReport([
      { file: 'a.xml', error: { message: 'bad', issues: [{ path: 'NFe.infNFe.ide', message: 'missing' }, { path: 'NFe.infNFe.emit', message: 'missing' }] } },
      { file: 'b.xml', error: { message: 'ENOENT: no such file', issues: [] } },
    ]);
    expect(report.summary).toMatchObject({ files: 2, failed: 2, valid: 0, invoiceTotal: 0 });
    expect(report.issues.map((i) => [i.file, i.rule, i.path])).toEqual([
      ['a.xml', 'parse-error', 'NFe.infNFe.ide'],
      ['a.xml', 'parse-error', 'NFe.infNFe.emit'],
      ['b.xml', 'parse-error', ''],
    ]);
  });

  it('keeps money exact when adding many cents', async () => {
    const { outcomes } = await loadFixtures();
    const base = (outcomes[0] as FileOutcome).extraction;
    if (!base) throw new Error('fixture 01 should parse');
    const copies: FileOutcome[] = Array.from({ length: 10 }, (_, n) => ({
      file: `copy-${n}.xml`,
      extraction: {
        ...base,
        invoice: { ...base.invoice, accessKey: String(n).padStart(44, '0'), totals: { ...base.invoice.totals, invoice: 0.1 } },
      },
    }));
    // Adding 0.1 ten times as floating point gives 0.9999999999999999.
    expect(buildBatchReport(copies).summary.invoiceTotal).toBe(1);
  });
});

describe('CSV output', () => {
  it('quotes commas, quotes and line breaks (RFC 4180)', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(3)).toBe('3');
    expect(csvCell(1234.5)).toBe('1234.50');
  });

  it('neutralizes text that a spreadsheet would run as a formula', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-2')).toBe("'-2");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
  });

  it('writes one header and one row per document, total and issue', async () => {
    const { outcomes } = await loadFixtures();
    const report = buildBatchReport(outcomes);
    const lines = (csv: string) => csv.trimEnd().split('\r\n');

    expect(lines(documentsCsv(report))[0]).toBe('file,status,access_key,number,issued_at,issuer_cnpj,issuer_name,invoice_total,errors,warnings');
    expect(lines(documentsCsv(report))).toHaveLength(21);
    expect(lines(totalsCsv(report))).toHaveLength(report.totals.length + 1);
    expect(lines(issuesCsv(report))).toHaveLength(report.issues.length + 1);
    expect(lines(totalsCsv(report))[1]).toMatch(/^cfop,\d{4},,\d+,\d+\.\d{2}$/);
  });
});

describe('Markdown output', () => {
  it('has the summary, the three totals tables and the issues', async () => {
    const { outcomes } = await loadFixtures();
    const text = reportMarkdown(buildBatchReport(outcomes));
    for (const heading of ['# NF-e batch report', '## Totals by CFOP', '## Totals by NCM', '## Totals by issuer', '## Issues']) {
      expect(text).toContain(heading);
    }
    expect(text).toContain('19-cfop-does-not-match-operation.xml');
  });

  it('escapes pipes so a name cannot break the table', () => {
    const text = reportMarkdown(buildBatchReport([{ file: 'a|b.xml', error: { message: 'x | y', issues: [] } }]));
    expect(text).toContain('a\\|b.xml');
    expect(text).toContain('x \\| y');
  });

  it('says so when there are no issues', async () => {
    const { outcomes } = await loadFixtures();
    expect(reportMarkdown(buildBatchReport(outcomes.slice(0, 1)))).toContain('No issues found.');
  });
});
