/** NF-e layout version supported by the deterministic XML parser. */
export const SUPPORTED_LAYOUT_VERSION = '4.00' as const;

export { parseNfeXml } from './parser.js';
export { NfeParseError, type ExtractionIssue } from './errors.js';
export * from './schema.js';
export * from './validation/index.js';
export { extract, parseRulesConfig, RulesConfigSchema, type ExtractOptions, type ExtractionResult, type RulesConfig } from './extract.js';
export { runCli, EXIT_OK, EXIT_INVALID, EXIT_USAGE, EXIT_PROVIDER, type CliIO } from './cli.js';
export * from './pdf/index.js';
export { expandXmlPaths } from './files.js';
export {
  buildBatchReport,
  documentsCsv,
  totalsCsv,
  issuesCsv,
  reportMarkdown,
  csvCell,
  type BatchReport,
  type DocumentRow,
  type DocumentStatus,
  type FileOutcome,
  type ReportIssue,
  type TotalDimension,
  type TotalRow,
} from './report.js';
export { createExtractorServer, type ServerOptions } from './server.js';
export * from './storage/index.js';
