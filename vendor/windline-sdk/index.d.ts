export type Cardinality = "single" | "multiple";

export interface ScopeMetadata {
  name: string;
  version: number;
  cardinality: Cardinality;
}

export const scopes: readonly Readonly<ScopeMetadata>[];

export type ScopeRef = `${string}@${bigint}`;

export interface CallInfo {
  readonly caller: string;
}

export type ScopeImplementation = Record<string, (call: CallInfo, ...args: never[]) => unknown>;

export interface ScopeHandle {
  readonly call: (method: string, ...args: unknown[]) => Promise<unknown>;
  readonly as: (suffix: string) => ScopeHandle;
}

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
  scope(ref: ScopeRef): ScopeHandle;
}

export interface PluginDefinition {
  init(context: PluginContext): void | Promise<void>;
  scopes?: Partial<Record<ScopeRef, ScopeImplementation>>;
}
