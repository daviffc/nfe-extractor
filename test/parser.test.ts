import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NfeParseError, parseNfeXml } from '../src/index.js';

const sample = readFileSync(new URL('./data/sample-nfe.xml', import.meta.url), 'utf8');

function expectParseError(xml: string, pathFragment: string): void {
  try {
    parseNfeXml(xml);
  } catch (error) {
    expect(error).toBeInstanceOf(NfeParseError);
    const issues = (error as NfeParseError).issues;
    expect(issues.some((i) => i.path.includes(pathFragment))).toBe(true);
    return;
  }
  throw new Error('expected parseNfeXml to throw');
}

describe('parseNfeXml', () => {
  it('extracts header, parties and protocol from an authorized nfeProc', () => {
    const invoice = parseNfeXml(sample);

    expect(invoice.accessKey).toBe('42261211222333000181550010000001011123456788');
    expect(invoice.layoutVersion).toBe('4.00');
    expect(invoice.model).toBe('55');
    expect(invoice.series).toBe('1');
    expect(invoice.number).toBe('101');
    expect(invoice.issuedAt).toBe('2026-12-10T10:30:00-03:00');
    expect(invoice.environment).toBe('homologation');
    expect(invoice.operation).toEqual({
      nature: 'Venda de mercadoria',
      type: 'outbound',
      destination: 'internal',
      purpose: 'normal',
    });
    expect(invoice.issuer.cnpj).toBe('11222333000181');
    expect(invoice.issuer.taxRegime).toBe('normal');
    expect(invoice.issuer.address.uf).toBe('SC');
    expect(invoice.recipient.document).toEqual({ type: 'CNPJ', number: '44555666000181' });
    expect(invoice.recipient.stateRegistrationIndicator).toBe('contributor');
    expect(invoice.protocol).toEqual({
      number: '000000000000001',
      status: '100',
      reason: 'Autorizado o uso da NF-e',
      receivedAt: '2026-12-10T10:31:02-03:00',
    });
  });

  it('extracts items with NCM, CFOP and per-item taxes', () => {
    const { items } = parseNfeXml(sample);

    expect(items).toHaveLength(2);
    expect(items[1]).toEqual({
      number: 2,
      code: 'FIC-002',
      description: 'Correia dentada ficticia',
      ncm: '40103900',
      cfop: '5102',
      unit: 'UN',
      quantity: 2,
      unitPrice: 80.5,
      grossValue: 161,
      freight: 0,
      insurance: 0,
      discount: 11,
      otherCosts: 0,
      taxes: {
        icms: { group: 'ICMS00', origin: '0', cst: '00', base: 150, rate: 17, amount: 25.5 },
        ipi: 0,
        pis: { group: 'PISAliq', cst: '01', base: 150, rate: 1.65, amount: 2.48 },
        cofins: { group: 'COFINSAliq', cst: '01', base: 150, rate: 7.6, amount: 11.4 },
      },
    });
    expect(items[0]?.gtin).toBeUndefined();
  });

  it('extracts the ICMSTot totals', () => {
    const { totals } = parseNfeXml(sample);
    expect(totals.products).toBe(411);
    expect(totals.discount).toBe(11);
    expect(totals.icmsBase).toBe(400);
    expect(totals.icms).toBe(68);
    expect(totals.pis).toBe(6.61);
    expect(totals.cofins).toBe(30.4);
    expect(totals.invoice).toBe(400);
  });

  it('accepts a bare <NFe> document without protocol', () => {
    const bare = sample
      .replace(/<nfeProc[^>]*>/, '')
      .replace(/<protNFe[\s\S]*<\/protNFe>/, '')
      .replace('</nfeProc>', '');
    const invoice = parseNfeXml(bare);
    expect(invoice.protocol).toBeUndefined();
    expect(invoice.items).toHaveLength(2);
  });

  it('is deterministic: the same XML always yields the same JSON', () => {
    expect(JSON.stringify(parseNfeXml(sample))).toBe(JSON.stringify(parseNfeXml(sample)));
  });

  it('rejects malformed XML', () => {
    expect(() => parseNfeXml('<nfeProc><NFe>')).toThrow(NfeParseError);
  });

  it('rejects documents that are not NF-e', () => {
    expectParseError('<invoice><total>10</total></invoice>', '$');
  });

  it('rejects other layout versions', () => {
    expectParseError(sample.replace('<infNFe Id="NFe42261211222333000181550010000001011123456788" versao="4.00">', '<infNFe Id="NFe1" versao="3.10">'), '@versao');
  });

  it('reports the XML path of a missing required tag', () => {
    expectParseError(sample.replace(/<NCM>84213990<\/NCM>/, ''), 'det[0].prod.NCM');
  });

  it('reports schema violations with the JSON path', () => {
    expectParseError(sample.replace('<NCM>84213990</NCM>', '<NCM>8421</NCM>'), 'items.0.ncm');
  });

  it('rejects non-decimal monetary values', () => {
    expectParseError(sample.replace('<vNF>400.00</vNF>', '<vNF>400,00</vNF>'), 'ICMSTot.vNF');
  });

  it('reads Simples Nacional ICMS groups (CSOSN) and non-taxed PIS/COFINS', () => {
    const xml = sample
      .replace('<CRT>3</CRT>', '<CRT>1</CRT>')
      .replace(
        /<ICMS00>\s*<orig>0<\/orig>\s*<CST>00<\/CST>\s*<modBC>3<\/modBC>\s*<vBC>250.00<\/vBC>\s*<pICMS>17.00<\/pICMS>\s*<vICMS>42.50<\/vICMS>\s*<\/ICMS00>/,
        '<ICMSSN102><orig>0</orig><CSOSN>102</CSOSN></ICMSSN102>',
      )
      .replace(/<PISAliq>\s*<CST>01<\/CST>\s*<vBC>250.00<\/vBC>\s*<pPIS>1.65<\/pPIS>\s*<vPIS>4.13<\/vPIS>\s*<\/PISAliq>/, '<PISNT><CST>07</CST></PISNT>');
    const invoice = parseNfeXml(xml);
    expect(invoice.issuer.taxRegime).toBe('simples_nacional');
    expect(invoice.items[0]?.taxes.icms).toEqual({ group: 'ICMSSN102', origin: '0', csosn: '102', base: 0, rate: 0, amount: 0 });
    expect(invoice.items[0]?.taxes.pis).toEqual({ group: 'PISNT', cst: '07', base: 0, rate: 0, amount: 0 });
  });
});
