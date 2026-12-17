import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { RULE_IDS, parseNfeXml, validateInvoice, type Invoice } from '../src/index.js';

const sample = readFileSync(new URL('./data/sample-nfe.xml', import.meta.url), 'utf8');
const base = (): Invoice => structuredClone(parseNfeXml(sample));

const failedRules = (invoice: Invoice, options = {}) => validateInvoice(invoice, options).issues.map((i) => i.rule);

describe('validateInvoice', () => {
  it('passes every rule on a consistent invoice', () => {
    const report = validateInvoice(base());
    expect(report).toEqual({ valid: true, checkedRules: [...RULE_IDS], issues: [] });
  });

  it('flags an issuer CNPJ with wrong check digits', () => {
    const invoice = base();
    invoice.issuer.cnpj = '11222333000182';
    expect(failedRules(invoice)).toContain('issuer-cnpj');
  });

  it('flags an invalid recipient CPF', () => {
    const invoice = base();
    invoice.recipient.document = { type: 'CPF', number: '12345678900' };
    expect(failedRules(invoice)).toEqual(['recipient-document']);
  });

  it('flags an access key whose check digit or embedded number is wrong', () => {
    const invoice = base();
    invoice.number = '102';
    const report = validateInvoice(invoice);
    expect(report.valid).toBe(false);
    expect(report.issues).toEqual([
      expect.objectContaining({ rule: 'access-key', path: 'accessKey', message: 'number in key is 000000101, invoice says 000000102' }),
    ]);

    invoice.number = '101';
    invoice.accessKey = `${invoice.accessKey.slice(0, 43)}0`;
    expect(validateInvoice(invoice).issues[0]?.message).toBe('check digit is 0, expected 8');
  });

  it('flags items that do not add up to the declared products total', () => {
    const invoice = base();
    invoice.totals.products = 420;
    const report = validateInvoice(invoice, { rules: { 'invoice-total': false } });
    expect(report.issues).toEqual([
      {
        rule: 'items-sum',
        severity: 'error',
        path: 'totals.products',
        message: 'products: declared 420.00 but items add up to 411.00 (difference 9.00)',
      },
    ]);
  });

  it('accepts sums within the configured tolerance', () => {
    const invoice = base();
    invoice.totals.icms = 68.02;
    expect(failedRules(invoice)).toEqual(['tax-sum']);
    expect(failedRules(invoice, { tolerance: 0.05 })).toEqual([]);
  });

  it('avoids floating point false positives when summing cents', () => {
    const invoice = base();
    const [first, second] = invoice.items;
    if (!first || !second) throw new Error('fixture must have two items');
    first.grossValue = 0.1;
    second.grossValue = 0.2;
    invoice.totals.products = 0.3;
    expect(failedRules(invoice, { rules: { 'invoice-total': false } })).toEqual([]);
  });

  it('flags an invoice total that does not match its components', () => {
    const invoice = base();
    invoice.totals.invoice = 411;
    expect(validateInvoice(invoice).issues).toEqual([
      expect.objectContaining({
        rule: 'invoice-total',
        message: 'invoice total is 411.00 but its components add up to 400.00',
      }),
    ]);
  });

  it('includes freight, IPI and ST in the expected invoice total', () => {
    const invoice = base();
    invoice.totals.freight = 20;
    invoice.totals.ipi = 15.5;
    invoice.totals.icmsSt = 4.5;
    invoice.totals.invoice = 440;
    expect(failedRules(invoice, { rules: { 'items-sum': false, 'tax-sum': false } })).toEqual([]);
  });

  it('flags a CFOP that does not match the operation', () => {
    const invoice = base();
    const item = invoice.items[1];
    if (!item) throw new Error('fixture must have two items');
    item.cfop = '6102';
    expect(validateInvoice(invoice).issues).toEqual([
      {
        rule: 'cfop-operation',
        severity: 'error',
        path: 'items.1.cfop',
        message: 'CFOP 6102 does not match the operation (internal outbound, expected 5xxx)',
      },
    ]);
  });

  it('accepts inbound CFOPs on inbound operations', () => {
    const invoice = base();
    invoice.operation.type = 'inbound';
    for (const item of invoice.items) item.cfop = '1202';
    expect(failedRules(invoice)).toEqual([]);
  });

  it('warns when the declared destination does not match the states', () => {
    const invoice = base();
    if (!invoice.recipient.address) throw new Error('fixture must have a recipient address');
    invoice.recipient.address.uf = 'PR';
    const report = validateInvoice(invoice);
    expect(report.valid).toBe(true);
    expect(report.issues).toEqual([expect.objectContaining({ rule: 'destination-state', severity: 'warning' })]);
  });

  it('lets callers disable rules or change their severity', () => {
    const invoice = base();
    invoice.issuer.cnpj = '11222333000182';

    const disabled = validateInvoice(invoice, { rules: { 'issuer-cnpj': false, 'access-key': false } });
    expect(disabled.valid).toBe(true);
    expect(disabled.checkedRules).not.toContain('issuer-cnpj');

    const downgraded = validateInvoice(invoice, { rules: { 'issuer-cnpj': 'warning', 'access-key': 'warning' } });
    expect(downgraded.valid).toBe(true);
    expect(downgraded.issues.every((i) => i.severity === 'warning')).toBe(true);
  });

  it('rejects a negative tolerance', () => {
    expect(() => validateInvoice(base(), { tolerance: -1 })).toThrow(RangeError);
  });
});
