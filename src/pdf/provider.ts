import type { ExtractionIssue } from '../errors.js';

/**
 * What the PDF pipeline sends to a model.
 *
 * `previousAttempt` is set on the retry: it carries the raw text the model returned the first time
 * and the schema errors found in it, so the model can fix its own answer instead of starting over.
 */
export interface PdfExtractionRequest {
  pdf: Uint8Array;
  /** Instructions plus the JSON Schema of the normalized invoice. */
  prompt: string;
  previousAttempt?: { output: string; issues: ExtractionIssue[] };
}

/**
 * A model that reads a PDF and answers with text that should be the invoice JSON.
 *
 * Providers only move bytes and text. Parsing, schema validation, the retry and the consistency
 * rules live in `extractFromPdf`, so every provider is held to exactly the same checks.
 */
export interface PdfExtractionProvider {
  readonly name: string;
  extract(request: PdfExtractionRequest): Promise<string>;
}

/** The provider could not produce an answer (network, timeout, quota, bad credentials). */
export class PdfProviderError extends Error {
  /** HTTP status from the provider, when there was one. */
  readonly status: number | undefined;
  /** True when trying again later can succeed (timeouts, 429, 5xx). */
  readonly retryable: boolean;

  constructor(message: string, options: { status?: number; retryable?: boolean; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'PdfProviderError';
    this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}
