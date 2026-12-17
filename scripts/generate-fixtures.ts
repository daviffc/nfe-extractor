/**
 * Generates the fictitious NF-e fixtures in `fixtures/`.
 *
 * Every company, document number and value here is INVENTED. The generator is
 * intentionally independent from `src/`: it builds each XML and its expected
 * JSON from the same spec, so the fixture test checks the parser against an
 * independent source of truth instead of against itself.
 *
 * Usage: node scripts/generate-fixtures.ts
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const OUT_DIR = join(import.meta.dirname, '..', 'fixtures');

// ---------------------------------------------------------------- identifiers

function mod11(digits: number[], weights: number[]): number {
  const rest = digits.reduce((acc, d, i) => acc + d * (weights[i] ?? 0), 0) % 11;
  return rest < 2 ? 0 : 11 - rest;
}

function cnpj(base12: string): string {
  const d = [...base12].map(Number);
  const w1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  d.push(mod11(d, w1));
  d.push(mod11(d, [6, ...w1]));
  return d.join('');
}

function cpf(base9: string): string {
  const d = [...base9].map(Number);
  for (const len of [9, 10]) {
    const sum = d.slice(0, len).reduce((acc, digit, i) => acc + digit * (len + 1 - i), 0);
    const rest = (sum * 10) % 11;
    d.push(rest === 10 ? 0 : rest);
  }
  return d.join('');
}

function keyDigit(first43: string): number {
  let sum = 0;
  let weight = 2;
  for (let i = first43.length - 1; i >= 0; i--) {
    sum += Number(first43[i]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
}

const UF_CODES: Record<string, string> = { SC: '42', SP: '35', PR: '41', MG: '31', RS: '43' };

// ---------------------------------------------------------------- spec types

interface Place {
  street: string;
  number: string;
  district: string;
  cityCode: string;
  city: string;
  uf: string;
  zipCode?: string;
}

interface Company {
  cnpj: string;
  name: string;
  tradeName?: string;
  ie: string;
  crt: '1' | '3';
  place: Place;
}

interface Recipient {
  doc: { type: 'CNPJ' | 'CPF' | 'FOREIGN'; number: string };
  name: string;
  indIEDest: '1' | '2' | '9';
  ie?: string;
  place: Place;
  foreign?: boolean;
}

type IcmsKind = 'normal' | 'simples' | 'export';

interface ItemSpec {
  code: string;
  description: string;
  ncm: string;
  cfop: string;
  unit: string;
  qty: number;
  unitPrice: number;
  discount?: number;
  freight?: number;
  ipiRate?: number;
  gtin?: string;
  cest?: string;
}

interface FixtureSpec {
  slug: string;
  summary: string;
  issuer: Company;
  recipient: Recipient;
  natOp: string;
  tpNF: '0' | '1';
  idDest: '1' | '2' | '3';
  finNFe: '1' | '4';
  number: number;
  series?: number;
  issuedAt: string;
  icmsKind: IcmsKind;
  icmsRate?: number;
  items: ItemSpec[];
  wrapInProc?: boolean;
  /** Deliberate inconsistencies, and the rules expected to catch them. */
  tamper?: {
    issuerCnpj?: string;
    recipientDoc?: string;
    productsDelta?: number;
    invoiceDelta?: number;
    keyDigit?: number;
  };
  expectedFailedRules?: string[];
}

// ---------------------------------------------------------------- companies

const place = (street: string, number: string, district: string, cityCode: string, city: string, uf: string, zipCode: string): Place => ({
  street,
  number,
  district,
  cityCode,
  city,
  uf,
  zipCode,
});

const SC_INDUSTRY: Company = {
  cnpj: cnpj('112223330001'),
  name: 'Ficticia Pecas Industriais Ltda',
  tradeName: 'Ficticia Pecas',
  ie: '000000001',
  crt: '3',
  place: place('Rua das Amostras', '100', 'Centro', '4209102', 'Joinville', 'SC', '89201000'),
};
const SC_SIMPLES: Company = {
  cnpj: cnpj('778889990001'),
  name: 'Loja Exemplo de Ferramentas ME',
  tradeName: 'Exemplo Ferramentas',
  ie: '000000002',
  crt: '1',
  place: place('Rua do Teste', '42', 'Velha', '4202404', 'Blumenau', 'SC', '89036000'),
};
const SP_INDUSTRY: Company = {
  cnpj: cnpj('102030400001'),
  name: 'Modelo Compressores Imaginarios S.A.',
  ie: '000000003',
  crt: '3',
  place: place('Avenida Hipotetica', '1500', 'Distrito Industrial', '3550308', 'Sao Paulo', 'SP', '01000000'),
};

const R_SC: Recipient = {
  doc: { type: 'CNPJ', number: cnpj('445556660001') },
  name: 'Exemplo Distribuidora Ficticia S.A.',
  indIEDest: '1',
  ie: '000000011',
  place: place('Avenida do Teste', '2000', 'Distrito Industrial', '4205407', 'Florianopolis', 'SC', '88000000'),
};
const R_PR: Recipient = {
  doc: { type: 'CNPJ', number: cnpj('506070800001') },
  name: 'Comercial Inventada do Parana Ltda',
  indIEDest: '1',
  ie: '000000012',
  place: place('Rua Imaginaria', '77', 'Centro', '4106902', 'Curitiba', 'PR', '80000000'),
};
const R_MG: Recipient = {
  doc: { type: 'CNPJ', number: cnpj('908070600001') },
  name: 'Oficina Modelo Mineira Ltda',
  indIEDest: '1',
  ie: '000000013',
  place: place('Rua Exemplar', '310', 'Funcionarios', '3106200', 'Belo Horizonte', 'MG', '30000000'),
};
const R_CONSUMER: Recipient = {
  doc: { type: 'CPF', number: cpf('123456789') },
  name: 'Fulano de Tal Ficticio',
  indIEDest: '9',
  place: place('Rua dos Exemplos', '9', 'Bairro Teste', '4209102', 'Joinville', 'SC', '89202000'),
};
const R_FOREIGN: Recipient = {
  doc: { type: 'FOREIGN', number: 'FIC-EXPORT-001' },
  name: 'Imaginary Imports LLC',
  indIEDest: '9',
  place: { street: 'Example Street', number: '1', district: 'Downtown', cityCode: '9999999', city: 'EXTERIOR', uf: 'EX' },
  foreign: true,
};
// Used as the counterparty on inbound documents issued by the receiving company.
const R_SUPPLIER_RS: Recipient = {
  doc: { type: 'CNPJ', number: cnpj('135792460001') },
  name: 'Fornecedor Ficticio Gaucho Ltda',
  indIEDest: '1',
  ie: '000000014',
  place: place('Rua Suposta', '500', 'Navegantes', '4314902', 'Porto Alegre', 'RS', '90000000'),
};
const R_SUPPLIER_SC: Recipient = {
  doc: { type: 'CNPJ', number: cnpj('246813570001') },
  name: 'Fornecedor Exemplo Catarinense Ltda',
  indIEDest: '1',
  ie: '000000015',
  place: place('Rua Presumida', '15', 'Itaum', '4209102', 'Joinville', 'SC', '89210000'),
};

// ---------------------------------------------------------------- items

const FILTER: ItemSpec = { code: 'FIC-001', description: 'Filtro de ar ficticio', ncm: '84213990', cfop: '', unit: 'UN', qty: 10, unitPrice: 25 };
const BELT: ItemSpec = { code: 'FIC-002', description: 'Correia dentada ficticia', ncm: '40103900', cfop: '', unit: 'UN', qty: 2, unitPrice: 80.5 };
const OIL: ItemSpec = { code: 'FIC-003', description: 'Oleo lubrificante exemplo 1L', ncm: '27101932', cfop: '', unit: 'L', qty: 24, unitPrice: 31.9 };
const VALVE: ItemSpec = { code: 'FIC-004', description: 'Valvula de alivio imaginaria', ncm: '84814000', cfop: '', unit: 'UN', qty: 3, unitPrice: 412.37 };
const COMPRESSOR: ItemSpec = { code: 'FIC-100', description: 'Compressor de ar modelo ficticio 10 pes', ncm: '84148019', cfop: '', unit: 'UN', qty: 1, unitPrice: 6890 };
const WRENCH: ItemSpec = { code: 'FIC-200', description: 'Jogo de chaves exemplo 12 pecas', ncm: '82041100', cfop: '', unit: 'JG', qty: 5, unitPrice: 59.99 };
const GLOVES: ItemSpec = { code: 'FIC-201', description: 'Luva de protecao ficticia', ncm: '61161000', cfop: '', unit: 'PAR', qty: 12.5, unitPrice: 7.2 };

const withCfop = (item: ItemSpec, cfop: string, extra: Partial<ItemSpec> = {}): ItemSpec => ({ ...item, cfop, ...extra });

// ---------------------------------------------------------------- fixtures

const SPECS: FixtureSpec[] = [
  {
    slug: '01-sale-internal-normal-regime',
    summary: 'Internal sale (SC to SC), normal tax regime, ICMS 17%',
    issuer: SC_INDUSTRY, recipient: R_SC, natOp: 'Venda de mercadoria', tpNF: '1', idDest: '1', finNFe: '1',
    number: 1001, issuedAt: '2026-11-03T09:15:00-03:00', icmsKind: 'normal', icmsRate: 17,
    items: [withCfop(FILTER, '5102'), withCfop(BELT, '5102', { discount: 11 })],
  },
  {
    slug: '02-sale-interstate',
    summary: 'Interstate sale (SC to PR), ICMS 12%',
    issuer: SC_INDUSTRY, recipient: R_PR, natOp: 'Venda de mercadoria', tpNF: '1', idDest: '2', finNFe: '1',
    number: 1002, issuedAt: '2026-11-04T14:02:00-03:00', icmsKind: 'normal', icmsRate: 12,
    items: [withCfop(VALVE, '6102'), withCfop(OIL, '6102')],
  },
  {
    slug: '03-sale-simples-nacional',
    summary: 'Internal sale by a Simples Nacional company (CSOSN 102)',
    issuer: SC_SIMPLES, recipient: R_SC, natOp: 'Venda de mercadoria', tpNF: '1', idDest: '1', finNFe: '1',
    number: 301, issuedAt: '2026-11-05T11:20:00-03:00', icmsKind: 'simples',
    items: [withCfop(WRENCH, '5102'), withCfop(GLOVES, '5102')],
  },
  {
    slug: '04-sale-to-consumer-cpf',
    summary: 'Sale to an individual consumer identified by CPF',
    issuer: SC_SIMPLES, recipient: R_CONSUMER, natOp: 'Venda a consumidor final', tpNF: '1', idDest: '1', finNFe: '1',
    number: 302, issuedAt: '2026-11-06T16:45:00-03:00', icmsKind: 'simples',
    items: [withCfop(WRENCH, '5102', { qty: 1 })],
  },
  {
    slug: '05-export-sale',
    summary: 'Export sale to a foreign buyer, ICMS not levied (CST 41)',
    issuer: SP_INDUSTRY, recipient: R_FOREIGN, natOp: 'Venda para o exterior', tpNF: '1', idDest: '3', finNFe: '1',
    number: 5001, issuedAt: '2026-11-09T08:30:00-03:00', icmsKind: 'export',
    items: [withCfop(COMPRESSOR, '7101', { qty: 4 })],
  },
  {
    slug: '06-purchase-inbound-internal',
    summary: 'Inbound purchase document issued by the buyer (same state)',
    issuer: SC_INDUSTRY, recipient: R_SUPPLIER_SC, natOp: 'Compra para comercializacao', tpNF: '0', idDest: '1', finNFe: '1',
    number: 1003, issuedAt: '2026-11-10T10:00:00-03:00', icmsKind: 'normal', icmsRate: 17,
    items: [withCfop(OIL, '1102', { qty: 120 })],
  },
  {
    slug: '07-purchase-inbound-interstate',
    summary: 'Inbound interstate purchase (supplier in RS)',
    issuer: SC_INDUSTRY, recipient: R_SUPPLIER_RS, natOp: 'Compra para industrializacao', tpNF: '0', idDest: '2', finNFe: '1',
    number: 1004, issuedAt: '2026-11-11T13:10:00-03:00', icmsKind: 'normal', icmsRate: 12,
    items: [withCfop(BELT, '2101', { qty: 40 }), withCfop(FILTER, '2101', { qty: 60 })],
  },
  {
    slug: '08-sale-with-freight-and-discount',
    summary: 'Sale with freight and discounts split across items',
    issuer: SC_INDUSTRY, recipient: R_SC, natOp: 'Venda de mercadoria', tpNF: '1', idDest: '1', finNFe: '1',
    number: 1005, issuedAt: '2026-11-12T09:40:00-03:00', icmsKind: 'normal', icmsRate: 17,
    items: [
      withCfop(VALVE, '5102', { discount: 37.11, freight: 25 }),
      withCfop(FILTER, '5102', { discount: 5, freight: 15.5 }),
      withCfop(OIL, '5102', { freight: 9.5 }),
    ],
  },
  {
    slug: '09-industrial-sale-with-ipi',
    summary: 'Sale of an industrialized product with IPI 5%',
    issuer: SP_INDUSTRY, recipient: R_MG, natOp: 'Venda de producao do estabelecimento', tpNF: '1', idDest: '2', finNFe: '1',
    number: 5002, issuedAt: '2026-11-13T15:25:00-03:00', icmsKind: 'normal', icmsRate: 12,
    items: [withCfop(COMPRESSOR, '6101', { ipiRate: 5 })],
  },
  {
    slug: '10-multi-item-ten-lines',
    summary: 'Internal sale with ten lines',
    issuer: SC_INDUSTRY, recipient: R_SC, natOp: 'Venda de mercadoria', tpNF: '1', idDest: '1', finNFe: '1',
    number: 1006, issuedAt: '2026-11-16T10:05:00-03:00', icmsKind: 'normal', icmsRate: 17,
    items: Array.from({ length: 10 }, (_, i) =>
      withCfop(
        { ...FILTER, code: `FIC-3${String(i).padStart(2, '0')}`, description: `Item de catalogo ficticio ${i + 1}` },
        '5102',
        { qty: i + 1, unitPrice: Math.round((9.99 + i * 3.33) * 100) / 100 },
      ),
    ),
  },
  {
    slug: '11-return-of-purchase',
    summary: 'Return of goods to the supplier (finNFe 4, CFOP 5202)',
    issuer: SC_INDUSTRY, recipient: R_SUPPLIER_SC, natOp: 'Devolucao de compra', tpNF: '1', idDest: '1', finNFe: '4',
    number: 1007, issuedAt: '2026-11-17T17:00:00-03:00', icmsKind: 'normal', icmsRate: 17,
    items: [withCfop(OIL, '5202', { qty: 6 })],
  },
  {
    slug: '12-interstate-ipi-and-freight',
    summary: 'Interstate industrial sale with IPI and freight',
    issuer: SP_INDUSTRY, recipient: R_PR, natOp: 'Venda de producao do estabelecimento', tpNF: '1', idDest: '2', finNFe: '1',
    number: 5003, issuedAt: '2026-11-18T08:50:00-03:00', icmsKind: 'normal', icmsRate: 12,
    items: [withCfop(COMPRESSOR, '6101', { qty: 2, ipiRate: 5, freight: 180 }), withCfop(VALVE, '6101', { ipiRate: 10, freight: 20 })],
  },
  {
    slug: '13-sale-with-gtin-and-cest',
    summary: 'Sale of items with GTIN and CEST codes',
    issuer: SC_SIMPLES, recipient: R_SC, natOp: 'Venda de mercadoria', tpNF: '1', idDest: '1', finNFe: '1',
    number: 303, issuedAt: '2026-11-19T12:12:00-03:00', icmsKind: 'simples',
    items: [withCfop(OIL, '5102', { gtin: '7890000000017', cest: '0600700' })],
  },
  {
    slug: '14-bare-nfe-without-protocol',
    summary: 'Unauthorized NF-e (bare <NFe> root, no protocol)',
    issuer: SC_INDUSTRY, recipient: R_SC, natOp: 'Venda de mercadoria', tpNF: '1', idDest: '1', finNFe: '1',
    number: 1008, issuedAt: '2026-11-20T09:00:00-03:00', icmsKind: 'normal', icmsRate: 17,
    items: [withCfop(BELT, '5102')], wrapInProc: false,
  },
  {
    slug: '15-invalid-issuer-cnpj',
    summary: 'INVALID: issuer CNPJ with wrong check digits',
    issuer: SC_INDUSTRY, recipient: R_SC, natOp: 'Venda de mercadoria', tpNF: '1', idDest: '1', finNFe: '1',
    number: 1009, issuedAt: '2026-11-23T10:30:00-03:00', icmsKind: 'normal', icmsRate: 17,
    items: [withCfop(FILTER, '5102')],
    tamper: { issuerCnpj: '11222333000199' }, expectedFailedRules: ['issuer-cnpj'],
  },
  {
    slug: '16-invalid-recipient-cpf',
    summary: 'INVALID: recipient CPF with wrong check digits',
    issuer: SC_SIMPLES, recipient: R_CONSUMER, natOp: 'Venda a consumidor final', tpNF: '1', idDest: '1', finNFe: '1',
    number: 304, issuedAt: '2026-11-24T18:20:00-03:00', icmsKind: 'simples',
    items: [withCfop(GLOVES, '5102', { qty: 2 })],
    tamper: { recipientDoc: '12345678900' }, expectedFailedRules: ['recipient-document'],
  },
  {
    slug: '17-items-do-not-match-products-total',
    summary: 'INVALID: declared product total is 10.00 above the sum of the items',
    issuer: SC_INDUSTRY, recipient: R_SC, natOp: 'Venda de mercadoria', tpNF: '1', idDest: '1', finNFe: '1',
    number: 1010, issuedAt: '2026-11-25T11:11:00-03:00', icmsKind: 'normal', icmsRate: 17,
    items: [withCfop(FILTER, '5102'), withCfop(OIL, '5102')],
    tamper: { productsDelta: 10, invoiceDelta: 10 }, expectedFailedRules: ['items-sum'],
  },
  {
    slug: '18-invoice-total-mismatch',
    summary: 'INVALID: vNF does not match products - discount + freight + IPI',
    issuer: SP_INDUSTRY, recipient: R_MG, natOp: 'Venda de producao do estabelecimento', tpNF: '1', idDest: '2', finNFe: '1',
    number: 5004, issuedAt: '2026-11-26T14:00:00-03:00', icmsKind: 'normal', icmsRate: 12,
    items: [withCfop(COMPRESSOR, '6101', { ipiRate: 5 })],
    tamper: { invoiceDelta: -344.5 }, expectedFailedRules: ['invoice-total'],
  },
  {
    slug: '19-cfop-does-not-match-operation',
    summary: 'INVALID: interstate sale using an internal CFOP (5102)',
    issuer: SC_INDUSTRY, recipient: R_PR, natOp: 'Venda de mercadoria', tpNF: '1', idDest: '2', finNFe: '1',
    number: 1011, issuedAt: '2026-11-27T09:45:00-03:00', icmsKind: 'normal', icmsRate: 12,
    items: [withCfop(VALVE, '6102'), withCfop(BELT, '5102')],
    expectedFailedRules: ['cfop-operation'],
  },
  {
    slug: '20-wrong-access-key-check-digit',
    summary: 'INVALID: access key with a wrong check digit',
    issuer: SC_INDUSTRY, recipient: R_SC, natOp: 'Venda de mercadoria', tpNF: '1', idDest: '1', finNFe: '1',
    number: 1012, issuedAt: '2026-11-30T16:30:00-03:00', icmsKind: 'normal', icmsRate: 17,
    items: [withCfop(BELT, '5102')],
    tamper: { keyDigit: 1 }, expectedFailedRules: ['access-key'],
  },
];

// ---------------------------------------------------------------- building

const toCents = (value: number): number => Math.round(value * 100);
const pct = (baseCents: number, rate: number): number => Math.round((baseCents * Math.round(rate * 100)) / 10000);
const money = (c: number): string => (c / 100).toFixed(2);
const fromCents = (c: number): number => c / 100;
const PIS_RATE = 1.65;
const COFINS_RATE = 7.6;

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const tag = (name: string, value: string | undefined): string => (value === undefined ? '' : `<${name}>${esc(value)}</${name}>`);

function addressXml(name: 'enderEmit' | 'enderDest', p: Place, foreign = false): string {
  return `<${name}>${tag('xLgr', p.street)}${tag('nro', p.number)}${tag('xBairro', p.district)}${tag('cMun', p.cityCode)}${tag('xMun', p.city)}${tag('UF', p.uf)}${tag('CEP', p.zipCode)}${
    name === 'enderEmit' ? '<cPais>1058</cPais><xPais>Brasil</xPais>' : foreign ? '<cPais>2496</cPais><xPais>Estados Unidos</xPais>' : ''
  }</${name}>`;
}

function addressJson(p: Place, country?: string): Record<string, unknown> {
  return {
    street: p.street,
    number: p.number,
    district: p.district,
    cityCode: p.cityCode,
    city: p.city,
    uf: p.uf,
    ...(p.zipCode ? { zipCode: p.zipCode } : {}),
    ...(country ? { countryCode: country } : {}),
  };
}

function build(spec: FixtureSpec): { xml: string; expected: unknown } {
  const series = String(spec.series ?? 1);
  const issuerCnpj = spec.tamper?.issuerCnpj ?? spec.issuer.cnpj;
  const recipientDoc = { ...spec.recipient.doc, number: spec.tamper?.recipientDoc ?? spec.recipient.doc.number };
  const cNF = String(10000000 + spec.number * 37).slice(-8);
  const uf = spec.issuer.place.uf;
  const yymm = `${spec.issuedAt.slice(2, 4)}${spec.issuedAt.slice(5, 7)}`;
  const first43 = `${UF_CODES[uf]}${yymm}${issuerCnpj}55${series.padStart(3, '0')}${String(spec.number).padStart(9, '0')}1${cNF}`;
  const dv = spec.tamper?.keyDigit ?? keyDigit(first43);
  const accessKey = `${first43}${dv}`;

  const totals = { vBC: 0, vICMS: 0, vProd: 0, vFrete: 0, vDesc: 0, vIPI: 0, vPIS: 0, vCOFINS: 0 };
  const itemsXml: string[] = [];
  const itemsJson: unknown[] = [];

  spec.items.forEach((item, index) => {
    const vProd = toCents(item.qty * item.unitPrice);
    const vDesc = toCents(item.discount ?? 0);
    const vFrete = toCents(item.freight ?? 0);
    const vIPI = item.ipiRate ? pct(vProd, item.ipiRate) : 0;
    const taxable = vProd - vDesc + vFrete;

    let icmsXml: string;
    let icmsJson: Record<string, unknown>;
    if (spec.icmsKind === 'simples') {
      icmsXml = '<ICMSSN102><orig>0</orig><CSOSN>102</CSOSN></ICMSSN102>';
      icmsJson = { group: 'ICMSSN102', origin: '0', csosn: '102', base: 0, rate: 0, amount: 0 };
    } else if (spec.icmsKind === 'export') {
      icmsXml = '<ICMS40><orig>0</orig><CST>41</CST></ICMS40>';
      icmsJson = { group: 'ICMS40', origin: '0', cst: '41', base: 0, rate: 0, amount: 0 };
    } else {
      const rate = spec.icmsRate ?? 0;
      const vICMS = pct(taxable, rate);
      totals.vBC += taxable;
      totals.vICMS += vICMS;
      icmsXml = `<ICMS00><orig>0</orig><CST>00</CST><modBC>3</modBC><vBC>${money(taxable)}</vBC><pICMS>${rate.toFixed(2)}</pICMS><vICMS>${money(vICMS)}</vICMS></ICMS00>`;
      icmsJson = { group: 'ICMS00', origin: '0', cst: '00', base: fromCents(taxable), rate, amount: fromCents(vICMS) };
    }

    let pisXml: string;
    let cofinsXml: string;
    let pisJson: Record<string, unknown>;
    let cofinsJson: Record<string, unknown>;
    if (spec.icmsKind === 'normal') {
      const base = vProd - vDesc;
      const vPIS = pct(base, PIS_RATE);
      const vCOFINS = pct(base, COFINS_RATE);
      totals.vPIS += vPIS;
      totals.vCOFINS += vCOFINS;
      pisXml = `<PISAliq><CST>01</CST><vBC>${money(base)}</vBC><pPIS>${PIS_RATE.toFixed(2)}</pPIS><vPIS>${money(vPIS)}</vPIS></PISAliq>`;
      cofinsXml = `<COFINSAliq><CST>01</CST><vBC>${money(base)}</vBC><pCOFINS>${COFINS_RATE.toFixed(2)}</pCOFINS><vCOFINS>${money(vCOFINS)}</vCOFINS></COFINSAliq>`;
      pisJson = { group: 'PISAliq', cst: '01', base: fromCents(base), rate: PIS_RATE, amount: fromCents(vPIS) };
      cofinsJson = { group: 'COFINSAliq', cst: '01', base: fromCents(base), rate: COFINS_RATE, amount: fromCents(vCOFINS) };
    } else if (spec.icmsKind === 'export') {
      pisXml = '<PISNT><CST>08</CST></PISNT>';
      cofinsXml = '<COFINSNT><CST>08</CST></COFINSNT>';
      pisJson = { group: 'PISNT', cst: '08', base: 0, rate: 0, amount: 0 };
      cofinsJson = { group: 'COFINSNT', cst: '08', base: 0, rate: 0, amount: 0 };
    } else {
      pisXml = '<PISOutr><CST>49</CST><vBC>0.00</vBC><pPIS>0.00</pPIS><vPIS>0.00</vPIS></PISOutr>';
      cofinsXml = '<COFINSOutr><CST>49</CST><vBC>0.00</vBC><pCOFINS>0.00</pCOFINS><vCOFINS>0.00</vCOFINS></COFINSOutr>';
      pisJson = { group: 'PISOutr', cst: '49', base: 0, rate: 0, amount: 0 };
      cofinsJson = { group: 'COFINSOutr', cst: '49', base: 0, rate: 0, amount: 0 };
    }

    const ipiXml = item.ipiRate
      ? `<IPI><cEnq>999</cEnq><IPITrib><CST>50</CST><vBC>${money(vProd)}</vBC><pIPI>${item.ipiRate.toFixed(2)}</pIPI><vIPI>${money(vIPI)}</vIPI></IPITrib></IPI>`
      : '';

    totals.vProd += vProd;
    totals.vDesc += vDesc;
    totals.vFrete += vFrete;
    totals.vIPI += vIPI;

    const gtin = item.gtin ?? 'SEM GTIN';
    itemsXml.push(
      `<det nItem="${index + 1}"><prod>${tag('cProd', item.code)}${tag('cEAN', gtin)}${tag('xProd', item.description)}${tag('NCM', item.ncm)}${tag('CEST', item.cest)}${tag('CFOP', item.cfop)}${tag('uCom', item.unit)}<qCom>${item.qty.toFixed(4)}</qCom><vUnCom>${item.unitPrice.toFixed(10)}</vUnCom><vProd>${money(vProd)}</vProd>${tag('cEANTrib', gtin)}${tag('uTrib', item.unit)}<qTrib>${item.qty.toFixed(4)}</qTrib><vUnTrib>${item.unitPrice.toFixed(10)}</vUnTrib>${vFrete ? `<vFrete>${money(vFrete)}</vFrete>` : ''}${vDesc ? `<vDesc>${money(vDesc)}</vDesc>` : ''}<indTot>1</indTot></prod><imposto><ICMS>${icmsXml}</ICMS>${ipiXml}<PIS>${pisXml}</PIS><COFINS>${cofinsXml}</COFINS></imposto></det>`,
    );
    itemsJson.push({
      number: index + 1,
      code: item.code,
      ...(item.gtin ? { gtin: item.gtin } : {}),
      description: item.description,
      ncm: item.ncm,
      ...(item.cest ? { cest: item.cest } : {}),
      cfop: item.cfop,
      unit: item.unit,
      quantity: item.qty,
      unitPrice: item.unitPrice,
      grossValue: fromCents(vProd),
      freight: fromCents(vFrete),
      insurance: 0,
      discount: fromCents(vDesc),
      otherCosts: 0,
      taxes: { icms: icmsJson, ipi: fromCents(vIPI), pis: pisJson, cofins: cofinsJson },
    });
  });

  const declaredProducts = totals.vProd + toCents(spec.tamper?.productsDelta ?? 0);
  const vNF = totals.vProd - totals.vDesc + totals.vFrete + totals.vIPI + toCents(spec.tamper?.invoiceDelta ?? 0);
  const infCpl = 'DADOS FICTICIOS - DOCUMENTO SEM VALOR FISCAL';

  const r = spec.recipient;
  const docTag = recipientDoc.type === 'FOREIGN' ? 'idEstrangeiro' : recipientDoc.type;
  const destXml = `<dest>${tag(docTag, recipientDoc.number)}${tag('xNome', r.name)}${addressXml('enderDest', r.place, r.foreign)}${tag('indIEDest', r.indIEDest)}${tag('IE', r.ie)}</dest>`;
  const i = spec.issuer;
  const emitXml = `<emit>${tag('CNPJ', issuerCnpj)}${tag('xNome', i.name)}${tag('xFant', i.tradeName)}${addressXml('enderEmit', i.place)}${tag('IE', i.ie)}${tag('CRT', i.crt)}</emit>`;
  const ideXml = `<ide><cUF>${UF_CODES[uf]}</cUF><cNF>${cNF}</cNF>${tag('natOp', spec.natOp)}<mod>55</mod><serie>${series}</serie><nNF>${spec.number}</nNF><dhEmi>${spec.issuedAt}</dhEmi><tpNF>${spec.tpNF}</tpNF><idDest>${spec.idDest}</idDest><cMunFG>${i.place.cityCode}</cMunFG><tpImp>1</tpImp><tpEmis>1</tpEmis><cDV>${dv}</cDV><tpAmb>2</tpAmb><finNFe>${spec.finNFe}</finNFe><indFinal>${r.doc.type === 'CPF' ? 1 : 0}</indFinal><indPres>1</indPres><procEmi>0</procEmi><verProc>fictitious-fixtures</verProc></ide>`;
  const totalXml = `<total><ICMSTot><vBC>${money(totals.vBC)}</vBC><vICMS>${money(totals.vICMS)}</vICMS><vICMSDeson>0.00</vICMSDeson><vFCP>0.00</vFCP><vBCST>0.00</vBCST><vST>0.00</vST><vFCPST>0.00</vFCPST><vFCPSTRet>0.00</vFCPSTRet><vProd>${money(declaredProducts)}</vProd><vFrete>${money(totals.vFrete)}</vFrete><vSeg>0.00</vSeg><vDesc>${money(totals.vDesc)}</vDesc><vII>0.00</vII><vIPI>${money(totals.vIPI)}</vIPI><vIPIDevol>0.00</vIPIDevol><vPIS>${money(totals.vPIS)}</vPIS><vCOFINS>${money(totals.vCOFINS)}</vCOFINS><vOutro>0.00</vOutro><vNF>${money(vNF)}</vNF></ICMSTot></total>`;
  const infNFe = `<infNFe Id="NFe${accessKey}" versao="4.00">${ideXml}${emitXml}${destXml}${itemsXml.join('')}${totalXml}<transp><modFrete>${totals.vFrete ? 0 : 9}</modFrete></transp><pag><detPag><tPag>15</tPag><vPag>${money(vNF)}</vPag></detPag></pag><infAdic><infCpl>${infCpl}</infCpl></infAdic></infNFe>`;
  const nfe = `<NFe xmlns="http://www.portalfiscal.inf.br/nfe">${infNFe}</NFe>`;
  const receivedAt = spec.issuedAt.replace(/:00-03:00$/, ':42-03:00');
  const protocolNumber = `9${String(spec.number).padStart(14, '0')}`;
  const wrap = spec.wrapInProc ?? true;
  const body = wrap
    ? `<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">${nfe}<protNFe versao="4.00"><infProt><tpAmb>2</tpAmb><verAplic>fictitious</verAplic><chNFe>${accessKey}</chNFe><dhRecbto>${receivedAt}</dhRecbto><nProt>${protocolNumber}</nProt><cStat>100</cStat><xMotivo>Autorizado o uso da NF-e</xMotivo></infProt></protNFe></nfeProc>`
    : nfe;

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<!-- FICTITIOUS DATA: generated by scripts/generate-fixtures.ts. Not a real invoice; companies, documents and values are invented. -->\n<!-- ${spec.summary} -->\n${body}\n`;

  const invoice = {
    accessKey,
    layoutVersion: '4.00',
    model: '55',
    series,
    number: String(spec.number),
    numericCode: cNF,
    issuedAt: spec.issuedAt,
    environment: 'homologation',
    operation: {
      nature: spec.natOp,
      type: spec.tpNF === '1' ? 'outbound' : 'inbound',
      destination: { '1': 'internal', '2': 'interstate', '3': 'foreign' }[spec.idDest],
      purpose: spec.finNFe === '4' ? 'return' : 'normal',
    },
    issuer: {
      cnpj: issuerCnpj,
      name: i.name,
      ...(i.tradeName ? { tradeName: i.tradeName } : {}),
      stateRegistration: i.ie,
      taxRegime: i.crt === '1' ? 'simples_nacional' : 'normal',
      address: addressJson(i.place, '1058'),
    },
    recipient: {
      document: recipientDoc,
      name: r.name,
      ...(r.ie ? { stateRegistration: r.ie } : {}),
      stateRegistrationIndicator: { '1': 'contributor', '2': 'exempt', '9': 'non_contributor' }[r.indIEDest],
      address: addressJson(r.place, r.foreign ? '2496' : undefined),
    },
    items: itemsJson,
    totals: {
      icmsBase: fromCents(totals.vBC),
      icms: fromCents(totals.vICMS),
      icmsExempted: 0,
      icmsStBase: 0,
      icmsSt: 0,
      fcp: 0,
      fcpSt: 0,
      products: fromCents(declaredProducts),
      freight: fromCents(totals.vFrete),
      insurance: 0,
      discount: fromCents(totals.vDesc),
      importTax: 0,
      ipi: fromCents(totals.vIPI),
      ipiReturned: 0,
      pis: fromCents(totals.vPIS),
      cofins: fromCents(totals.vCOFINS),
      otherCosts: 0,
      invoice: fromCents(vNF),
    },
    additionalInfo: infCpl,
    ...(wrap ? { protocol: { number: protocolNumber, status: '100', reason: 'Autorizado o uso da NF-e', receivedAt } } : {}),
  };

  const failedRules = spec.expectedFailedRules ?? [];
  return {
    xml,
    expected: {
      fictitious: true,
      summary: spec.summary,
      validation: { valid: failedRules.length === 0, failedRules },
      invoice,
    },
  };
}

mkdirSync(OUT_DIR, { recursive: true });
for (const file of readdirSync(OUT_DIR)) {
  if (file.endsWith('.xml') || file.endsWith('.expected.json')) rmSync(join(OUT_DIR, file));
}
for (const spec of SPECS) {
  const { xml, expected } = build(spec);
  writeFileSync(join(OUT_DIR, `${spec.slug}.xml`), xml);
  writeFileSync(join(OUT_DIR, `${spec.slug}.expected.json`), `${JSON.stringify(expected, null, 2)}\n`);
}
console.log(`wrote ${SPECS.length} fictitious fixtures to ${OUT_DIR}`);
