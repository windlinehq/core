export type Cardinality = "single" | "multiple";

export interface ScopeMetadata {
  name: string;
  version: number;
  cardinality: Cardinality;
}

export type ScopeRef = `${string}@${bigint}`;
export type EventScopeRef = ScopeRef | "core";

export const SCOPE_REFS = Object.freeze({
  agent: "agent@1",
  context: "context@1",
  auth: "auth@1",
  inference: "inference@1",
  tools: "tools@1",
  secret: "secret@1",
} as const);

export type KnownScopeRef = (typeof SCOPE_REFS)[keyof typeof SCOPE_REFS];

export const CORE_LIFECYCLE_EVENTS = Object.freeze({
  PluginKIA: "core:PluginKIA",
  PluginMIA: "core:PluginMIA",
  PluginUnloaded: "core:PluginUnloaded",
} as const);

export type CoreLifecycleEventKey = (typeof CORE_LIFECYCLE_EVENTS)[keyof typeof CORE_LIFECYCLE_EVENTS];

export const CORE_PLUGIN_LOAD_EVENTS = Object.freeze({
  PluginPreLoad: "core:PluginPreLoad",
  PluginLoaded: "core:PluginLoaded",
  PluginPostLoad: "core:PluginPostLoad",
} as const);

export type CorePluginLoadEventKey = (typeof CORE_PLUGIN_LOAD_EVENTS)[keyof typeof CORE_PLUGIN_LOAD_EVENTS];
export type CoreEventKey = CoreLifecycleEventKey | CorePluginLoadEventKey;

export const scopes: readonly Readonly<ScopeMetadata>[] = Object.freeze([
  Object.freeze({ name: "agent", version: 1, cardinality: "single" as const }),
  Object.freeze({ name: "context", version: 1, cardinality: "single" as const }),
  Object.freeze({ name: "auth", version: 1, cardinality: "multiple" as const }),
  Object.freeze({ name: "inference", version: 1, cardinality: "multiple" as const }),
  Object.freeze({ name: "tools", version: 1, cardinality: "multiple" as const }),
  Object.freeze({ name: "secret", version: 1, cardinality: "multiple" as const }),
]);
