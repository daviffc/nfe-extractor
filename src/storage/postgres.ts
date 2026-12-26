import pg from 'pg';
import type { ExtractionResult } from '../extract.js';
import type { Invoice } from '../schema.js';
import type { ValidationReport } from '../validation/index.js';
import {
  recipientDocument,
  StoreUnavailableError,
  toCents,
  type InvoiceStore,
  type InvoiceSummary,
  type ListQuery,
  type SaveOutcome,
  type StoredInvoice,
} from './store.js';

/** Arbitrary constant used as the advisory lock key while migrating. */
const MIGRATION_LOCK_KEY = 4_000_444;

/**
 * Schema, applied by `migrate()`. `IF NOT EXISTS` keeps it safe to run on every
 * start; the advisory lock keeps two instances starting at once from racing on it.
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS nfe_invoices (
  access_key         char(44)    PRIMARY KEY CHECK (access_key ~ '^[0-9]{44}$'),
  issuer_cnpj        char(14)    NOT NULL,
  recipient_document text        NOT NULL,
  issued_at          timestamptz NOT NULL,
  total_cents        bigint      NOT NULL CHECK (total_cents >= 0),
  valid              boolean,
  invoice            jsonb       NOT NULL,
  validation         jsonb,
  received_count     integer     NOT NULL DEFAULT 1 CHECK (received_count >= 1),
  first_received_at  timestamptz NOT NULL DEFAULT now(),
  last_received_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS nfe_invoices_issuer_issued_at_idx
  ON nfe_invoices (issuer_cnpj, issued_at DESC);
`;

const SUMMARY_COLUMNS = `access_key, issuer_cnpj, recipient_document, issued_at, total_cents, valid,
  received_count, first_received_at, last_received_at`;

interface SummaryRow {
  access_key: string;
  issuer_cnpj: string;
  recipient_document: string;
  issued_at: Date;
  total_cents: string;
  valid: boolean | null;
  received_count: number;
  first_received_at: Date;
  last_received_at: Date;
}

interface FullRow extends SummaryRow {
  invoice: Invoice;
  validation: ValidationReport | null;
}

function toSummary(row: SummaryRow): InvoiceSummary {
  return {
    accessKey: row.access_key,
    issuerCnpj: row.issuer_cnpj,
    recipientDocument: row.recipient_document,
    issuedAt: row.issued_at.toISOString(),
    // bigint comes back as a string; invoice totals stay far below 2^53 cents.
    totalCents: Number(row.total_cents),
    valid: row.valid,
    receivedCount: row.received_count,
    firstReceivedAt: row.first_received_at.toISOString(),
    lastReceivedAt: row.last_received_at.toISOString(),
  };
}

export interface PostgresStoreOptions {
  connectionString: string;
  /** Pool size. Defaults to 10. */
  max?: number;
  /** Milliseconds to wait for a connection before failing. Defaults to 5000. */
  connectionTimeoutMillis?: number;
}

export class PostgresInvoiceStore implements InvoiceStore {
  private readonly pool: pg.Pool;

  constructor(options: PostgresStoreOptions) {
    this.pool = new pg.Pool({
      connectionString: options.connectionString,
      max: options.max ?? 10,
      connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5000,
    });
    // An idle client losing its connection must not crash the process; the next
    // query gets a fresh client or a clear error.
    this.pool.on('error', () => {});
  }

  async migrate(): Promise<void> {
    await this.run(async () => {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
        await client.query(SCHEMA_SQL);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    });
  }

  async save(result: ExtractionResult): Promise<SaveOutcome> {
    const { invoice } = result;
    // One statement, so concurrent saves of the same key are serialized by the
    // primary key: exactly one of them inserts, the others update.
    // `xmax = 0` is true only for a row this statement inserted.
    const { rows } = await this.run(() =>
      this.pool.query<{ inserted: boolean; received_count: number }>(
        `INSERT INTO nfe_invoices
           (access_key, issuer_cnpj, recipient_document, issued_at, total_cents, valid, invoice, validation)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (access_key) DO UPDATE SET
           issuer_cnpj        = EXCLUDED.issuer_cnpj,
           recipient_document = EXCLUDED.recipient_document,
           issued_at          = EXCLUDED.issued_at,
           total_cents        = EXCLUDED.total_cents,
           valid              = EXCLUDED.valid,
           invoice            = EXCLUDED.invoice,
           validation         = EXCLUDED.validation,
           received_count     = nfe_invoices.received_count + 1,
           last_received_at   = now()
         RETURNING (xmax = 0) AS inserted, received_count`,
        [
          invoice.accessKey,
          invoice.issuer.cnpj,
          recipientDocument(invoice),
          invoice.issuedAt,
          toCents(invoice.totals.invoice),
          result.validation?.valid ?? null,
          JSON.stringify(invoice),
          result.validation ? JSON.stringify(result.validation) : null,
        ],
      ),
    );
    const row = rows[0];
    if (!row) throw new StoreUnavailableError('save returned no row');
    return { created: row.inserted, receivedCount: row.received_count };
  }

  async get(accessKey: string): Promise<StoredInvoice | null> {
    const { rows } = await this.run(() =>
      this.pool.query<FullRow>(`SELECT ${SUMMARY_COLUMNS}, invoice, validation FROM nfe_invoices WHERE access_key = $1`, [
        accessKey,
      ]),
    );
    const row = rows[0];
    return row ? { ...toSummary(row), invoice: row.invoice, validation: row.validation } : null;
  }

  async list(query: ListQuery): Promise<InvoiceSummary[]> {
    const { rows } = await this.run(() =>
      this.pool.query<SummaryRow>(
        `SELECT ${SUMMARY_COLUMNS} FROM nfe_invoices
         WHERE ($1::char(14) IS NULL OR issuer_cnpj = $1)
         ORDER BY issued_at DESC, access_key
         LIMIT $2 OFFSET $3`,
        [query.issuerCnpj ?? null, query.limit, query.offset],
      ),
    );
    return rows.map(toSummary);
  }

  async ping(): Promise<void> {
    await this.run(() => this.pool.query('SELECT 1'));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /** Database and network errors become `StoreUnavailableError`, which the server maps to 503. */
  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new StoreUnavailableError(`database unavailable: ${reason}`, { cause: error });
    }
  }
}
