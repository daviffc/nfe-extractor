/**
 * Extraction benchmark: parse + rules time by invoice size, HTTP throughput and latency, and the
 * time and memory of a folder report.
 *
 *   npm run build && npm run bench
 *   npm run bench -- --items 2,100,990,3000 --http-requests 2000 --concurrency 1,8,32 --batch-files 2000
 *
 * Everything runs offline on synthetic, FICTITIOUS invoices: the generator below takes the items of
 * `fixtures/01-sale-internal-normal-regime.xml` and repeats them, scaling every total by the same
 * factor, so each synthetic invoice still passes every rule (the script fails if one does not).
 *
 * Sections:
 *   1. extract(): p50/p95/max time of `extract()` (parse + Zod + rules) per invoice size, with the
 *      XML size in bytes. `extract()` is synchronous, so in the HTTP server the max time is also how
 *      long one request blocks every other request on the same process.
 *   2. HTTP: the real server (`createExtractorServer` with an API key, in-memory, no database) on an
 *      ephemeral port, N requests at each concurrency level, small and large invoice.
 *   3. Batch (run first, for a clean memory baseline): `nfe-extract report` (through `runCli`) over a temporary folder with copies of the
 *      fixtures; files per second and peak RSS sampled every 10 ms.
 *
 * It loads the compiled code from `dist/` (run `npm run build` first) so it measures what ships.
 * Output: a Markdown report on stdout, appended to $GITHUB_STEP_SUMMARY in GitHub Actions.
 */
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

type Lib = typeof import('../src/index.js');
const lib = (await import(new URL('../dist/index.js', import.meta.url).href)) as Lib;

const { values: args } = parseArgs({
  options: {
    items: { type: 'string', default: '2,100,990,3000' },
    iterations: { type: 'string', default: '200' },
    'http-requests': { type: 'string', default: '2000' },
    concurrency: { type: 'string', default: '1,8,32' },
    'batch-files': { type: 'string', default: '2000' },
  },
});

const positive = (name: string, text: string): number => {
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be a positive integer, got "${text}"`);
  return value;
};
const list = (name: string, text: string): number[] => text.split(',').map((s) => positive(name, s.trim()));

const itemCounts = list('items', args.items);
const iterations = positive('iterations', args.iterations);
const httpRequests = positive('http-requests', args['http-requests']);
const concurrencyLevels = list('concurrency', args.concurrency);
const batchFiles = positive('batch-files', args['batch-files']);

const FIXTURES = new URL('../fixtures/', import.meta.url);
const BASE_FIXTURE = '01-sale-internal-normal-regime.xml';
const API_KEY = 'bench-key-0123456789abcdef';

// ---------------------------------------------------------------- synthetic invoices

/**
 * Repeats the `<det>` items of the base fixture until there are `items` of them (a whole number of
 * copies of the base set, so `items` is rounded up to a multiple of it) and multiplies every money
 * total by the number of copies. Totals are sums of the items, so the result is still consistent.
 */
function syntheticInvoice(baseXml: string, items: number): { xml: string; items: number } {
  const dets = [...baseXml.matchAll(/<det nItem="\d+">[\s\S]*?<\/det>/g)].map((m) => m[0]);
  if (dets.length === 0) throw new Error(`no <det> element in ${BASE_FIXTURE}`);
  const copies = Math.ceil(items / dets.length);
  let n = 0;
  const body = Array.from({ length: copies }, () => dets.map((det) => det.replace(/nItem="\d+"/, `nItem="${++n}"`)).join('')).join('');
  const first = baseXml.indexOf(dets[0] as string);
  const last = baseXml.lastIndexOf('</det>') + '</det>'.length;
  const scale = (section: string): string =>
    section.replace(/<(v\w+)>(\d+\.\d{2})<\/\1>/g, (_all, tag: string, value: string) => {
      const cents = Math.round(Number(value) * 100) * copies;
      return `<${tag}>${(cents / 100).toFixed(2)}</${tag}>`;
    });
  // Only the money after the items (ICMSTot and payment) is scaled; item values stay as they are.
  return { xml: baseXml.slice(0, first) + body + scale(baseXml.slice(last)), items: n };
}

// ---------------------------------------------------------------- statistics

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)] as number;
}

const ms = (value: number): string => value.toFixed(value < 10 ? 2 : 1);
const kib = (bytes: number): string => (bytes / 1024).toFixed(1);
const mib = (bytes: number): string => (bytes / 1024 / 1024).toFixed(1);

// ---------------------------------------------------------------- 1. extract()

interface ExtractRow {
  items: number;
  bytes: number;
  p50: number;
  p95: number;
  max: number;
}

function benchExtract(xml: string, items: number, runs: number): ExtractRow {
  const check = lib.extract(xml);
  if (!check.validation?.valid) {
    throw new Error(`synthetic invoice with ${items} items failed the rules: ${JSON.stringify(check.validation?.issues)}`);
  }
  if (check.invoice.items.length !== items) throw new Error(`expected ${items} items, parsed ${check.invoice.items.length}`);
  for (let i = 0; i < Math.min(20, runs); i++) lib.extract(xml); // warm-up (JIT)
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    lib.extract(xml);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return { items, bytes: Buffer.byteLength(xml), p50: percentile(times, 50), p95: percentile(times, 95), max: times[times.length - 1] as number };
}

// ---------------------------------------------------------------- 2. HTTP

interface HttpRow {
  label: string;
  concurrency: number;
  requests: number;
  rps: number;
  p50: number;
  p95: number;
  p99: number;
}

async function benchHttp(url: string, label: string, xml: string, total: number, concurrency: number): Promise<HttpRow> {
  const body = Buffer.from(xml);
  const headers = { 'content-type': 'application/xml', 'x-api-key': API_KEY };
  const send = async (): Promise<number> => {
    const start = performance.now();
    const res = await fetch(`${url}/extract`, { method: 'POST', headers, body });
    await res.arrayBuffer();
    if (res.status !== 200) throw new Error(`POST /extract answered ${res.status} for ${label}`);
    return performance.now() - start;
  };
  for (let i = 0; i < Math.min(50, total); i++) await send(); // warm-up
  const times: number[] = [];
  let next = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < total) {
        next++;
        times.push(await send());
      }
    }),
  );
  const elapsed = (performance.now() - started) / 1000;
  times.sort((a, b) => a - b);
  return {
    label,
    concurrency,
    requests: times.length,
    rps: times.length / elapsed,
    p50: percentile(times, 50),
    p95: percentile(times, 95),
    p99: percentile(times, 99),
  };
}

// ---------------------------------------------------------------- 3. batch report

interface BatchRow {
  files: number;
  seconds: number;
  filesPerSecond: number;
  peakRss: number;
  baselineRss: number;
  exitCode: number;
}

async function benchBatch(fileCount: number): Promise<BatchRow> {
  const names = (await readdir(FIXTURES)).filter((name) => name.endsWith('.xml')).sort();
  const sources = await Promise.all(names.map((name) => readFile(new URL(name, FIXTURES), 'utf8')));
  const dir = await mkdtemp(join(tmpdir(), 'nfe-bench-'));
  try {
    for (let i = 0; i < fileCount; i++) {
      await writeFile(join(dir, `${String(i).padStart(6, '0')}-${names[i % names.length]}`), sources[i % sources.length] as string);
    }
    globalThis.gc?.();
    const baselineRss = process.memoryUsage().rss;
    let peakRss = baselineRss;
    const sampler = setInterval(() => {
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    }, 10);
    const io: Parameters<Lib['runCli']>[1] = {
      stdout: () => undefined,
      stderr: () => undefined,
      readStdin: async () => '',
      readFile: (path) => readFile(path, 'utf8'),
      expandPaths: lib.expandXmlPaths,
      writeFile: async () => undefined,
    };
    const start = performance.now();
    const exitCode = await lib.runCli(['report', '--format', 'json', dir], io);
    const seconds = (performance.now() - start) / 1000;
    clearInterval(sampler);
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    return { files: fileCount, seconds, filesPerSecond: fileCount / seconds, peakRss, baselineRss, exitCode };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- main

// The batch runs first so its RSS baseline is not inflated by the large invoices built below.
const batch = await benchBatch(batchFiles);

const baseXml = await readFile(new URL(BASE_FIXTURE, FIXTURES), 'utf8');
const invoices = itemCounts.map((items) => syntheticInvoice(baseXml, items));

const extractRows = invoices.map(({ xml, items }) => benchExtract(xml, items, iterations));

const server = lib.createExtractorServer({ auth: { apiKeys: [API_KEY], rateLimitPerMinute: 1_000_000 } });
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const small = invoices.reduce((a, b) => (b.items < a.items ? b : a));
const large = invoices.find((i) => i.items >= 990) ?? invoices.reduce((a, b) => (b.items > a.items ? b : a));
const httpRows: HttpRow[] = [];
try {
  for (const concurrency of concurrencyLevels) {
    httpRows.push(await benchHttp(url, `${small.items} items`, small.xml, httpRequests, concurrency));
  }
  const largeRequests = Math.max(50, Math.round(httpRequests / 10));
  for (const concurrency of concurrencyLevels) {
    httpRows.push(await benchHttp(url, `${large.items} items`, large.xml, largeRequests, concurrency));
  }
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

const cpu = cpus()[0]?.model.trim() ?? 'unknown CPU';
const lines = [
  '## nfe-extractor benchmark',
  '',
  `Node ${process.version}, ${process.platform}/${process.arch}, ${cpus().length} x ${cpu}, ${mib(totalmem())} MiB RAM.`,
  `Synthetic fictitious invoices built from \`${BASE_FIXTURE}\`; ${iterations} runs per size after warm-up.`,
  '',
  '### 1. `extract()` (parse + schema + rules), one call at a time',
  '',
  '| items | XML size (KiB) | p50 (ms) | p95 (ms) | max (ms) |',
  '|---:|---:|---:|---:|---:|',
  ...extractRows.map((r) => `| ${r.items} | ${kib(r.bytes)} | ${ms(r.p50)} | ${ms(r.p95)} | ${ms(r.max)} |`),
  '',
  `### 2. HTTP \`POST /extract\` (API key, no database, client on the same machine)`,
  '',
  '| invoice | concurrency | requests | req/s | p50 (ms) | p95 (ms) | p99 (ms) |',
  '|---|---:|---:|---:|---:|---:|---:|',
  ...httpRows.map((r) => `| ${r.label} | ${r.concurrency} | ${r.requests} | ${r.rps.toFixed(0)} | ${ms(r.p50)} | ${ms(r.p95)} | ${ms(r.p99)} |`),
  '',
  '### 3. `nfe-extract report` over a folder',
  '',
  '| files | seconds | files/s | RSS before (MiB) | peak RSS (MiB) | exit code |',
  '|---:|---:|---:|---:|---:|---:|',
  `| ${batch.files} | ${batch.seconds.toFixed(2)} | ${batch.filesPerSecond.toFixed(0)} | ${mib(batch.baselineRss)} | ${mib(batch.peakRss)} | ${batch.exitCode} |`,
  '',
  'Exit code 1 is expected: the fixture set includes invoices that are invalid on purpose.',
  '',
];
const report = lines.join('\n');
process.stdout.write(`${report}\n`);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
