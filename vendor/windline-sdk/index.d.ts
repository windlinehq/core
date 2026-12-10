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

export interface EventEnvelope<Data = unknown> {
  readonly scope: ScopeRef;
  readonly event: string;
  readonly emitter: string;
  readonly data: Data;
}

export interface EventCancel {
  readonly by: string;
  readonly reason?: string;
}

export interface EventHookError {
  readonly by: string;
  readonly message: string;
}

export interface EventEnd {
  readonly envelope: EventEnvelope;
  readonly cancelled: boolean;
  readonly cancels: readonly EventCancel[];
  readonly result?: unknown;
  readonly runError?: string;
}

export interface EmitResult<Result = unknown> {
  readonly cancelled: boolean;
  readonly cancels: readonly EventCancel[];
  readonly result: Result | undefined;
  readonly errors: readonly EventHookError[];
}

export interface EventHooks {
  pre?: (envelope: EventEnvelope) => void | { cancel: true; reason?: string } |
    Promise<void | { cancel: true; reason?: string }>;
  end?: (end: EventEnd) => void | Promise<void>;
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

export type ConfigValue = string | number | boolean | null | ConfigRecord | readonly ConfigValue[];

export interface ConfigRecord {
  readonly [key: string]: ConfigValue | undefined;
}

export interface PluginContext {
  name: string;
  dataDir: string;
  missingWantedScopes: ScopeRef[];
  readonly config: ConfigRecord;
  log(message: string): void;
  scope(ref: ScopeRef): ScopeHandle;
  emit<Data, Result = undefined>(
    ref: ScopeRef,
    event: string,
    data: Data,
    run?: (envelope: EventEnvelope<Data>) => Result | Promise<Result>,
  ): Promise<EmitResult<Result>>;
}

export interface PluginDefinition {
  init(context: PluginContext): void | Promise<void>;
  unload?(): void | Promise<void>;
  scopes?: Partial<Record<ScopeRef, ScopeImplementation>>;
  hooks?: Record<string, EventHooks>;
}
