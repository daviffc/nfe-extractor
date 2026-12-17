export interface ExtractionIssue {
  /** Dotted path in the XML (e.g. `NFe.infNFe.emit.CNPJ`) or in the normalized JSON. */
  path: string;
  message: string;
}

/** Raised when the XML cannot be turned into a valid normalized invoice. */
export class NfeParseError extends Error {
  readonly issues: ExtractionIssue[];

  constructor(message: string, issues: ExtractionIssue[] = []) {
    super(issues.length > 0 ? `${message}: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}` : message);
    this.name = 'NfeParseError';
    this.issues = issues;
  }
}
