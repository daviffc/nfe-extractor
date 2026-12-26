import type { PdfExtractionProvider, PdfExtractionRequest } from './provider.js';

type Reply = string | Error | ((request: PdfExtractionRequest) => string);

/**
 * Deterministic provider for tests and CI: no network, no key.
 *
 * It answers with the scripted replies in order (the last one repeats) and records every request,
 * so a test can assert what the pipeline sent on the retry.
 */
export class FakePdfProvider implements PdfExtractionProvider {
  readonly name = 'fake';
  readonly requests: PdfExtractionRequest[] = [];
  private readonly replies: Reply[];

  constructor(replies: Reply[]) {
    if (replies.length === 0) throw new Error('FakePdfProvider needs at least one reply');
    this.replies = replies;
  }

  async extract(request: PdfExtractionRequest): Promise<string> {
    this.requests.push(request);
    const reply = this.replies[Math.min(this.requests.length - 1, this.replies.length - 1)] as Reply;
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(request) : reply;
  }
}
