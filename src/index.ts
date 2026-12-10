import type { ScopeMetadata } from "@windline/sdk";

export { startCore } from "./core";
export { ensureHome, ensurePluginDataDir, pluginDataDir, resolveHome } from "./home";
export { readPluginManifest } from "./manifest";
export type { ScopeMetadata };

export const corePackageName = "@windline/core";
