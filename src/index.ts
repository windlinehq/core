import type { ScopeMetadata } from "@windline/sdk";

export { startCore } from "./core";
export type { StartCoreOptions } from "./core";
export { DEFAULT_CHECK_TIMEOUT_MS } from "./events";
export { ensureHome, ensurePluginDataDir, pluginDataDir, resolveHome } from "./home";
export { CORE_LIFECYCLE_HOOKS, readPluginManifest } from "./manifest";
export { PERMISSION_NODES } from "./permissions-api";
export {
  decodeUserIdSegment,
  encodeUserIdSegment,
  isValidPermissionNode,
  mintTokenPermissionNode,
  nodeMatches,
} from "./permissions-match";
export { coreDbPath, ROOT_USER_ID } from "./permissions-store";
export { createPluginCliHost, terminalCliPrompts } from "./plugin-cli";
export type { PluginCliHostOptions } from "./plugin-cli";
export { compileJsonSchema, validateJsonSchema } from "./schema";
export type { CompiledJsonSchema, SchemaValidationResult } from "./schema";
export { scopeCardinality } from "./scopes";
export { DEFAULT_TOKEN_MAX_TTL_MS, DEFAULT_TOKEN_TTL_MS } from "./tokens";
export type { ScopeMetadata };

export const corePackageName = "@windline/core";
