import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkModelOutput, extractFromPdf, FakePdfProvider, NfeParseError, PdfProviderError } from '../src/index.js';

/** Expected invoice of a fictitious fixture: a schema-valid answer a model could give. */
const invoice = (
  JSON.parse(readFileSync(new URL('../fixtures/01-sale-internal-normal-regime.expected.json', import.meta.url), 'utf8')) as {
    invoice: Record<string, unknown>;
  }
).invoice;
const validAnswer = JSON.stringify(invoice);
/** Smallest byte sequence the pipeline accepts as a PDF. The tests never parse it: the fake ignores it. */
const pdf = new Uint8Array(Buffer.from('%PDF-1.4\n% fictitious test document\n%%EOF\n', 'latin1'));

describe('extractFromPdf', () => {
  it('returns the invoice, the validation report and the source when the first answer is valid', async () => {
    const provider = new FakePdfProvider([validAnswer]);
    const result = await extractFromPdf(pdf, provider);
    expect(result.invoice).toEqual(invoice);
    expect(result.validation?.valid).toBe(true);
    expect(result.source).toEqual({ kind: 'llm', provider: 'fake', attempts: 1 });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.prompt).toContain('"accessKey"');
    expect(provider.requests[0]?.previousAttempt).toBeUndefined();
  });

  it('accepts JSON wrapped in a Markdown code fence', async () => {
    const result = await extractFromPdf(pdf, new FakePdfProvider(['```json\n' + validAnswer + '\n```']));
    expect(result.source.attempts).toBe(1);
  });

  it('retries once with the schema errors and succeeds on the second answer', async () => {
    const broken = JSON.stringify({ ...invoice, accessKey: '123' });
    const provider = new FakePdfProvider([broken, validAnswer]);
    const result = await extractFromPdf(pdf, provider);
    expect(result.source.attempts).toBe(2);
    const retry = provider.requests[1]?.previousAttempt;
    expect(retry?.output).toBe(broken);
    expect(retry?.issues.map((i) => i.path)).toContain('accessKey');
  });

  it('gives up after two invalid answers with the issues of the last one', async () => {
    const provider = new FakePdfProvider(['not json', JSON.stringify({ ...invoice, items: [] })]);
    const error = await extractFromPdf(pdf, provider).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NfeParseError);
    expect((error as NfeParseError).message).toContain('after 2 attempts');
    expect((error as NfeParseError).issues.map((i) => i.path)).toEqual(['items']);
    expect(provider.requests).toHaveLength(2);
  });

  it('does not retry when the provider itself fails', async () => {
    const provider = new FakePdfProvider([new PdfProviderError('quota exceeded', { status: 429, retryable: true })]);
    await expect(extractFromPdf(pdf, provider)).rejects.toBeInstanceOf(PdfProviderError);
    expect(provider.requests).toHaveLength(1);
  });

  it('runs the consistency rules on model output: a misread total is caught even though the shape is valid', async () => {
    const totals = { ...(invoice.totals as Record<string, number>) };
    totals.invoice = (totals.invoice as number) + 100;
    const result = await extractFromPdf(pdf, new FakePdfProvider([JSON.stringify({ ...invoice, totals })]));
    expect(result.validation?.valid).toBe(false);
    expect(result.validation?.issues.length).toBeGreaterThan(0);
  });

  it('skips the rules with validate: false', async () => {
    const result = await extractFromPdf(pdf, new FakePdfProvider([validAnswer]), { validate: false });
    expect(result.validation).toBeUndefined();
  });

  it.each([
    ['an empty file', new Uint8Array(), 'empty'],
    ['a file that is not a PDF', new Uint8Array(Buffer.from('<nfeProc/>')), 'not a PDF'],
  ])('rejects %s without calling the provider', async (_label, bytes, message) => {
    const provider = new FakePdfProvider([validAnswer]);
    await expect(extractFromPdf(bytes, provider)).rejects.toThrow(message);
    expect(provider.requests).toHaveLength(0);
  });

  it('rejects a PDF above the size limit without calling the provider', async () => {
    const provider = new FakePdfProvider([validAnswer]);
    await expect(extractFromPdf(pdf, provider, { maxBytes: 10 })).rejects.toThrow('above the limit of 10');
    expect(provider.requests).toHaveLength(0);
  });
});

describe('checkModelOutput', () => {
  it('reports invalid JSON at the root path', () => {
    const { invoice: parsed, issues } = checkModelOutput('{"accessKey":');
    expect(parsed).toBeUndefined();
    expect(issues[0]?.path).toBe('$');
    expect(issues[0]?.message).toContain('not valid JSON');
  });
});
