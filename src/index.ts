/** NF-e layout version supported by the deterministic XML parser. */
export const SUPPORTED_LAYOUT_VERSION = '4.00' as const;

export { parseNfeXml } from './parser.js';
export { NfeParseError, type ExtractionIssue } from './errors.js';
export * from './schema.js';
export * from './validation/index.js';
