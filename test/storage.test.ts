import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  extract,
  MemoryInvoiceStore,
  PostgresInvoiceStore,
  StoreUnavailableError,
  type ExtractionResult,
  type InvoiceStore,
} from '../src/index.js';

const load = (name: string): ExtractionResult =>
  extract(readFileSync(new URL(`../fixtures/${name}.xml`, import.meta.url), 'utf8'));

const interstate = load('02-sale-interstate');
const consumer = load('04-sale-to-consumer-cpf');
const invalid = load('19-cfop-does-not-match-operation');
const unvalidated = { invoice: load('05-export-sale').invoice };

/**
 * The same contract runs against the in-memory store and, when DATABASE_URL is
 * set (always in CI, through a PostgreSQL service container), against PostgreSQL.
 */
function storeContract(name: string, setup: () => { store: () => InvoiceStore; reset: () => Promise<void> }): void {
  describe(`${name} store contract`, () => {
    const ctx = setup();
    beforeEach(() => ctx.reset());

    it('saves an invoice and reads it back unchanged', async () => {
      expect(await ctx.store().save(interstate)).toEqual({ created: true, receivedCount: 1 });
      const stored = await ctx.store().get(interstate.invoice.accessKey);
      expect(stored?.invoice).toEqual(interstate.invoice);
      expect(stored?.validation).toEqual(interstate.validation);
      expect(stored).toMatchObject({
        accessKey: interstate.invoice.accessKey,
        issuerCnpj: interstate.invoice.issuer.cnpj,
        totalCents: Math.round(interstate.invoice.totals.invoice * 100),
        valid: true,
        receivedCount: 1,
      });
      expect(new Date(stored!.issuedAt).getTime()).toBe(new Date(interstate.invoice.issuedAt).getTime());
    });

    it('is idempotent by access key: a resend updates the row and counts it', async () => {
      await ctx.store().save(interstate);
      expect(await ctx.store().save(interstate)).toEqual({ created: false, receivedCount: 2 });
      const stored = await ctx.store().get(interstate.invoice.accessKey);
      expect(stored?.receivedCount).toBe(2);
      expect(await ctx.store().list({ limit: 10, offset: 0 })).toHaveLength(1);
    });

    it('keeps the verdict of invalid and unvalidated invoices', async () => {
      await ctx.store().save(invalid);
      await ctx.store().save(unvalidated);
      expect((await ctx.store().get(invalid.invoice.accessKey))?.valid).toBe(false);
      const plain = await ctx.store().get(unvalidated.invoice.accessKey);
      expect(plain?.valid).toBeNull();
      expect(plain?.validation).toBeNull();
    });

    it('returns null for an unknown access key', async () => {
      expect(await ctx.store().get('0'.repeat(44))).toBeNull();
    });

    it('lists newest first, filters by issuer and pages', async () => {
      for (const r of [interstate, consumer, invalid, unvalidated]) await ctx.store().save(r);
      const all = await ctx.store().list({ limit: 10, offset: 0 });
      expect(all).toHaveLength(4);
      const times = all.map((s) => new Date(s.issuedAt).getTime());
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      expect(all[0]).not.toHaveProperty('invoice');

      const byIssuer = await ctx.store().list({ issuerCnpj: consumer.invoice.issuer.cnpj, limit: 10, offset: 0 });
      expect(byIssuer.length).toBeGreaterThan(0);
      expect(byIssuer.every((s) => s.issuerCnpj === consumer.invoice.issuer.cnpj)).toBe(true);

      const page = await ctx.store().list({ limit: 2, offset: 2 });
      expect(page.map((s) => s.accessKey)).toEqual(all.slice(2, 4).map((s) => s.accessKey));
    });

    it('counts every one of 20 concurrent saves of the same invoice and inserts it once', async () => {
      const outcomes = await Promise.all(Array.from({ length: 20 }, () => ctx.store().save(consumer)));
      expect(outcomes.filter((o) => o.created)).toHaveLength(1);
      expect((await ctx.store().get(consumer.invoice.accessKey))?.receivedCount).toBe(20);
    });
  });
}

storeContract('memory', () => {
  let store = new MemoryInvoiceStore();
  return {
    store: () => store,
    reset: async () => {
      store = new MemoryInvoiceStore();
    },
  };
});

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)('PostgreSQL', () => {
  let store: PostgresInvoiceStore;
  let admin: pg.Client;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: databaseUrl });
    await admin.connect();
    await admin.query('DROP TABLE IF EXISTS nfe_invoices');
    store = new PostgresInvoiceStore({ connectionString: databaseUrl!, max: 20 });
    // Several instances starting at the same time must not race on CREATE TABLE.
    const others = Array.from({ length: 4 }, () => new PostgresInvoiceStore({ connectionString: databaseUrl!, max: 1 }));
    await Promise.all([store.migrate(), ...others.map((s) => s.migrate())]);
    await Promise.all(others.map((s) => s.close()));
  });

  afterAll(async () => {
    await store?.close();
    await admin?.end();
  });

  storeContract('postgres', () => ({
    store: () => store,
    reset: async () => {
      await admin.query('TRUNCATE nfe_invoices');
    },
  }));

  it('rejects a malformed access key at the database level too', async () => {
    await expect(
      admin.query(
        `INSERT INTO nfe_invoices (access_key, issuer_cnpj, recipient_document, issued_at, total_cents, invoice)
         VALUES ('123', '00000000000000', 'CPF:1', now(), 0, '{}')`,
      ),
    ).rejects.toThrow(/check constraint/);
  });

  it('answers ping', async () => {
    await expect(store.ping()).resolves.toBeUndefined();
  });
});

describe('PostgreSQL unreachable', () => {
  it('turns connection failures into StoreUnavailableError', async () => {
    const down = new PostgresInvoiceStore({
      connectionString: 'postgres://nobody:nothing@127.0.0.1:1/none',
      connectionTimeoutMillis: 500,
    });
    try {
      await expect(down.ping()).rejects.toBeInstanceOf(StoreUnavailableError);
      await expect(down.save(interstate)).rejects.toThrow(/database unavailable/);
    } finally {
      await down.close();
    }
  });
});
