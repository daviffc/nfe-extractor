import { z } from 'zod';
import type { ExtractionIssue } from '../errors.js';
import { InvoiceSchema } from '../schema.js';

const INVOICE_JSON_SCHEMA = JSON.stringify(z.toJSONSchema(InvoiceSchema));

/**
 * Instructions sent with every PDF. The JSON Schema is generated from the same Zod schema that
 * validates the answer, so the prompt cannot drift away from what the code accepts.
 */
export const PDF_EXTRACTION_PROMPT = `You read a Brazilian electronic invoice (NF-e, layout 4.00) from the attached PDF (usually a scanned DANFE).
Answer with ONE JSON object and nothing else: no Markdown, no comments.
The object must match this JSON Schema exactly:
${INVOICE_JSON_SCHEMA}

Rules:
- Copy values exactly as printed. Never guess: if a required value is not readable, keep the field and use an empty string, so validation reports it.
- Documents (CNPJ, CPF, CEP, NCM, CFOP, access key) contain digits only: drop dots, slashes, dashes and spaces.
- Money and quantities are JSON numbers with a dot as decimal separator (1.234,56 becomes 1234.56).
- issuedAt is ISO 8601 with the UTC offset printed on the document, e.g. 2026-03-10T14:30:00-03:00.
- layoutVersion is always "4.00".`;

/** Text appended on the retry, listing what was wrong with the first answer. */
export function retryInstructions(issues: readonly ExtractionIssue[]): string {
  const list = issues.map((i) => `- ${i.path}: ${i.message}`).join('\n');
  return `Your previous answer was rejected by the validator:\n${list}\nReturn the corrected JSON object only.`;
}
