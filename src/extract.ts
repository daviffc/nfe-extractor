import { z } from 'zod';
import { parseNfeXml } from './parser.js';
import type { Invoice } from './schema.js';
import { RULE_IDS, validateInvoice, type ValidationOptions, type ValidationReport } from './validation/index.js';

export interface ExtractionResult {
  invoice: Invoice;
  /** Omitted when validation is disabled. */
  validation?: ValidationReport;
}

export interface ExtractOptions extends ValidationOptions {
  validate?: boolean;
}

/** Parse an NF-e XML and, unless disabled, run the consistency rules on it. */
export function extract(xml: string, options: ExtractOptions = {}): ExtractionResult {
  const invoice = parseNfeXml(xml);
  if (options.validate === false) return { invoice };
  return { invoice, validation: validateInvoice(invoice, options) };
}

const RuleSettingSchema = z.union([z.boolean(), z.enum(['error', 'warning'])]);

/** Shape of a rules configuration file (`--rules rules.json`). */
export const RulesConfigSchema = z
  .object({
    tolerance: z.number().nonnegative().optional(),
    rules: z.partialRecord(z.enum(RULE_IDS), RuleSettingSchema).optional(),
  })
  .strict();

export type RulesConfig = z.infer<typeof RulesConfigSchema>;

export function parseRulesConfig(raw: unknown): RulesConfig {
  const result = RulesConfigSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues.map((i) => `${i.path.join('.') || '$'}: ${i.message}`).join('; ');
    throw new Error(`invalid rules configuration: ${details}`);
  }
  return result.data;
}
