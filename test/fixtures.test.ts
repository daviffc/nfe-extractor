import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseNfeXml, validateInvoice } from '../src/index.js';

/**
 * Walks every fictitious fixture in `fixtures/` and checks the parser output
 * and the validation verdict against the expected JSON produced by
 * `scripts/generate-fixtures.ts` (which does not use the parser).
 */

const dir = new URL('../fixtures/', import.meta.url);
const fixtures = readdirSync(dir)
  .filter((f) => f.endsWith('.xml'))
  .sort()
  .map((file) => ({
    name: file.replace(/\.xml$/, ''),
    xml: readFileSync(new URL(file, dir), 'utf8'),
    expected: JSON.parse(readFileSync(new URL(file.replace(/\.xml$/, '.expected.json'), dir), 'utf8')) as {
      fictitious: boolean;
      validation: { valid: boolean; failedRules: string[] };
      invoice: unknown;
    },
  }));

describe('fixtures', () => {
  it('has the full set of 20 fictitious fixtures', () => {
    expect(fixtures).toHaveLength(20);
    for (const f of fixtures) {
      expect(f.expected.fictitious).toBe(true);
      expect(f.xml).toContain('FICTITIOUS DATA');
    }
  });

  describe.each(fixtures)('$name', ({ xml, expected }) => {
    it('parses to the expected normalized invoice', () => {
      expect(parseNfeXml(xml)).toEqual(expected.invoice);
    });

    it('gets the expected validation verdict', () => {
      const report = validateInvoice(parseNfeXml(xml));
      expect(report.valid).toBe(expected.validation.valid);
      expect([...new Set(report.issues.map((i) => i.rule))].sort()).toEqual([...expected.validation.failedRules].sort());
    });
  });
});
