import type { ExtractionResult } from '../extract.js';
import {
  recipientDocument,
  toCents,
  type InvoiceStore,
  type InvoiceSummary,
  type ListQuery,
  type SaveOutcome,
  type StoredInvoice,
} from './store.js';

/**
 * In-process store with the same semantics as the PostgreSQL one. Used by tests
 * and handy for local experiments; data is lost when the process exits.
 */
export class MemoryInvoiceStore implements InvoiceStore {
  private readonly rows = new Map<string, StoredInvoice>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async save(result: ExtractionResult): Promise<SaveOutcome> {
    const { invoice } = result;
    const at = this.now().toISOString();
    const previous = this.rows.get(invoice.accessKey);
    const row: StoredInvoice = {
      accessKey: invoice.accessKey,
      issuerCnpj: invoice.issuer.cnpj,
      recipientDocument: recipientDocument(invoice),
      issuedAt: new Date(invoice.issuedAt).toISOString(),
      totalCents: toCents(invoice.totals.invoice),
      valid: result.validation?.valid ?? null,
      invoice: structuredClone(invoice),
      validation: result.validation ? structuredClone(result.validation) : null,
      receivedCount: (previous?.receivedCount ?? 0) + 1,
      firstReceivedAt: previous?.firstReceivedAt ?? at,
      lastReceivedAt: at,
    };
    this.rows.set(invoice.accessKey, row);
    return { created: previous === undefined, receivedCount: row.receivedCount };
  }

  async get(accessKey: string): Promise<StoredInvoice | null> {
    const row = this.rows.get(accessKey);
    return row ? structuredClone(row) : null;
  }

  async list(query: ListQuery): Promise<InvoiceSummary[]> {
    return [...this.rows.values()]
      .filter((row) => query.issuerCnpj === undefined || row.issuerCnpj === query.issuerCnpj)
      .sort((a, b) => b.issuedAt.localeCompare(a.issuedAt) || a.accessKey.localeCompare(b.accessKey))
      .slice(query.offset, query.offset + query.limit)
      .map(({ invoice: _invoice, validation: _validation, ...summary }) => summary);
  }

  async ping(): Promise<void> {}

  async close(): Promise<void> {}
}
