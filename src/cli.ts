import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { NfeParseError } from './errors.js';
import { extract, parseRulesConfig, type ExtractOptions } from './extract.js';

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => Promise<string>;
  readFile: (path: string) => Promise<string>;
}

export const EXIT_OK = 0;
export const EXIT_INVALID = 1;
export const EXIT_USAGE = 2;

const USAGE = `Usage: nfe-extract [options] <invoice.xml...>

Parses NF-e XML (layout 4.00) into normalized JSON and runs consistency checks.
Use "-" to read a single document from stdin.

Options:
  --rules <file>       JSON file with rule settings, e.g. {"tolerance":0.05,"rules":{"destination-state":false}}
  --tolerance <brl>    Accepted difference when comparing sums (default 0.01)
  --no-validate        Only parse; skip the consistency rules
  --compact            Print JSON on a single line
  -h, --help           Show this help

Exit codes: 0 = all documents valid, 1 = parse or validation errors, 2 = usage error.`;

const defaultIO: CliIO = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  readStdin: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  },
  readFile: (path) => readFile(path, 'utf8'),
};

interface FileOutcome {
  file: string;
  ok: boolean;
  result: Record<string, unknown>;
}

async function processFile(file: string, options: ExtractOptions, io: CliIO): Promise<FileOutcome> {
  try {
    const xml = file === '-' ? await io.readStdin() : await io.readFile(file);
    const result = extract(xml, options);
    return { file, ok: result.validation?.valid ?? true, result: { ...result } };
  } catch (error) {
    if (error instanceof NfeParseError) {
      return { file, ok: false, result: { error: error.message, issues: error.issues } };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { file, ok: false, result: { error: message } };
  }
}

/** Entry point of the `nfe-extract` command. Returns the process exit code. */
export async function runCli(argv: string[], io: CliIO = defaultIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        rules: { type: 'string' },
        tolerance: { type: 'string' },
        'no-validate': { type: 'boolean', default: false },
        compact: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }

  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(`${USAGE}\n`);
    return EXIT_OK;
  }
  if (positionals.length === 0) {
    io.stderr(`${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (positionals.includes('-') && positionals.length > 1) {
    io.stderr('stdin ("-") can only be used on its own\n');
    return EXIT_USAGE;
  }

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
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_USAGE;
  }

  const outcomes: FileOutcome[] = [];
  for (const file of positionals) outcomes.push(await processFile(file, options, io));

  const payload = outcomes.length === 1 ? outcomes[0]?.result : outcomes.map((o) => ({ file: o.file, ...o.result }));
  io.stdout(`${JSON.stringify(payload, null, values.compact ? undefined : 2)}\n`);
  return outcomes.every((o) => o.ok) ? EXIT_OK : EXIT_INVALID;
}
