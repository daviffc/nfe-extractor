# Design decisions

Each entry records what was chosen, what was rejected and when the choice should be revisited.

## Persistence is optional and sits behind a port

**Chosen:** `InvoiceStore` interface (`src/storage/store.ts`) with a PostgreSQL implementation and
an in-memory one. The HTTP server only stores when it receives a store; the CLI never touches a
database.

**Rejected:** making PostgreSQL mandatory. The main use of the tool is offline (a CLI or an agent
reading a folder of XMLs); a database would add setup with no benefit there.

**Revisit when:** a feature needs data across requests by default (for example, duplicate
detection across days in the HTTP API).

## Access key as primary key, upsert instead of insert

**Chosen:** `access_key char(44) PRIMARY KEY` and a single `INSERT ... ON CONFLICT (access_key)
DO UPDATE` that also increments `received_count`. `RETURNING (xmax = 0)` tells whether the row was
inserted or updated.

**Rejected:**
- A surrogate `id` plus "select, then insert if missing": two concurrent requests both see "missing"
  and insert twice. Covered by the test with 20 concurrent saves.
- Rejecting a resend with `409 Conflict`: clients that retry after a timeout would see an error for
  a request that actually worked.

**Cost:** a resend overwrites the stored document with the latest parse. For an authorized NF-e
the XML does not change, so this only matters if the rules configuration changed between sends,
and then the newest verdict is the one wanted.

## Columns for filters, JSONB for the document

**Chosen:** issuer CNPJ, issue date, total in cents, verdict and receive counters are columns
(with an index on `(issuer_cnpj, issued_at DESC)` for the listing); the normalized invoice and the
validation report are stored as `jsonb`.

**Rejected:** fully normalized tables (`invoices`, `items`, `taxes`). The schema already lives in
Zod; mirroring it in tables would double the work on every schema change, and no query today needs
to filter by item.

**Revisit when:** reports by NCM or CFOP are needed over stored data. Then an `invoice_items`
table, or a generated column / expression index on the JSONB, is the next step.

## Fail with 503 instead of answering without saving

**Chosen:** with a store configured, `POST /extract` saves before answering. If PostgreSQL is
unreachable the server answers `503` with `Retry-After`, and `/health` returns `503`.

**Rejected:** answering `200` and saving "best effort". The client would believe the invoice was
recorded when it was not. Because saving is idempotent, telling the client to retry is safe.

## `pg` with hand-written SQL, no ORM

**Chosen:** the `pg` driver and three SQL statements in `src/storage/postgres.ts`.

**Rejected:** Prisma or TypeORM. One table and three queries do not pay for a code generator or a
migration tool, and the upsert with `xmax` is easier to read as SQL.

**Revisit when:** there are several tables and schema changes over time; then a migration tool
(for example `node-pg-migrate`) replaces `CREATE TABLE IF NOT EXISTS`.
