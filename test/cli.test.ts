import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { runCli, type CliIO } from '../src/index.js';

const fixture = (name: string): string => new URL(`../fixtures/${name}.xml`, import.meta.url).pathname;

function fakeIO(files: Record<string, string> = {}, stdin = '') {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    readStdin: async () => stdin,
    readFile: async (path) => (path in files ? (files[path] as string) : readFile(path, 'utf8')),
  };
  return { io, out: () => out.join(''), err: () => err.join('') };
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
});
