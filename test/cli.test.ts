import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXIT_PROVIDER, expandXmlPaths, FakePdfProvider, PdfProviderError, runCli, type CliIO } from '../src/index.js';

const fixture = (name: string): string => new URL(`../fixtures/${name}.xml`, import.meta.url).pathname;
const fixturesDir = fileURLToPath(new URL('../fixtures/', import.meta.url));
let emptyDir = '';

beforeAll(async () => {
  emptyDir = await mkdtemp(join(tmpdir(), 'nfe-empty-'));
  await writeFile(join(emptyDir, 'notes.txt'), 'not an invoice');
});

afterAll(async () => {
  await rm(emptyDir, { recursive: true, force: true });
});

function fakeIO(files: Record<string, string> = {}, stdin = '') {
  const out: string[] = [];
  const err: string[] = [];
  const written = new Map<string, string>();
  const io: CliIO = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    readStdin: async () => stdin,
    readFile: async (path) => (path in files ? (files[path] as string) : readFile(path, 'utf8')),
    expandPaths: async (paths) => {
      const expanded: string[] = [];
      for (const p of paths) expanded.push(...(p in files ? [p] : await expandXmlPaths([p])));
      return expanded;
    },
    writeFile: async (path, content) => {
      written.set(path, content);
    },
  };
  return { io, out: () => out.join(''), err: () => err.join(''), written };
}

describe('nfe-extract CLI', () => {
  it('prints the invoice and validation report and exits 0 for a valid document', async () => {
    const t = fakeIO();
    const code = await runCli([fixture('01-sale-internal-normal-regime')], t.io);
    expect(code).toBe(0);
    const result = JSON.parse(t.out());
    expect(result.invoice.accessKey).toHaveLength(44);
    expect(result.validation.valid).toBe(true);
  });

  it('exits 1 when a rule fails', async () => {
    const t = fakeIO();
    const code = await runCli([fixture('19-cfop-does-not-match-operation')], t.io);
    expect(code).toBe(1);
    expect(JSON.parse(t.out()).validation.issues[0].rule).toBe('cfop-operation');
  });

  it('skips the rules with --no-validate', async () => {
    const t = fakeIO();
    const code = await runCli(['--no-validate', fixture('19-cfop-does-not-match-operation')], t.io);
    expect(code).toBe(0);
    expect(JSON.parse(t.out()).validation).toBeUndefined();
  });

  it('applies a rules configuration file', async () => {
    const t = fakeIO({ 'rules.json': JSON.stringify({ rules: { 'cfop-operation': 'warning' } }) });
    const code = await runCli(['--rules', 'rules.json', fixture('19-cfop-does-not-match-operation')], t.io);
    expect(code).toBe(0);
    expect(JSON.parse(t.out()).validation.issues[0].severity).toBe('warning');
  });

  it('rejects an invalid rules configuration with exit code 2', async () => {
    const t = fakeIO({ 'rules.json': JSON.stringify({ rules: { 'not-a-rule': false } }) });
    expect(await runCli(['--rules', 'rules.json', fixture('01-sale-internal-normal-regime')], t.io)).toBe(2);
    expect(t.err()).toContain('invalid rules configuration');
  });

  it('processes several files and reports each one', async () => {
    const t = fakeIO();
    const code = await runCli(['--compact', fixture('01-sale-internal-normal-regime'), fixture('15-invalid-issuer-cnpj')], t.io);
    expect(code).toBe(1);
    const results = JSON.parse(t.out());
    expect(results.map((r: { validation: { valid: boolean } }) => r.validation.valid)).toEqual([true, false]);
    expect(t.out().trim().split('\n')).toHaveLength(1);
  });

  it('reads from stdin with "-"', async () => {
    const xml = await readFile(fixture('03-sale-simples-nacional'), 'utf8');
    const t = fakeIO({}, xml);
    expect(await runCli(['-'], t.io)).toBe(0);
    expect(JSON.parse(t.out()).invoice.issuer.taxRegime).toBe('simples_nacional');
  });

  it('reports parse errors with their XML path', async () => {
    const t = fakeIO({ 'broken.xml': '<NFe><infNFe versao="4.00"><ide/></infNFe></NFe>' });
    expect(await runCli(['broken.xml'], t.io)).toBe(1);
    expect(JSON.parse(t.out()).issues[0].path).toContain('ide');
  });

  it('reports missing files without crashing', async () => {
    const t = fakeIO();
    expect(await runCli(['does-not-exist.xml'], t.io)).toBe(1);
    expect(JSON.parse(t.out()).error).toContain('ENOENT');
  });

  it('prints usage and exits 2 without arguments or with unknown flags', async () => {
    expect(await runCli([], fakeIO().io)).toBe(2);
    expect(await runCli(['--bogus', 'x.xml'], fakeIO().io)).toBe(2);
    const help = fakeIO();
    expect(await runCli(['--help'], help.io)).toBe(0);
    expect(help.out()).toContain('Usage: nfe-extract');
  });

  it('keeps "parse" as the default command and accepts it explicitly', async () => {
    const implicit = fakeIO();
    const explicit = fakeIO();
    await runCli(['--compact', fixture('02-sale-interstate')], implicit.io);
    await runCli(['parse', '--compact', fixture('02-sale-interstate')], explicit.io);
    expect(explicit.out()).toBe(implicit.out());
  });

  it('parses every .xml file of a directory, recursively and in path order', async () => {
    const t = fakeIO();
    const code = await runCli(['parse', '--compact', fixturesDir], t.io);
    expect(code).toBe(1);
    const results = JSON.parse(t.out()) as { file: string }[];
    expect(results).toHaveLength(20);
    expect(results.map((r) => r.file)).toEqual([...results.map((r) => r.file)].sort());
    expect(results[0]?.file).toMatch(/01-sale-internal-normal-regime\.xml$/);
  });

  it('check prints one status per document and no invoice body', async () => {
    const t = fakeIO({ 'broken.xml': '<NFe/>' });
    const code = await runCli(['check', fixture('01-sale-internal-normal-regime'), fixture('16-invalid-recipient-cpf'), 'broken.xml'], t.io);
    expect(code).toBe(1);
    const results = JSON.parse(t.out()) as { status: string; invoice?: unknown; issues: { rule?: string }[] }[];
    expect(results.map((r) => r.status)).toEqual(['valid', 'invalid', 'failed']);
    expect(results[1]?.issues.map((i) => i.rule)).toContain('recipient-document');
    expect(results.every((r) => r.invoice === undefined)).toBe(true);
  });

  it('check exits 0 when every document passes', async () => {
    const t = fakeIO();
    expect(await runCli(['check', fixture('01-sale-internal-normal-regime'), fixture('05-export-sale')], t.io)).toBe(0);
  });

  it('report prints a Markdown summary of a directory by default', async () => {
    const t = fakeIO();
    expect(await runCli(['report', fixturesDir], t.io)).toBe(1);
    expect(t.out()).toContain('# NF-e batch report');
    expect(t.out()).toContain('## Totals by CFOP');
    expect(t.out()).toContain('| 20 | 14 | 6 | 0 | 0 |');
  });

  it('report --format json prints the report object', async () => {
    const t = fakeIO();
    await runCli(['report', '--format', 'json', fixture('01-sale-internal-normal-regime')], t.io);
    const report = JSON.parse(t.out());
    expect(report.summary).toMatchObject({ files: 1, valid: 1, invalid: 0, failed: 0, duplicates: 0 });
    expect(report.totals.some((r: { dimension: string }) => r.dimension === 'ncm')).toBe(true);
  });

  it('report --out writes the Markdown, JSON and CSV files and lists them', async () => {
    const t = fakeIO();
    expect(await runCli(['report', '--out', 'out', fixture('01-sale-internal-normal-regime')], t.io)).toBe(0);
    expect([...t.written.keys()].map((p) => p.replaceAll('\\', '/')).sort()).toEqual(
      ['out/documents.csv', 'out/issues.csv', 'out/report.json', 'out/report.md', 'out/totals.csv'],
    );
    const printed = JSON.parse(t.out());
    expect(printed.written).toHaveLength(5);
    expect(printed.summary.valid).toBe(1);
  });

  it('report exits 2 with a clear message when the output cannot be written', async () => {
    const t = fakeIO();
    t.io.writeFile = async () => {
      throw new Error('EACCES: permission denied');
    };
    expect(await runCli(['report', '--out', '/root/forbidden', fixture('01-sale-internal-normal-regime')], t.io)).toBe(2);
    expect(t.err()).toContain('could not write the report');
  });

  it('rejects options that do not belong to the command', async () => {
    const a = fakeIO();
    expect(await runCli(['check', '--no-validate', fixture('01-sale-internal-normal-regime')], a.io)).toBe(2);
    expect(a.err()).toContain('--no-validate only applies to "parse"');
    expect(await runCli(['parse', '--out', 'x', fixture('01-sale-internal-normal-regime')], fakeIO().io)).toBe(2);
    expect(await runCli(['report', '--format', 'xml', fixture('01-sale-internal-normal-regime')], fakeIO().io)).toBe(2);
  });

  it('exits 2 when a directory has no .xml files', async () => {
    const t = fakeIO();
    expect(await runCli(['report', emptyDir], t.io)).toBe(2);
    expect(t.err()).toContain('no .xml files found');
  });
});

describe('nfe-extract pdf', () => {
  const validAnswer = JSON.stringify(
    (JSON.parse(readFileSync(new URL('../fixtures/01-sale-internal-normal-regime.expected.json', import.meta.url), 'utf8')) as { invoice: unknown })
      .invoice,
  );
  const pdfBytes = new Uint8Array(Buffer.from('%PDF-1.4\n% fictitious\n%%EOF\n', 'latin1'));

  function pdfIO(provider: FakePdfProvider | undefined) {
    const t = fakeIO();
    const models: (string | undefined)[] = [];
    t.io.readBinaryFile = async () => pdfBytes;
    t.io.createPdfProvider = (model) => {
      models.push(model);
      return provider;
    };
    return { ...t, models };
  }

  it('prints the invoice with an llm source and exits 0 when the answer passes schema and rules', async () => {
    const t = pdfIO(new FakePdfProvider([validAnswer]));
    const code = await runCli(['pdf', '--model', 'gemini-test', 'danfe.pdf'], t.io);
    expect(code).toBe(0);
    const result = JSON.parse(t.out());
    expect(result.source).toEqual({ kind: 'llm', provider: 'fake', attempts: 1 });
    expect(result.validation.valid).toBe(true);
    expect(t.models).toEqual(['gemini-test']);
  });

  it('exits 2 with a clear message when no key is configured', async () => {
    const t = pdfIO(undefined);
    expect(await runCli(['pdf', 'danfe.pdf'], t.io)).toBe(2);
    expect(t.err()).toContain('GEMINI_API_KEY');
  });

  it('exits 1 and prints the issues when the model never produces a valid invoice', async () => {
    const t = pdfIO(new FakePdfProvider(['{}']));
    expect(await runCli(['pdf', 'danfe.pdf'], t.io)).toBe(1);
    const result = JSON.parse(t.out());
    expect(result.error).toContain('after 2 attempts');
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it('exits 3 when the provider fails, and says whether to try again', async () => {
    const t = pdfIO(new FakePdfProvider([new PdfProviderError('Gemini answered HTTP 429', { status: 429, retryable: true })]));
    expect(await runCli(['pdf', 'danfe.pdf'], t.io)).toBe(EXIT_PROVIDER);
    expect(t.err()).toContain('HTTP 429 (temporary: try again later)');
  });

  it.each([
    [['pdf', 'a.pdf', 'b.pdf'], 'exactly one PDF'],
    [['pdf', '-'], 'exactly one PDF'],
    [['parse', '--model', 'x', 'a.xml'], '--model only applies to "pdf"'],
  ])('rejects %j as a usage error', async (argv, message) => {
    const t = pdfIO(new FakePdfProvider([validAnswer]));
    expect(await runCli(argv, t.io)).toBe(2);
    expect(t.err()).toContain(message);
  });
});
