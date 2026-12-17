/** NF-e layout version supported by the deterministic XML parser. */
export const SUPPORTED_LAYOUT_VERSION = '4.00' as const;

export { parseNfeXml } from './parser.js';
export { NfeParseError, type ExtractionIssue } from './errors.js';
export * from './schema.js';
export * from './validation/index.js';
export { extract, parseRulesConfig, RulesConfigSchema, type ExtractOptions, type ExtractionResult, type RulesConfig } from './extract.js';
export { runCli, type CliIO } from './cli.js';
export { createExtractorServer, type ServerOptions } from './server.js';
