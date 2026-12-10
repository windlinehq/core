export type Cardinality = "single" | "multiple";

export interface ScopeMetadata {
  name: string;
  version: number;
  cardinality: Cardinality;
}

export type ScopeRef = `${string}@${bigint}`;

export interface PluginManifest {
  name: string;
  entry: string;
  provides?: ScopeRef[];
  require?: ScopeRef[];
  want?: ScopeRef[];
  hooks?: string[];
  permissions?: string[];
  config?: Record<string, unknown>;
}

export interface PluginContext {
  name: string;
  dataDir: string;
  missingWantedScopes: ScopeRef[];
}

export interface PluginDefinition {
  init(context: PluginContext): void | Promise<void>;
}
