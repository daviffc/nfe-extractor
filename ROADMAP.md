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
- [ ] Optional PostgreSQL persistence
- [ ] Docker Compose (API + Postgres)
