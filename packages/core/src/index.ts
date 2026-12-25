/**
 * @ia-foss/core — the ITEMS-engine (TypeScript) shared contract.
 *
 * Types, Zod schemas, storage interface, and config. No I/O, no framework code.
 * The WEB engine (captures/WARC/CDX/replay) is Python-owned and NOT modelled here
 * (see docs/CONTRACT.md §0, D13′). The cross-language authority is docs/CONTRACT.md
 * (versioned wire schemas), not these interfaces.
 */

export * from './ids.js';
export * from './errors.js';
export * from './domain.js';
export * from './storage.js';
export * from './derive.js';
export * from './config.js';
export * from './quota.js';
export * from './pii.js';
export * from './download-token.js';
export * from './visibility-policy.js';
export * from './role-rules.js';
export * from './internal-call.js';
export * from './secret-box.js';
export * from './file-names.js';
export * from './mediatype-guess.js';
