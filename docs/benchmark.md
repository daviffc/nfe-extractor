# Benchmark

Reproducible with:

```bash
npm run build && npm run bench
```

`scripts/bench-extract.ts` runs offline on synthetic, fictitious invoices: it repeats the items of
`fixtures/01-sale-internal-normal-regime.xml` and scales the totals, so every synthetic invoice
still passes all rules (the script stops if one does not). It loads `dist/`, the code that ships.
CI runs a shorter version (`--iterations 50 --http-requests 500`) and prints it in the job summary.

## Result (2026-12-28)

Node v22.24.0, linux/x64, 2 x Intel(R) Xeon(R) Processor @ 2.30GHz, 8023.6 MiB RAM.
Synthetic fictitious invoices built from `01-sale-internal-normal-regime.xml`; 200 runs per size after warm-up.

### 1. `extract()` (parse + schema + rules), one call at a time

| items | XML size (KiB) | p50 (ms) | p95 (ms) | max (ms) |
|---:|---:|---:|---:|---:|
| 2 | 3.8 | 0.39 | 0.51 | 1.23 |
| 100 | 73.3 | 8.95 | 9.85 | 10.9 |
| 990 | 705.6 | 89.1 | 102.9 | 109.8 |
| 3000 | 2135.6 | 284.0 | 319.8 | 343.2 |

### 2. HTTP `POST /extract` (API key, no database, client on the same machine)

| invoice | concurrency | requests | req/s | p50 (ms) | p95 (ms) | p99 (ms) |
|---|---:|---:|---:|---:|---:|---:|
| 2 items | 1 | 2000 | 774 | 1.12 | 2.26 | 3.32 |
| 2 items | 8 | 2000 | 999 | 7.56 | 11.5 | 16.6 |
| 2 items | 32 | 2000 | 1248 | 24.0 | 33.1 | 73.5 |
| 990 items | 1 | 200 | 10 | 94.0 | 126.7 | 133.6 |
| 990 items | 8 | 200 | 11 | 742.7 | 1132.2 | 1633.4 |
| 990 items | 32 | 200 | 10 | 1717.4 | 13531.9 | 17626.7 |

### 3. `nfe-extract report` over a folder

| files | seconds | files/s | RSS before (MiB) | peak RSS (MiB) | exit code |
|---:|---:|---:|---:|---:|---:|
| 2000 | 1.63 | 1229 | 93.8 | 131.8 | 1 |

Exit code 1 is expected: the fixture set includes invoices that are invalid on purpose.

## What the numbers say

- `extract()` time grows linearly with the number of items: about 0.09 ms per item on this
  machine (8.95 ms for 100 items, 89.1 ms for 990, 284 ms for 3000).
- An NF-e can have at most 990 items (`nItem` goes from 1 to 990). With this fixture's items that
  is 705.6 KiB of XML. Long product descriptions and `infAdProd` texts can make a real one larger,
  but not by several times.
- Parsing is synchronous. While one large invoice is parsed, every other request on the process
  waits: with 990-item invoices the server stays at about 10 req/s whatever the concurrency, and
  the p95 grows from 127 ms (1 client) to 13.5 s (32 clients). Small invoices reach about
  1,000-1,250 req/s.
- A folder report of 2,000 files took 1.63 s with 38 MiB of extra RSS. Reading the whole folder
  before writing the report is fine at this size.

## Decision taken from it

**Default body limit lowered from 5 MiB to 2 MiB** (`DEFAULT_MAX_BODY_BYTES` in `src/server.ts`).

The old 5 MiB limit accepted bodies about seven times larger than the largest legal invoice
measured here. Such a body is not a real NF-e, but the server would still parse it, blocking the
process for about 0.7 s (extrapolating the linear growth above). 2 MiB keeps almost three
times the measured 990-item size as margin for long texts and caps the time one request can hold
the event loop at roughly the 3,000-item row (about 0.3 s). `maxBodyBytes` still overrides it.

**Not changed:** parsing stays on the main thread. Moving it to `worker_threads` would let small
requests pass while a large one is parsed, but real invoices are mostly small, the limit above
bounds the worst case, and scaling out is one more container behind the load balancer. Revisit if
production traffic shows many large invoices or p95 above an agreed target.
