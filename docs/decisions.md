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

## API keys instead of user accounts or OAuth

**Chosen:** a list of static API keys in `API_KEYS` (`src/http/auth.ts`). The server refuses to
start without one. `/health` stays public so orchestrators can probe it.

**Rejected:**
- No authentication on the HTTP API. The CLI is the main path, but the server stores invoices with
  CNPJs and amounts and is meant to be deployable; an open `/invoices` would list them to anyone.
- User accounts, sessions or OAuth. The clients are scripts and agents, not people in a browser;
  accounts would add a users table, password storage and login flows that nothing here needs.
- Keys in plain text in memory, compared with `===`. Keys are hashed once at start and compared with
  `timingSafeEqual` over the digests, so timing does not leak how much of a guess was right.

**Cost:** every key has the same permissions, and revoking one means a restart with a new
`API_KEYS`. **Revisit when:** different clients need different permissions (read-only keys for
`/invoices`, for example) or keys must be revoked without a restart; then keys move to a table.

## In-memory fixed-window rate limit, per key

**Chosen:** `FixedWindowRateLimiter` (`src/http/rate-limit.ts`): one counter per API key id per
minute, in a `Map`, written by hand (about 40 lines, no dependency). It runs after authentication,
so only valid keys get a bucket and anonymous traffic cannot grow the map.

**Rejected:**
- Counting by IP. Behind a proxy or a NAT every client shares one IP, and an agent with a key may
  call from many IPs; the key is what identifies the client.
- A sliding window or token bucket. They smooth bursts at window edges (a client can send up to
  2x the limit across the boundary of two fixed windows). For a limit whose job is to stop a
  runaway script from flooding the database, that edge case does not matter.
- Redis for a shared counter. It would add a service to run for a tool that usually runs as one
  instance.

**Cost:** with N instances the effective limit is N x `RATE_LIMIT_PER_MINUTE`, and a restart resets
the counters. Unauthenticated requests are not limited here; a reverse proxy or the platform's
firewall should cap them in a public deployment. **Revisit when:** the API runs on more than one
instance behind a shared quota, or a paid plan needs exact limits; then move the counter to
PostgreSQL or Redis.

## Hand-written JSON logger, prom-client for metrics, no tracing

**Chosen:** `src/observability/logger.ts`, about 40 lines that write one `JSON.stringify` per line
to stdout, with child loggers that carry the request id. Metrics use `prom-client` in a registry
owned by each server instance (`src/observability/metrics.ts`).

**Rejected:**
- pino. It is faster and has redaction and transports, but the server writes one line per request
  and a few lifecycle events; the speed does not matter at that volume, and a short file is easier
  to read and test than a dependency's options.
- Writing the Prometheus text format by hand. Histograms (buckets, `_sum`, `_count`) and process
  metrics are where hand-written code gets subtly wrong; `prom-client` is the standard Node.js
  client and the same one used in rag-document-assistant.
- prom-client's global registry. Two servers in one process (the tests start several) would share
  counters; a registry per instance starts from zero each time.
- OpenTelemetry tracing. One process, one outbound dependency: the request id and the per-route
  latency histogram already locate slow requests, without a collector to run.
- Logging request bodies or raw paths. Bodies hold CNPJs and amounts; raw paths contain access keys
  and would also give unbounded metric labels. Logs carry the route pattern and the key id instead.

**Cost:** no log redaction helper, so new log fields must be chosen with care; no traces across
services. **Revisit when:** the server calls other services per request (the PDF path over HTTP,
for example), which is when spans start paying for themselves.

## 2 MiB request body limit, parsing on the main thread

**Chosen:** `POST /extract` refuses bodies over 2 MiB (`DEFAULT_MAX_BODY_BYTES`, was 5 MiB) and
parses on the event loop. The numbers are in [benchmark.md](benchmark.md): a 990-item invoice (the
legal maximum) measured 705.6 KiB and 89 ms; time grows linearly with size.

**Rejected:**
- Keeping 5 MiB: it only admits bodies that cannot be real invoices, each one blocking the process
  for longer.
- `worker_threads` or a parsing queue: lets small requests through during a large parse, but adds a
  pool to size and monitor for a case real traffic rarely hits. A second container gives the same
  isolation with no code.

**Revisit when:** measured traffic has many large invoices, or the p95 of small requests misses a
target because of them.


## Public demo without a database, on Render

**Chosen:** the Blueprint (`render.yaml`) deploys only the API container, with generated
`API_KEYS` and `METRICS_TOKEN` and a rate limit of 30 per minute. Persistence is one environment
variable away (`DATABASE_URL`). Steps in [deploy.md](deploy.md).

**Rejected:**
- Blueprint with a managed PostgreSQL: the main path (extract and validate) does not use it, and a
  demo database fills with whatever visitors post and has to be maintained and cleaned.
- A platform-specific config for several providers (Fly.io, Railway): the image runs anywhere with
  environment variables; one tested Blueprint plus the generic list in deploy.md covers the rest.

**Revisit when:** the demo needs to show `/invoices`, or traffic needs more than one instance (the
rate limit counter is per instance).
