import { retryInstructions } from './prompt.js';
import { PdfProviderError, type PdfExtractionProvider, type PdfExtractionRequest } from './provider.js';

export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const DEFAULT_TIMEOUT_MS = 60_000;
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export interface GeminiPdfProviderOptions {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  /** Injected in tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

interface GenerateContentResponse {
  candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
}

/**
 * Gemini over its REST API (`generateContent`), with the PDF sent inline.
 *
 * Plain `fetch` instead of an SDK: one endpoint, one request shape, and the tests can check the
 * exact body without mocking a library. Temperature 0 and a JSON response type make the answer as
 * repeatable as the API allows; the Zod check in `extractFromPdf` is still what decides.
 */
export class GeminiPdfProvider implements PdfExtractionProvider {
  readonly name: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: GeminiPdfProviderOptions) {
    if (!options.apiKey) throw new PdfProviderError('GEMINI_API_KEY is not set');
    this.apiKey = options.apiKey;
    this.model = options.model ?? DEFAULT_GEMINI_MODEL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = options.fetch ?? fetch;
    this.name = `gemini:${this.model}`;
  }

  async extract(request: PdfExtractionRequest): Promise<string> {
    const contents: unknown[] = [
      {
        role: 'user',
        parts: [
          { inline_data: { mime_type: 'application/pdf', data: Buffer.from(request.pdf).toString('base64') } },
          { text: request.prompt },
        ],
      },
    ];
    if (request.previousAttempt) {
      contents.push({ role: 'model', parts: [{ text: request.previousAttempt.output }] });
      contents.push({ role: 'user', parts: [{ text: retryInstructions(request.previousAttempt.issues) }] });
    }

    let response: Response;
    try {
      response = await this.fetchFn(`${API_BASE}/models/${encodeURIComponent(this.model)}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
        body: JSON.stringify({ contents, generationConfig: { temperature: 0, responseMimeType: 'application/json' } }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new PdfProviderError(timedOut ? `Gemini did not answer within ${this.timeoutMs} ms` : 'could not reach Gemini', {
        retryable: true,
        cause: error,
      });
    }

    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      const retryable = response.status === 429 || response.status >= 500;
      throw new PdfProviderError(`Gemini answered HTTP ${response.status}${detail ? `: ${detail}` : ''}`, {
        status: response.status,
        retryable,
      });
    }

    const body = (await response.json()) as GenerateContentResponse;
    if (body.promptFeedback?.blockReason) {
      throw new PdfProviderError(`Gemini blocked the request: ${body.promptFeedback.blockReason}`);
    }
    const text = (body.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('');
    if (!text) {
      throw new PdfProviderError(`Gemini returned no text (finish reason: ${body.candidates?.[0]?.finishReason ?? 'unknown'})`);
    }
    return text;
  }
}
