import type { ExtractionResult } from '../extract.js';
import type { Invoice } from '../schema.js';
import type { ValidationReport } from '../validation/index.js';

/** One stored invoice, as returned by `GET /invoices/:accessKey`. */
export interface StoredInvoice {
  accessKey: string;
  issuerCnpj: string;
  recipientDocument: string;
  issuedAt: string;
  totalCents: number;
  /** `null` when the invoice was stored with validation disabled. */
  valid: boolean | null;
  invoice: Invoice;
  validation: ValidationReport | null;
  /** How many times the same access key was received. */
  receivedCount: number;
  firstReceivedAt: string;
  lastReceivedAt: string;
}

/** Listing row: the stored invoice without the full documents. */
export type InvoiceSummary = Omit<StoredInvoice, 'invoice' | 'validation'>;

export interface ListQuery {
  issuerCnpj?: string;
  limit: number;
  offset: number;
}

export interface SaveOutcome {
  /** `false` when the access key was already stored and the row was updated instead. */
  created: boolean;
  receivedCount: number;
}

/**
 * Persistence port. The HTTP server depends on this interface only, so the
 * deterministic pipeline keeps working with no database at all.
 *
 * `save` is idempotent by access key: the same NF-e sent twice (a client retry,
 * a re-imported folder) ends up as one row whose `receivedCount` goes up.
 */
export interface InvoiceStore {
  save(result: ExtractionResult): Promise<SaveOutcome>;
  get(accessKey: string): Promise<StoredInvoice | null>;
  list(query: ListQuery): Promise<InvoiceSummary[]>;
  /** Throws when the backing store cannot be reached. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** Thrown by a store when the database cannot be reached or the write failed. */
export class StoreUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StoreUnavailableError';
  }
}

/** Invoice total in integer cents, so sums never drift with floating point. */
export function toCents(value: number): number {
  return Math.round(value * 100);
}

export function recipientDocument(invoice: Invoice): string {
  return `${invoice.recipient.document.type}:${invoice.recipient.document.number}`;
}
