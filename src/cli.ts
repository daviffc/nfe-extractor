import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { NfeParseError } from './errors.js';
import { extract, parseRulesConfig, type ExtractOptions } from './extract.js';
import { expandXmlPaths } from './files.js';
import { buildBatchReport, documentsCsv, issuesCsv, reportMarkdown, totalsCsv, type FileOutcome } from './report.js';

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => Promise<string>;
  readFile: (path: string) => Promise<string>;
  /** Expands directories into the `.xml` files inside them (see `expandXmlPaths`). */
  expandPaths: (paths: readonly string[]) => Promise<string[]>;
  /** Writes a file, creating its directory when needed. */
  writeFile: (path: string, content: string) => Promise<void>;
}

export const EXIT_OK = 0;
export const EXIT_INVALID = 1;
export const EXIT_USAGE = 2;

const COMMANDS = ['parse', 'check', 'report'] as const;
type Command = (typeof COMMANDS)[number];

const USAGE = `Usage: nfe-extract [parse|check|report] [options] <file.xml|directory...>

Reads NF-e XML (layout 4.00) offline: no network, no API key.
A directory is read recursively and every .xml file in it is processed.
Use "-" to read a single document from stdin. Without a command, "parse" is used.

Commands:
  parse    Print the normalized invoice and its validation report as JSON
           (one object for a single file, an array otherwise).
  check    Print only the validation result of each document, as a JSON array.
  report   Consolidate a batch: totals by CFOP, NCM and issuer, and every issue with its reason.
           Prints Markdown (default) or JSON; --out also writes CSV files.

Options:
  --rules <file>       JSON file with rule settings, e.g. {"tolerance":0.05,"rules":{"destination-state":false}}
  --tolerance <brl>    Accepted difference when comparing sums (default 0.01)
  --no-validate        parse only: skip the consistency rules
  --compact            parse and check: print JSON on a single line
  --format <fmt>       report only: markdown (default) or json
  --out <dir>          report only: write report.md, report.json, documents.csv, totals.csv and issues.csv
  -h, --help           Show this help

Exit codes: 0 = every document parsed and passed the rules, 1 = at least one document is invalid or
could not be read, 2 = usage error (bad option, no .xml file found) or the report could not be written.`;

const defaultIO: CliIO = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  readStdin: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  },
  readFile: (path) => readFile(path, 'utf8'),
  expandPaths: expandXmlPaths,
  writeFile: async (path, content) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, 'utf8');
  },
};

async function processFile(file: string, options: ExtractOptions, io: CliIO): Promise<FileOutcome> {
  try {
    const xml = file === '-' ? await io.readStdin() : await io.readFile(file);
    return { file, extraction: extract(xml, options) };
  } catch (error) {
    if (error instanceof NfeParseError) return { file, error: { message: error.message, issues: error.issues } };
    return { file, error: { message: error instanceof Error ? error.message : String(error), issues: [] } };
  }
}

const isOk = (o: FileOutcome) => o.extraction !== undefined && (o.extraction.validation?.valid ?? true);

/** Same shape as before the commands existed, so scripts written against `nfe-extract file.xml` keep working. */
function parseResult(o: FileOutcome): Record<string, unknown> {
  return o.extraction ? { ...o.extraction } : { error: o.error?.message, issues: o.error?.issues ?? [] };
}

function checkResult(o: FileOutcome): Record<string, unknown> {
  if (!o.extraction) return { file: o.file, status: 'failed', accessKey: null, issues: o.error?.issues ?? [], error: o.error?.message };
  const { invoice, validation } = o.extraction;
  return {
    file: o.file,
    status: validation?.valid === false ? 'invalid' : 'valid',
    accessKey: invoice.accessKey,
    issues: validation?.issues ?? [],
  };
}

/** Entry point of the `nfe-extract` command. Returns the process exit code. */
export async function runCli(argv: string[], io: CliIO = defaultIO): Promise<number> {
  const command: Command = COMMANDS.includes(argv[0] as Command) ? (argv[0] as Command) : 'parse';
  const args = command === argv[0] ? argv.slice(1) : argv;
  const usageError = (message: string) => {
    io.stderr(`error: ${message}\n\nRun "nfe-extract --help" for usage.\n`);
    return EXIT_USAGE;
  };

  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        rules: { type: 'string' },
        tolerance: { type: 'string' },
        'no-validate': { type: 'boolean', default: false },
        compact: { type: 'boolean', default: false },
        format: { type: 'string' },
        out: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    return usageError(error instanceof Error ? error.message : String(error));
  }

  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(`${USAGE}\n`);
    return EXIT_OK;
  }
  if (positionals.length === 0) return usageError('no input given: pass one or more .xml files or directories');
  if (positionals.includes('-') && positionals.length > 1) return usageError('stdin ("-") can only be used on its own');
  if (values['no-validate'] && command !== 'parse') return usageError(`--no-validate only applies to "parse"; "${command}" needs the rules`);
  if ((values.format !== undefined || values.out !== undefined) && command !== 'report') {
    return usageError('--format and --out only apply to "report"');
  }
  const format = values.format ?? 'markdown';
  if (format !== 'markdown' && format !== 'json') return usageError(`invalid --format: ${format} (expected markdown or json)`);

  const options: ExtractOptions = { validate: !values['no-validate'] };
  try {
    if (values.rules !== undefined) {
      Object.assign(options, parseRulesConfig(JSON.parse(await io.readFile(values.rules))));
    }
    if (values.tolerance !== undefined) {
      const tolerance = Number(values.tolerance);
      if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error(`invalid --tolerance: ${values.tolerance}`);
      options.tolerance = tolerance;
    }
  } catch (error) {
    return usageError(error instanceof Error ? error.message : String(error));
  }

  const files = await io.expandPaths(positionals);
  if (files.length === 0) return usageError(`no .xml files found in: ${positionals.join(', ')}`);

  const outcomes: FileOutcome[] = [];
  for (const file of files) outcomes.push(await processFile(file, options, io));
  const exitCode = outcomes.every(isOk) ? EXIT_OK : EXIT_INVALID;
  const json = (value: unknown) => `${JSON.stringify(value, null, values.compact ? undefined : 2)}\n`;

  if (command === 'parse') {
    const single = files.length === 1 && files[0] === positionals[0];
    io.stdout(json(single ? parseResult(outcomes[0] as FileOutcome) : outcomes.map((o) => ({ file: o.file, ...parseResult(o) }))));
    return exitCode;
  }
  if (command === 'check') {
    io.stdout(json(outcomes.map(checkResult)));
    return exitCode;
  }

  const report = buildBatchReport(outcomes);
  if (values.out !== undefined) {
    const written: string[] = [];
    const outputs: [string, string][] = [
      ['report.md', reportMarkdown(report)],
      ['report.json', `${JSON.stringify(report, null, 2)}\n`],
      ['documents.csv', documentsCsv(report)],
      ['totals.csv', totalsCsv(report)],
      ['issues.csv', issuesCsv(report)],
    ];
    try {
      for (const [name, content] of outputs) {
        const path = join(values.out, name);
        await io.writeFile(path, content);
        written.push(path);
      }
    } catch (error) {
      io.stderr(`error: could not write the report to ${values.out}: ${error instanceof Error ? error.message : String(error)}\n`);
      return EXIT_USAGE;
    }
    io.stdout(`${JSON.stringify({ summary: report.summary, written }, null, 2)}\n`);
    return exitCode;
  }
  io.stdout(format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : reportMarkdown(report));
  return exitCode;
}
