# Roadmap

Progress tracker for `nfe-extractor`. Items are checked off as they land on `main`.

## Foundation
- [x] Node 22 + TypeScript + ESLint + Vitest scaffold
- [x] MIT license, `.gitignore`, roadmap
- [x] GitHub Actions CI (lint, typecheck, test, build)

## Deterministic XML pipeline (layout 4.00)
- [x] Zod schema for the normalized invoice (issuer, recipient, items, NCM, CFOP, ICMS, PIS, COFINS, totals)
- [x] Deterministic XML parser (`nfeProc` and bare `NFe` roots)
- [x] Unit tests for the parser and schema

## Validation rules
- [x] Configurable rule engine (enable/disable rules, tolerance)
- [x] CNPJ / CPF check digits
- [x] Sum of items equals declared totals
- [x] CFOP coherent with operation type and destination
- [x] Access key (chave de acesso) check digit

## Fixtures
- [x] At least 8 fictitious XML fixtures with expected JSON
- [x] Complete the set of 20 fictitious fixtures
- [x] Test that walks every fixture (expected JSON comes from an independent generator)

## Interfaces
- [x] CLI: `nfe-extract invoice.xml`
- [x] HTTP endpoint (`POST /extract`)
- [x] Dockerfile
- [x] CLI commands `parse`, `check` and `report`; whole folders; consolidated report in Markdown, JSON and CSV (totals by CFOP, NCM and issuer, issues with the reason, duplicate access keys)

## Next steps
- [x] LLM extraction interface for scanned PDFs (Zod validation + retry, fake provider in CI): `nfe-extract pdf`, Gemini over REST, exit code 3 for provider failures
- [x] Optional PostgreSQL persistence: idempotent upsert by access key, `GET /invoices` and `GET /invoices/:accessKey`, 503 when the database is down, store contract tested against PostgreSQL in CI
- [x] Docker Compose (API + Postgres) with a smoke test in CI that restarts the API and reads the invoice back

## Hardening (production-grade bar)
- [x] API key on `/extract` and `/invoices`, with access-denied tests (server refuses to start without `API_KEYS`)
- [x] Rate limit per API key (fixed window, `429` with `Retry-After`), checked before the body is read
- [x] Structured JSON logs with a request id (`X-Request-Id` echoed or generated, one line per request, stack and id on `500`)
- [x] Prometheus metrics (`/metrics`, optional `METRICS_TOKEN`): request latency by route, extraction outcomes, rule issues, saves

Not applicable: OpenTelemetry tracing. The server is a single process whose only outbound call is
PostgreSQL; the request id in the logs and the latency histogram per route answer "where did this
request spend its time" without a tracing backend to run.
- [x] Reproducible load measurement script with real results and a decision taken from it (`npm run bench`, [docs/benchmark.md](docs/benchmark.md): default body limit lowered from 5 MiB to 2 MiB)
- [x] Deployment config and instructions for a public demo (`render.yaml`, [docs/deploy.md](docs/deploy.md), `scripts/smoke.ts` run against the image in CI)
- [x] `docs/SYSTEM-DESIGN.pt-BR.md` (technical summary in Portuguese)
