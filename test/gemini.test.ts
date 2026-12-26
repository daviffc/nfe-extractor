import { describe, expect, it } from 'vitest';
import { GeminiPdfProvider, PdfProviderError, type PdfExtractionRequest } from '../src/index.js';

const request: PdfExtractionRequest = { pdf: new Uint8Array(Buffer.from('%PDF-1.4 fictitious')), prompt: 'extract' };

function fakeFetch(respond: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return respond();
  }) as typeof fetch;
  return { fn, calls };
}

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const textAnswer = (...texts: string[]) => ok({ candidates: [{ content: { parts: texts.map((text) => ({ text })) } }] });

describe('GeminiPdfProvider', () => {
  it('sends the PDF inline with the key in a header and returns the joined text', async () => {
    const f = fakeFetch(() => textAnswer('{"a":', '1}'));
    const provider = new GeminiPdfProvider({ apiKey: 'test-key', model: 'gemini-test', fetch: f.fn });
    expect(await provider.extract(request)).toBe('{"a":1}');
    expect(provider.name).toBe('gemini:gemini-test');

    const call = f.calls[0] as { url: string; init: RequestInit };
    expect(call.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent');
    expect(call.url).not.toContain('test-key');
    expect((call.init.headers as Record<string, string>)['x-goog-api-key']).toBe('test-key');
    const body = JSON.parse(String(call.init.body));
    expect(body.generationConfig).toEqual({ temperature: 0, responseMimeType: 'application/json' });
    expect(body.contents).toHaveLength(1);
    expect(body.contents[0].parts[0].inline_data).toEqual({
      mime_type: 'application/pdf',
      data: Buffer.from('%PDF-1.4 fictitious').toString('base64'),
    });
    expect(body.contents[0].parts[1].text).toBe('extract');
  });

  it('on the retry, replays the previous answer and lists the validation errors', async () => {
    const f = fakeFetch(() => textAnswer('{}'));
    const provider = new GeminiPdfProvider({ apiKey: 'k', fetch: f.fn });
    await provider.extract({ ...request, previousAttempt: { output: '{"bad":true}', issues: [{ path: 'accessKey', message: 'Required' }] } });
    const body = JSON.parse(String(f.calls[0]?.init.body));
    expect(body.contents.map((c: { role: string }) => c.role)).toEqual(['user', 'model', 'user']);
    expect(body.contents[1].parts[0].text).toBe('{"bad":true}');
    expect(body.contents[2].parts[0].text).toContain('- accessKey: Required');
  });

  it.each([
    [429, true],
    [503, true],
    [400, false],
    [403, false],
  ])('maps HTTP %i to a PdfProviderError (retryable: %s)', async (status, retryable) => {
    const f = fakeFetch(() => new Response('{"error":"nope"}', { status }));
    const error = await new GeminiPdfProvider({ apiKey: 'k', fetch: f.fn }).extract(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PdfProviderError);
    expect((error as PdfProviderError).status).toBe(status);
    expect((error as PdfProviderError).retryable).toBe(retryable);
    expect((error as PdfProviderError).message).toContain(`HTTP ${status}`);
  });

  it('reports a timeout as a retryable provider error', async () => {
    const f = fakeFetch(() => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    const error = await new GeminiPdfProvider({ apiKey: 'k', timeoutMs: 5, fetch: f.fn }).extract(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PdfProviderError);
    expect((error as PdfProviderError).retryable).toBe(true);
    expect((error as PdfProviderError).message).toContain('within 5 ms');
  });

  it('fails clearly when the answer has no text or the request was blocked', async () => {
    const empty = new GeminiPdfProvider({ apiKey: 'k', fetch: fakeFetch(() => ok({ candidates: [{ finishReason: 'MAX_TOKENS' }] })).fn });
    await expect(empty.extract(request)).rejects.toThrow('no text (finish reason: MAX_TOKENS)');
    const blocked = new GeminiPdfProvider({ apiKey: 'k', fetch: fakeFetch(() => ok({ promptFeedback: { blockReason: 'SAFETY' } })).fn });
    await expect(blocked.extract(request)).rejects.toThrow('blocked the request: SAFETY');
  });

  it('refuses to start without a key', () => {
    expect(() => new GeminiPdfProvider({ apiKey: '' })).toThrow('GEMINI_API_KEY is not set');
  });
});
