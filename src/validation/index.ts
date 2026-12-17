import type { Invoice } from '../schema.js';
import { RULES, type RuleId, type Severity, type ValidationIssue } from './rules.js';

export { RULES, RULE_IDS, type Rule, type RuleId, type Severity, type ValidationIssue } from './rules.js';
export { isValidCnpj, isValidCpf, accessKeyCheckDigit } from './documents.js';

/** `false` disables a rule, `true` keeps its default severity, a severity overrides it. */
export type RuleSetting = boolean | Severity;

export interface ValidationOptions {
  rules?: Partial<Record<RuleId, RuleSetting>>;
  /** Accepted absolute difference, in BRL, when comparing sums. Defaults to 0.01. */
  tolerance?: number;
}

export interface ValidationReport {
  /** True when no rule produced an issue with severity `error`. */
  valid: boolean;
  checkedRules: RuleId[];
  issues: ValidationIssue[];
}

/** Run the configured consistency rules over a parsed invoice. */
export function validateInvoice(invoice: Invoice, options: ValidationOptions = {}): ValidationReport {
  const tolerance = options.tolerance ?? 0.01;
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new RangeError('tolerance must be a non-negative number');
  }

  const checkedRules: RuleId[] = [];
  const issues: ValidationIssue[] = [];
  for (const rule of RULES) {
    const setting = options.rules?.[rule.id] ?? true;
    if (setting === false) continue;
    const severity: Severity = setting === true ? rule.defaultSeverity : setting;
    checkedRules.push(rule.id);
    for (const finding of rule.check(invoice, { tolerance })) {
      issues.push({ rule: rule.id, severity, ...finding });
    }
  }

  return { valid: !issues.some((i) => i.severity === 'error'), checkedRules, issues };
}
