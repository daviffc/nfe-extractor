# nfe-extractor

[![CI](https://github.com/daviffc/nfe-extractor/actions/workflows/ci.yml/badge.svg)](https://github.com/daviffc/nfe-extractor/actions/workflows/ci.yml)
![Node 22](https://img.shields.io/badge/node-22-339933)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

> 🚧 **Work in progress.** The deterministic XML pipeline, validation rules, CLI, HTTP
> endpoint with API keys and rate limiting, optional PostgreSQL persistence and the optional LLM
> path for scanned PDFs work today. Structured logs, metrics and a load measurement are next (see
> [roadmap](#roadmap)).

Extracts data from Brazilian electronic invoices (**NF-e, layout 4.00**) into a normalized
JSON document validated with [Zod](https://zod.dev), then runs configurable consistency checks
on it: CNPJ/CPF check digits, access key, item sums vs. declared totals, the invoice total
formula and CFOP vs. operation type.

Reading XML is **deterministic, no AI involved**: the same input always yields the same output,
and a missing or malformed tag is reported with its exact XML path.

## What works today

| Area | Status |
| --- | --- |
| Parser for `nfeProc` (authorized) and bare `NFe` documents, layout 4.00 | ✅ |
| Normalized schema: issuer, recipient, items, NCM, CFOP, ICMS, IPI, PIS, COFINS, totals, protocol | ✅ |
| 8 configurable rules (enable, disable or downgrade to warning; sum tolerance) | ✅ |
| 20 fictitious fixtures with expected JSON, checked on every CI run | ✅ |
| `nfe-extract` CLI and `POST /extract` HTTP endpoint | ✅ |
| Batch mode: `check` and `report` over whole folders, consolidated Markdown, JSON and CSV report | ✅ |
| Docker image, GitHub Actions (lint, typecheck, test, build, image smoke test) | ✅ |
| Optional LLM extraction for scanned PDFs (Gemini), held to the same schema and rules, fake provider in CI | ✅ |
| Optional PostgreSQL persistence (idempotent by access key), Docker Compose with API + database | ✅ |
| API keys and per-key rate limit; JSON request logs with a request id; Prometheus metrics | ✅ |
| Render Blueprint for a public demo and a smoke script for any running server ([docs/deploy.md](docs/deploy.md)) | ✅ |

## Quick start

Requires Node.js 22+.

```bash
git clone https://github.com/daviffc/nfe-extractor.git
cd nfe-extractor
npm ci && npm run build

# CLI
node dist/bin.js fixtures/04-sale-to-consumer-cpf.xml

# HTTP API on :3000 (API_KEYS is required: comma-separated, 16+ characters each)
API_KEYS=my-local-key-0123456789 npm start
curl -X POST -H 'X-API-Key: my-local-key-0123456789' -H 'content-type: application/xml' \
  --data-binary @fixtures/02-sale-interstate.xml http://localhost:3000/extract
```

With Docker (no database, nothing is stored):

```bash
docker build -t nfe-extractor .
docker run --rm -p 3000:3000 -e API_KEYS=my-local-key-0123456789 nfe-extractor
```

With Docker Compose (API + PostgreSQL 16, every extracted invoice is saved):

```bash
docker compose up --build
# Compose ships a local-only default key; set API_KEYS=... before `up` anywhere else.
curl -H 'X-API-Key: local-dev-key-not-a-secret' -X POST \
  --data-binary @fixtures/02-sale-interstate.xml http://localhost:3000/extract
curl -H 'X-API-Key: local-dev-key-not-a-secret' \
  http://localhost:3000/invoices/42261111222333000181550010000010021100370740
```

Check any running server (local, Docker or a deployment) with `node scripts/smoke.ts`
(`BASE_URL`, `API_KEY`, optional `METRICS_TOKEN`). Deploying a public demo: [docs/deploy.md](docs/deploy.md).

## Batch reports

`nfe-extract` has three commands. All of them run offline, take files or directories (read
recursively, `.xml` only, in path order) and use the same exit codes: `0` every document parsed and
passed the rules, `1` at least one is invalid or unreadable, `2` usage error or report not written.

| Command | Output |
| --- | --- |
| `parse` (default) | Normalized invoice + validation report, JSON (an object for one file, an array otherwise) |
| `check` | `[{ file, status: "valid" \| "invalid" \| "failed", accessKey, issues[] }]` |
| `report` | Markdown (default) or `--format json`: `{ summary, documents[], totals[], issues[] }` |

`report --out <dir>` writes `report.md`, `report.json`, `documents.csv`, `totals.csv` (one row per
CFOP, NCM and issuer) and `issues.csv`, and prints the summary and the paths as JSON. Totals are
summed in integer cents. A document whose access key already appeared in the batch is marked
`duplicate` and left out of the totals. CSV cells that start with `=`, `+`, `-` or `@` are prefixed
with `'` so a spreadsheet does not run them as formulas.

Real output of `node dist/bin.js report fixtures` (fictitious data, shortened):

```markdown
| Files | Valid | Invalid | Failed to parse | Duplicates | Invoice total (BRL) |
| --- | --- | --- | --- | --- | --- |
| 20 | 14 | 6 | 0 | 0 | 76,991.03 |

## Totals by CFOP

| CFOP | Items | Gross value (BRL) |
| --- | --- | --- |
| 6101 | 4 | 28,797.11 |
| 7101 | 1 | 27,560.00 |
| 5102 | 26 | 7,290.60 |
...

## Issues

| File | Rule | Severity | Path | Message |
| --- | --- | --- | --- | --- |
| fixtures/17-items-do-not-match-products-total.xml | items-sum | error | totals.products | products: declared 1025.60 but items add up to 1015.60 (difference 10.00) |
| fixtures/19-cfop-does-not-match-operation.xml | cfop-operation | error | items.1.cfop | CFOP 5102 does not match the operation (interstate outbound, expected 6xxx) |
...
```

## Example output

Real output of `node dist/bin.js fixtures/04-sale-to-consumer-cpf.xml` (fictitious data):

<details>
<summary>Show JSON</summary>

```json
{
  "invoice": {
    "accessKey": "42261177888999000181550010000003021100111746",
    "layoutVersion": "4.00",
    "model": "55",
    "series": "1",
    "number": "302",
    "numericCode": "10011174",
    "issuedAt": "2026-11-06T16:45:00-03:00",
    "environment": "homologation",
    "operation": {
      "nature": "Venda a consumidor final",
      "type": "outbound",
      "destination": "internal",
      "purpose": "normal"
    },
    "issuer": {
      "cnpj": "77888999000181",
      "name": "Loja Exemplo de Ferramentas ME",
      "tradeName": "Exemplo Ferramentas",
      "stateRegistration": "000000002",
      "taxRegime": "simples_nacional",
      "address": {
        "street": "Rua do Teste",
        "number": "42",
        "district": "Velha",
        "cityCode": "4202404",
        "city": "Blumenau",
        "uf": "SC",
        "zipCode": "89036000",
        "countryCode": "1058"
      }
    },
    "recipient": {
      "document": {
        "type": "CPF",
        "number": "12345678909"
      },
      "name": "Fulano de Tal Ficticio",
      "stateRegistrationIndicator": "non_contributor",
      "address": {
        "street": "Rua dos Exemplos",
        "number": "9",
        "district": "Bairro Teste",
        "cityCode": "4209102",
        "city": "Joinville",
        "uf": "SC",
        "zipCode": "89202000"
      }
    },
    "items": [
      {
        "number": 1,
        "code": "FIC-200",
        "description": "Jogo de chaves exemplo 12 pecas",
        "ncm": "82041100",
        "cfop": "5102",
        "unit": "JG",
        "quantity": 1,
        "unitPrice": 59.99,
        "grossValue": 59.99,
        "freight": 0,
        "insurance": 0,
        "discount": 0,
        "otherCosts": 0,
        "taxes": {
          "icms": {
            "group": "ICMSSN102",
            "origin": "0",
            "csosn": "102",
            "base": 0,
            "rate": 0,
            "amount": 0
          },
          "ipi": 0,
          "pis": {
            "group": "PISOutr",
            "cst": "49",
            "base": 0,
            "rate": 0,
            "amount": 0
          },
          "cofins": {
            "group": "COFINSOutr",
            "cst": "49",
            "base": 0,
            "rate": 0,
            "amount": 0
          }
        }
      }
    ],
    "totals": {
      "icmsBase": 0,
      "icms": 0,
      "icmsExempted": 0,
      "icmsStBase": 0,
      "icmsSt": 0,
      "fcp": 0,
      "fcpSt": 0,
      "products": 59.99,
      "freight": 0,
      "insurance": 0,
      "discount": 0,
      "importTax": 0,
      "ipi": 0,
      "ipiReturned": 0,
      "pis": 0,
      "cofins": 0,
      "otherCosts": 0,
      "invoice": 59.99
    },
    "additionalInfo": "DADOS FICTICIOS - DOCUMENTO SEM VALOR FISCAL",
    "protocol": {
      "number": "900000000000302",
      "status": "100",
      "reason": "Autorizado o uso da NF-e",
      "receivedAt": "2026-11-06T16:45:42-03:00"
    }
  },
  "validation": {
    "valid": true,
    "checkedRules": [
      "issuer-cnpj",
      "recipient-document",
      "access-key",
      "items-sum",
      "tax-sum",
      "invoice-total",
      "cfop-operation",
      "destination-state"
    ],
    "issues": []
  }
}
```

</details>

A document that breaks a rule (`fixtures/19-cfop-does-not-match-operation.xml`, an interstate
sale with an internal CFOP) exits with code 1 and reports:

```json
[
  {
    "rule": "cfop-operation",
    "severity": "error",
    "path": "items.1.cfop",
    "message": "CFOP 5102 does not match the operation (interstate outbound, expected 6xxx)"
  }
]
```

## Scanned PDFs (optional, uses an LLM)

Some suppliers only send a scanned DANFE. `nfe-extract pdf` sends that PDF to Gemini and asks for
the normalized invoice as JSON. This path is **separate and opt-in**: it needs `GEMINI_API_KEY` and
network, while every XML command stays offline.

```bash
GEMINI_API_KEY=... node dist/bin.js pdf danfe.pdf          # default model: gemini-2.5-flash
GEMINI_API_KEY=... node dist/bin.js pdf --model gemini-2.5-pro danfe.pdf
```

The model's answer is treated as untrusted input:

1. The PDF is checked first: not empty, starts with `%PDF-`, at most 10 MiB.
2. The answer must be one JSON object that passes the **same Zod schema** as the XML parser output.
   The prompt carries a JSON Schema generated from that Zod schema, so the two cannot drift apart.
3. If it does not pass, the model gets **one retry** with its previous answer and the list of errors.
   A second failure ends with exit code `1` and the issues of the last answer.
4. A valid shape only proves the shape. The **consistency rules** still run, and they catch the
   typical misreads: the access key and CNPJ carry check digits, and item sums must match the totals.
5. The output has `"source": {"kind": "llm", "provider": "gemini:<model>", "attempts": n}`, so
   nobody mistakes model output for parsed XML.

Provider failures (network, timeout, HTTP 429/5xx, rejected key) exit with code `3` and are not
retried by the tool; the message says when trying again later can help. The Gemini client is plain
`fetch` against the REST API, with the key in a header, never in the URL. CI only uses
`FakePdfProvider`, a scripted provider, so the tests need no key and no network. No real-PDF accuracy
number is published: there is no labeled set of scanned DANFEs in the repository yet.

## Validation rules

| Rule | Default | Checks |
| --- | --- | --- |
| `issuer-cnpj` | error | Issuer CNPJ check digits |
| `recipient-document` | error | Recipient CNPJ or CPF check digits |
| `access-key` | error | Access key check digit, and that state, date, CNPJ, model, series, number and code embedded in it match the invoice |
| `items-sum` | error | Item values add up to declared products, discount, freight, insurance and other costs |
| `tax-sum` | error | Item ICMS (base and amount), IPI, PIS and COFINS add up to the declared totals |
| `invoice-total` | error | `vNF = products - discount - exempted ICMS + ST + FCP-ST + freight + insurance + other + II + IPI + returned IPI` |
| `cfop-operation` | error | Each CFOP starts with 1/2/3 (inbound) or 5/6/7 (outbound) according to the destination |
| `destination-state` | warning | Declared destination (internal, interstate, foreign) matches issuer and recipient states |

Sums are compared in cents to avoid floating point noise. Configure the rules with a JSON file:

```json
{ "tolerance": 0.05, "rules": { "destination-state": false, "access-key": "warning" } }
```

```bash
node dist/bin.js --rules rules.json invoice.xml
```

## Usage

### CLI

```
nfe-extract [parse|check|report] [--rules file.json] [--tolerance 0.01] [--no-validate] [--compact] <invoice.xml|dir...>
nfe-extract pdf [--model name] [--rules file.json] [--no-validate] [--compact] <danfe.pdf>
```

Pass several files to get an array of results, or `-` to read from stdin.
Exit codes: `0` all valid, `1` parse or validation errors, `2` usage error (including a missing
`GEMINI_API_KEY` for `pdf`), `3` the LLM provider failed (`pdf` only).

### HTTP

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | `{"status":"ok"}`; with a database also `"database":"up"`, or `503` and `"down"` |
| `POST` | `/extract` | XML in the body, returns `{ invoice, validation }`. `?validate=false` skips the rules. With a database, also `stored: { created, receivedCount }` |
| `GET` | `/invoices?issuer=<cnpj>&limit=20&offset=0` | Stored invoices, newest first, without the full documents (`limit` up to 100) |
| `GET` | `/invoices/<accessKey>` | One stored invoice with the normalized document and the validation report |
| `GET` | `/metrics` | Prometheus metrics (open, or `Authorization: Bearer <METRICS_TOKEN>` when set) |

Errors: `400` empty body or bad parameter, `401` missing or unknown API key, `404` unknown access
key, `413` body over 2 MiB, `422` document is not a valid NF-e 4.00 (with the list of issues and
their paths), `429` rate limit exceeded (with `Retry-After`), `501` `/invoices` without a database,
`503` database unavailable (with `Retry-After`).

### Authentication and rate limit

Every route except `/health` needs an API key, sent as `Authorization: Bearer <key>` or
`X-API-Key: <key>`. The server does not start without `API_KEYS`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `API_KEYS` | required | Comma-separated keys, at least 16 characters each. Several keys allow rotation: add the new one, move clients, remove the old one |
| `RATE_LIMIT_PER_MINUTE` | `60` | Requests per minute per key; past it, `429` with `Retry-After` |

- The key and the limit are checked **before the body is read**: a rejected request costs no
  parsing and no database work. Error bodies carry a `code` (`missing_api_key`, `invalid_api_key`,
  `rate_limited`) that a client or an agent can branch on.
- Keys are kept only as SHA-256 digests and compared in constant time. Logs and rate-limit buckets
  use a 12-character id derived from the digest, never the key.
- Every authenticated answer has `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`.
- The counter lives in memory, per instance. Reasons and limits in
  [docs/decisions.md](docs/decisions.md).

### Logs and metrics

Every response carries an `X-Request-Id` header: the client's own value when it is short and safe
(letters, digits, `.`, `_`, `-`, up to 64 characters), otherwise a new UUID. The server writes one
JSON line per request on stdout with that id:

```json
{"requestId":"35d483c2-fa73-451b-9b2d-0d07dcf74324","method":"POST","route":"/extract","status":200,"durationMs":22.12,"keyId":"3a9f17e50903","time":"2026-12-28T16:34:58.830Z","level":"info","msg":"request"}
```

- `route` is the pattern (`/invoices/:accessKey`), never the raw path; `keyId` is the non-secret id
  of the API key, never the key. Request bodies (CNPJs, amounts) are not logged.
- An unexpected error answers `500` with `{"error":"internal error","requestId":"..."}` and logs the
  stack under the same id, so a client report leads straight to the log line. A database outage
  logs a `warn` line with the driver's error.
- `GET /metrics` serves, besides Node.js process metrics (memory, CPU, event-loop lag, GC):

| Metric | Labels | Meaning |
| --- | --- | --- |
| `http_request_duration_seconds` | `method`, `route`, `status_code` | Latency histogram per route |
| `nfe_extractions_total` | `result` = `valid`, `invalid`, `unvalidated`, `parse_error` | Documents posted to `/extract` |
| `nfe_validation_issues_total` | `rule`, `severity` | Which rules fail most |
| `nfe_store_saves_total` | `result` = `created`, `updated`, `unavailable` | New invoices, resends, and saves lost to a database outage |

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `METRICS_TOKEN` | unset | When set (16+ characters), `/metrics` needs `Authorization: Bearer <token>`. Unset, `/metrics` is open: expose the port only on a private network |

### Persistence (optional)

Set `DATABASE_URL` and the server creates its table on start (`CREATE TABLE IF NOT EXISTS`,
under an advisory lock so several instances can start together) and saves every extracted
invoice before answering. Without it, nothing is stored and the server needs no database.

- **Idempotent by access key.** The 44-digit access key is the primary key. Sending the same
  NF-e again (a client retry, a re-imported folder) updates the row and increments
  `receivedCount` in one `INSERT ... ON CONFLICT` statement, so concurrent resends cannot create
  duplicates. A test fires 20 concurrent saves of the same invoice and expects one insert.
- **No silent loss.** A `200` means the invoice is in the database. If PostgreSQL is down the
  answer is `503` with `Retry-After: 5`, the health check turns `503`, and resending later is safe.
  If the table cannot be created at start, the server exits with code 1.
- **Columns + JSONB.** Fields used to filter and sort (issuer CNPJ, issue date, total in cents,
  verdict) are columns; the normalized invoice and the validation report are `jsonb`. Rationale
  in [docs/decisions.md](docs/decisions.md).

### Library

```ts
import { parseNfeXml, validateInvoice } from 'nfe-extractor';

const invoice = parseNfeXml(xml); // throws NfeParseError with issue paths
const report = validateInvoice(invoice, { rules: { 'destination-state': false } });
```

## Project layout

```
src/
  schema.ts            Zod schema of the normalized invoice
  parser.ts            deterministic XML -> invoice
  validation/          rules engine and check-digit helpers
  extract.ts           parse + validate, rules config schema
  pdf/                 optional LLM path: provider interface, Gemini client, fake provider,
                       prompt, schema check with one retry
  cli.ts, bin.ts       nfe-extract command
  server.ts, serve.ts  HTTP interface
  http/                API-key authentication and per-key rate limiter
  observability/       JSON logger, request id, Prometheus metrics
  storage/             InvoiceStore port, PostgreSQL store (pg), in-memory store for tests
fixtures/              20 fictitious NF-e XMLs with expected JSON
scripts/               fixture generator (independent from src/), benchmark and smoke test
test/                  Vitest suites
```

## Development

```bash
npm ci
npm run lint
npm run typecheck
npm test           # PostgreSQL tests run too when DATABASE_URL is set (always in CI)
npm run build
npm run fixtures   # regenerate fixtures/
npm run bench      # after build: extract() by size, HTTP throughput, folder report
```

The last benchmark and the decision taken from it are in [docs/benchmark.md](docs/benchmark.md):
a 990-item invoice (the legal maximum) parses in about 90 ms on a 2-vCPU machine, small invoices
reach about 1,000 req/s over HTTP, and the default body limit is 2 MiB because of it.

`DATABASE_URL=postgres://user:pass@localhost:5432/db npm test` runs the same store contract
against the in-memory store and a real PostgreSQL (the tests drop and recreate `nfe_invoices`,
so point it at a throwaway database).

## Data policy

Every XML in this repository is **fictitious** (invented companies and numbers, homologation
environment, marked "DADOS FICTICIOS"). Real invoices must never be committed; `private/` and
`*.real.xml` are git-ignored for local experiments.

## Roadmap

- [x] Deterministic parser and Zod schema for layout 4.00
- [x] Configurable validation rules
- [x] 20 fictitious fixtures with expected output
- [x] CLI, HTTP endpoint, Docker image and CI
- [x] LLM extraction interface for scanned PDFs, validated with Zod and retried on failure (fake provider in CI)
- [x] Optional PostgreSQL persistence and Docker Compose
- [x] API keys and per-key rate limit on every route but `/health`
- [x] Structured JSON logs with a request id, Prometheus metrics
- [x] Load measurement ([docs/benchmark.md](docs/benchmark.md)) and demo deployment config ([docs/deploy.md](docs/deploy.md))

Full checklist in [ROADMAP.md](ROADMAP.md).

## License

[MIT](LICENSE) © 2026 Davi Coelho
