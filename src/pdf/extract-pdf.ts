import { NfeParseError, type ExtractionIssue } from '../errors.js';
import { InvoiceSchema, type Invoice } from '../schema.js';
import { validateInvoice, type ValidationOptions, type ValidationReport } from '../validation/index.js';
import { PDF_EXTRACTION_PROMPT } from './prompt.js';
import type { PdfExtractionProvider } from './provider.js';

/** Default upper bound for a PDF sent to a provider: 10 MiB. */
export const DEFAULT_MAX_PDF_BYTES = 10 * 1024 * 1024;

/** One call to the provider, the first and the retry. */
export const MAX_PDF_ATTEMPTS = 2;

export interface PdfExtractOptions extends ValidationOptions {
  validate?: boolean;
  maxBytes?: number;
}

export interface PdfExtractionResult {
  invoice: Invoice;
  validation?: ValidationReport;
  /** Always present for PDF results, so a consumer never mistakes model output for parsed XML. */
  source: { kind: 'llm'; provider: string; attempts: number };
}

const PDF_MAGIC = '%PDF-';

/**
 * Extract an invoice from a PDF (usually a scanned DANFE) with a model.
 *
 * The model's answer is treated as untrusted input: it must be one JSON object that passes the same
 * Zod schema as the XML parser output. When it does not, the model gets one more try with the list
 * of errors. A second failure raises `NfeParseError` with the issues of the last answer. Provider
 * failures (`PdfProviderError`) are not retried here: they say nothing about the document.
 *
 * Passing the schema only proves the shape. The consistency rules still run, and they are what
 * catches a wrong total or a misread access key, because those carry check digits and sums.
 */
export async function extractFromPdf(
  pdf: Uint8Array,
  provider: PdfExtractionProvider,
  options: PdfExtractOptions = {},
): Promise<PdfExtractionResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_PDF_BYTES;
  if (pdf.byteLength === 0) throw new NfeParseError('the PDF is empty');
  if (pdf.byteLength > maxBytes) {
    throw new NfeParseError(`the PDF has ${pdf.byteLength} bytes, above the limit of ${maxBytes}`);
  }
  if (Buffer.from(pdf.subarray(0, PDF_MAGIC.length)).toString('latin1') !== PDF_MAGIC) {
    throw new NfeParseError('the file is not a PDF (it does not start with %PDF-)');
  }

  let previousAttempt: { output: string; issues: ExtractionIssue[] } | undefined;
  for (let attempt = 1; attempt <= MAX_PDF_ATTEMPTS; attempt++) {
    const output = await provider.extract({ pdf, prompt: PDF_EXTRACTION_PROMPT, ...(previousAttempt ? { previousAttempt } : {}) });
    const checked = checkModelOutput(output);
    if (checked.invoice) {
      const source = { kind: 'llm' as const, provider: provider.name, attempts: attempt };
      if (options.validate === false) return { invoice: checked.invoice, source };
      return { invoice: checked.invoice, validation: validateInvoice(checked.invoice, options), source };
    }
    previousAttempt = { output, issues: checked.issues };
  }
  throw new NfeParseError(
    `the ${provider.name} answer did not match the invoice schema after ${MAX_PDF_ATTEMPTS} attempts`,
    previousAttempt?.issues ?? [],
  );
}

/** Parse and validate the raw model text. Exported for tests. */
export function checkModelOutput(output: string): { invoice?: Invoice; issues: ExtractionIssue[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(stripCodeFence(output));
  } catch (error) {
    return { issues: [{ path: '$', message: `not valid JSON (${error instanceof Error ? error.message : String(error)})` }] };
  }
  const result = InvoiceSchema.safeParse(raw);
  if (result.success) return { invoice: result.data, issues: [] };
  return {
    issues: result.error.issues.map((issue) => ({ path: issue.path.join('.') || '$', message: issue.message })),
  };
}

/** Models sometimes wrap JSON in a Markdown fence even when told not to. */
function stripCodeFence(text: string): string {
  const match = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(text);
  return match ? (match[1] as string) : text;
}
