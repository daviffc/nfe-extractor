import type { Invoice } from '../schema.js';
import { UF_IBGE_CODES, accessKeyCheckDigit, isValidCnpj, isValidCpf } from './documents.js';

export type Severity = 'error' | 'warning';

export interface ValidationIssue {
  rule: RuleId;
  severity: Severity;
  /** Path in the normalized invoice JSON. */
  path: string;
  message: string;
}

export interface RuleContext {
  /** Accepted absolute difference, in BRL, when comparing monetary sums. */
  tolerance: number;
}

type Finding = Omit<ValidationIssue, 'rule' | 'severity'>;

export interface Rule {
  id: RuleId;
  description: string;
  defaultSeverity: Severity;
  check(invoice: Invoice, ctx: RuleContext): Finding[];
}

export const RULE_IDS = [
  'issuer-cnpj',
  'recipient-document',
  'access-key',
  'items-sum',
  'tax-sum',
  'invoice-total',
  'cfop-operation',
  'destination-state',
] as const;

export type RuleId = (typeof RULE_IDS)[number];

const cents = (value: number): number => Math.round(value * 100);
const brl = (valueInCents: number): string => (valueInCents / 100).toFixed(2);

function compareSum(path: string, label: string, expected: number, actualCents: number, ctx: RuleContext): Finding[] {
  const expectedCents = cents(expected);
  if (Math.abs(expectedCents - actualCents) <= cents(ctx.tolerance)) return [];
  return [
    {
      path,
      message: `${label}: declared ${brl(expectedCents)} but items add up to ${brl(actualCents)} (difference ${brl(expectedCents - actualCents)})`,
    },
  ];
}

const sumItems = (invoice: Invoice, pick: (item: Invoice['items'][number]) => number): number =>
  invoice.items.reduce((acc, item) => acc + cents(pick(item)), 0);

/** Expected first CFOP digit for each operation type and destination. */
const CFOP_PREFIX: Record<Invoice['operation']['type'], Record<Invoice['operation']['destination'], string>> = {
  inbound: { internal: '1', interstate: '2', foreign: '3' },
  outbound: { internal: '5', interstate: '6', foreign: '7' },
};

export const RULES: readonly Rule[] = [
  {
    id: 'issuer-cnpj',
    description: 'Issuer CNPJ has valid check digits',
    defaultSeverity: 'error',
    check: (invoice) =>
      isValidCnpj(invoice.issuer.cnpj) ? [] : [{ path: 'issuer.cnpj', message: `invalid CNPJ check digits: ${invoice.issuer.cnpj}` }],
  },
  {
    id: 'recipient-document',
    description: 'Recipient CNPJ or CPF has valid check digits',
    defaultSeverity: 'error',
    check: ({ recipient: { document } }) => {
      if (document.type === 'CNPJ' && !isValidCnpj(document.number)) {
        return [{ path: 'recipient.document.number', message: `invalid CNPJ check digits: ${document.number}` }];
      }
      if (document.type === 'CPF' && !isValidCpf(document.number)) {
        return [{ path: 'recipient.document.number', message: `invalid CPF check digits: ${document.number}` }];
      }
      return [];
    },
  },
  {
    id: 'access-key',
    description: 'Access key check digit and embedded fields match the invoice',
    defaultSeverity: 'error',
    check: (invoice) => {
      const key = invoice.accessKey;
      const findings: Finding[] = [];
      const expectedDv = accessKeyCheckDigit(key.slice(0, 43));
      if (Number(key[43]) !== expectedDv) {
        findings.push({ path: 'accessKey', message: `check digit is ${key[43]}, expected ${expectedDv}` });
      }
      const issued = invoice.issuedAt;
      const embedded: [string, string | undefined, string][] = [
        ['state code', UF_IBGE_CODES[invoice.issuer.address.uf], key.slice(0, 2)],
        ['year/month', `${issued.slice(2, 4)}${issued.slice(5, 7)}`, key.slice(2, 6)],
        ['issuer CNPJ', invoice.issuer.cnpj, key.slice(6, 20)],
        ['model', invoice.model, key.slice(20, 22)],
        ['series', invoice.series.padStart(3, '0'), key.slice(22, 25)],
        ['number', invoice.number.padStart(9, '0'), key.slice(25, 34)],
        ['numeric code', invoice.numericCode, key.slice(35, 43)],
      ];
      for (const [label, expected, actual] of embedded) {
        if (expected !== actual) {
          findings.push({ path: 'accessKey', message: `${label} in key is ${actual}, invoice says ${expected ?? 'unknown'}` });
        }
      }
      return findings;
    },
  },
  {
    id: 'items-sum',
    description: 'Item values add up to the declared product, discount, freight, insurance and other totals',
    defaultSeverity: 'error',
    check: (invoice, ctx) => [
      ...compareSum('totals.products', 'products', invoice.totals.products, sumItems(invoice, (i) => i.grossValue), ctx),
      ...compareSum('totals.discount', 'discount', invoice.totals.discount, sumItems(invoice, (i) => i.discount), ctx),
      ...compareSum('totals.freight', 'freight', invoice.totals.freight, sumItems(invoice, (i) => i.freight), ctx),
      ...compareSum('totals.insurance', 'insurance', invoice.totals.insurance, sumItems(invoice, (i) => i.insurance), ctx),
      ...compareSum('totals.otherCosts', 'other costs', invoice.totals.otherCosts, sumItems(invoice, (i) => i.otherCosts), ctx),
    ],
  },
  {
    id: 'tax-sum',
    description: 'Item taxes add up to the declared ICMS, IPI, PIS and COFINS totals',
    defaultSeverity: 'error',
    check: (invoice, ctx) => [
      ...compareSum('totals.icmsBase', 'ICMS base', invoice.totals.icmsBase, sumItems(invoice, (i) => i.taxes.icms.base), ctx),
      ...compareSum('totals.icms', 'ICMS', invoice.totals.icms, sumItems(invoice, (i) => i.taxes.icms.amount), ctx),
      ...compareSum('totals.ipi', 'IPI', invoice.totals.ipi, sumItems(invoice, (i) => i.taxes.ipi), ctx),
      ...compareSum('totals.pis', 'PIS', invoice.totals.pis, sumItems(invoice, (i) => i.taxes.pis.amount), ctx),
      ...compareSum('totals.cofins', 'COFINS', invoice.totals.cofins, sumItems(invoice, (i) => i.taxes.cofins.amount), ctx),
    ],
  },
  {
    id: 'invoice-total',
    description: 'Invoice total (vNF) matches products - discounts + taxes and costs added to the total',
    defaultSeverity: 'error',
    check: ({ totals: t }, ctx) => {
      const computed =
        cents(t.products) -
        cents(t.discount) -
        cents(t.icmsExempted) +
        cents(t.icmsSt) +
        cents(t.fcpSt) +
        cents(t.freight) +
        cents(t.insurance) +
        cents(t.otherCosts) +
        cents(t.importTax) +
        cents(t.ipi) +
        cents(t.ipiReturned);
      if (Math.abs(computed - cents(t.invoice)) <= cents(ctx.tolerance)) return [];
      return [{ path: 'totals.invoice', message: `invoice total is ${t.invoice.toFixed(2)} but its components add up to ${brl(computed)}` }];
    },
  },
  {
    id: 'cfop-operation',
    description: 'Each item CFOP matches the operation type (inbound/outbound) and destination',
    defaultSeverity: 'error',
    check: ({ operation, items }) => {
      const prefix = CFOP_PREFIX[operation.type][operation.destination];
      return items
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => !item.cfop.startsWith(prefix))
        .map(({ item, index }) => ({
          path: `items.${index}.cfop`,
          message: `CFOP ${item.cfop} does not match the operation (${operation.destination} ${operation.type}, expected ${prefix}xxx)`,
        }));
    },
  },
  {
    id: 'destination-state',
    description: 'Declared destination (internal/interstate/foreign) matches issuer and recipient states',
    defaultSeverity: 'warning',
    check: ({ operation, issuer, recipient }) => {
      const destUf = recipient.address?.uf;
      if (destUf === undefined) return [];
      const sameState = destUf === issuer.address.uf;
      const foreign = destUf === 'EX' || recipient.document.type === 'FOREIGN';
      const actual = foreign ? 'foreign' : sameState ? 'internal' : 'interstate';
      if (actual === operation.destination) return [];
      return [
        {
          path: 'operation.destination',
          message: `operation declared as ${operation.destination}, but issuer is in ${issuer.address.uf} and recipient in ${destUf} (${actual})`,
        },
      ];
    },
  },
];
