import type { ConfigRecord, ConfigValue, JsonSchema } from "./core.js";
import type { ReasoningEffort } from "./shared.js";

/** A proposed edit failed validation before it reached config.toml. The draft can be corrected and retried. */
export class ConfigValidationError extends Error {
  readonly code = "CONFIG_VALIDATION_FAILED";
  readonly name = "ConfigValidationError";
}

/** A plugin and its host can load separate copies of the SDK. */
export function isConfigValidationError(error: unknown): error is ConfigValidationError {
  return error instanceof Error && "code" in error && error.code === "CONFIG_VALIDATION_FAILED";
}

/** A complete replacement for each named top-level property. null removes a key. */
export type ConfigPatch = Readonly<Record<string, ConfigValue>>;

/** Relative to this plugin. Use strings for map keys (including Discord IDs)
 * and numbers for zero-based array positions. */
export type ConfigPath = readonly (string | number)[];

export interface ConfigOption {
  readonly value: ConfigValue;
  readonly label: string;
  readonly description?: string;
  readonly disabled?: boolean;
  /** Provider ID for grouping model and tool choices with opaque values. */
  readonly provider?: string;
  /** Capabilities for a model control whose value is a base { provider, model } reference. */
  readonly efforts?: readonly ReasoningEffort[];
  readonly supportsFast?: boolean;
}

/** Disclosure rows for a string-keyed map or an ordered array of objects. */
export interface ConfigCollection {
  /** Singular noun used by Add and Remove. */
  readonly itemTitle: string;
  /** Label for manual key entry on a map. */
  readonly keyTitle?: string;
  /** Reserved map property whose fields supply defaults for other entries. */
  readonly defaultsKey?: string;
  /** Array item properties that identify the row, in display order. */
  readonly labelFields?: readonly string[];
}

/** x-windline metadata. Edit permissions and live updates apply at the top level. */
export interface ConfigField {
  readonly editable?: boolean;
  /** Allow this field in a local CLI setup patch. */
  readonly setup?: boolean;
  readonly live?: boolean;
  /** Allow execution-local overrides. Requires editable and live. */
  readonly contextual?: boolean;
  /** model selects one value. models and tools select arrays of option values. */
  readonly control?: "duration" | "path" | "multiline" | "select" | "multiselect" | "model" | "models" | "tools" | "session" | "json";
  /** Prefer structured entries over the fallback control. */
  readonly collection?: ConfigCollection;
  /** Edit an array of single-line strings as one entry per line. */
  readonly lines?: boolean;
  /** A nested collection can use {key} for the containing entry's key. */
  readonly options?: string;
  readonly group?: string;
  readonly unit?: string;
}

export interface ConfigAction {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly group?: string;
  readonly disabled?: boolean;
  readonly confirmation?: string;
  /** Object schema for ephemeral arguments. writeOnly fields must be masked. */
  readonly input?: JsonSchema;
}

export interface ConfigDisplay {
  readonly title: string;
  readonly text: string;
  readonly group?: string;
  readonly href?: string;
  readonly tone?: "neutral" | "success" | "warning" | "danger";
}

export interface ConfigDetails {
  /** Option lists keyed by the x-windline.options identifier. */
  readonly options?: Readonly<Record<string, readonly ConfigOption[]>>;
  readonly actions?: readonly ConfigAction[];
  readonly displays?: readonly ConfigDisplay[];
}

export interface ConfigDescription extends ConfigDetails {
  readonly plugin: string;
  readonly title: string;
  readonly revision: number;
  readonly schema: JsonSchema;
  /** Committed, explicitly configured public values only. */
  readonly values: ConfigRecord;
  readonly writable: boolean;
  readonly restartPending: readonly string[];
}

export interface ConfigQuery {
  /** Full plugin slice with any proposed edits applied. Treat drafts as untrusted. */
  readonly values: ConfigRecord;
  readonly userId: string;
}

export interface ConfigInvocation extends ConfigQuery {
  readonly id: string;
  readonly input: ConfigRecord;
}

type MaybePromise<T> = T | Promise<T>;

/** Optional runtime supplements to a plugin's manifest config schema. */
export interface ConfigExtension {
  /** Validate a candidate slice before writing or reloading. Throw a safe message on failure. */
  validate?(values: ConfigRecord): MaybePromise<void>;
  describe?(query: ConfigQuery): MaybePromise<ConfigDetails>;
  /** Called only for advertised actions against committed values, never drafts. */
  action?(invocation: ConfigInvocation): MaybePromise<void>;
}

export interface ConfigContextOptions {
  readonly id: string;
  readonly title?: string;
  /** Reopen by plugin and ID across restarts. Defaults to a fresh in-memory context. */
  readonly persistent?: boolean;
}

export interface ConfigContextSource {
  readonly owner: string;
  readonly id: string;
  readonly title: string;
}

/** An owner-bound handle. Reopen a persistent handle after a revision conflict. */
export interface ConfigContext extends ConfigContextSource {
  readonly persistent: boolean;
  readonly revision: number;
  readonly overrides: Readonly<Record<string, ConfigRecord>>;
  /** Set top-level overrides. null restores inheritance. */
  patch(plugin: string, patch: ConfigPatch, expectedRevision?: number): Promise<void>;
  delete(): Promise<void>;
}

export interface ConfigExplanation {
  readonly value: ConfigValue | undefined;
  /** Absent for installation values and unset keys. */
  readonly source?: ConfigContextSource;
}

/** Re-enter the captured execution in this process, including an empty stack. */
export type ConfigExecution = <T>(operation: () => T) => T;

export interface ConfigHandle {
  createContext(options: ConfigContextOptions): Promise<ConfigContext>;
  /** Look up an existing persistent context belonging to this plugin. */
  getContext(id: string): Promise<ConfigContext | undefined>;
  listContexts(): Promise<readonly ConfigContext[]>;
  /** Append layers in order. The last override for each field wins. */
  run<T>(contexts: readonly ConfigContext[], operation: () => T | Promise<T>): Promise<T>;
  /** Bind queued work to the caller's snapshot independently of its eventual worker. */
  capture(): ConfigExecution;
  explain(key: string): ConfigExplanation;
  /** Current immutable effective slice for this plugin, excluding pending restart edits. */
  get(): ConfigRecord;
  /** Read a nested value from the same effective snapshot as get(). */
  getPath(path: ConfigPath): ConfigValue | undefined;
  /** Persist one editable installation setting as the attached plugin account.
   * Missing parents are created. ifAbsent preserves an existing binding.
   * Returns true only if the stored setting changed. */
  set(path: ConfigPath, value: Exclude<ConfigValue, null>, options?: { ifAbsent?: boolean }): Promise<boolean>;
  /** Remove a stored setting or splice an array item. Rejects absent paths. */
  unset(path: ConfigPath): Promise<boolean>;
  onChange(listener: (values: ConfigRecord, previous: ConfigRecord) => MaybePromise<void>): () => void;
  /** Subscribe to value-free notifications, including runtime option and status changes. */
  onInvalidate(listener: (plugin: string) => void): () => void;
  invalidate(): void;
  /** Client API. Core checks the user's token and the bound calling plugin. */
  list(token: string): Promise<string[]>;
  /** Include schema titles without running dynamic descriptions or loading values. */
  list(token: string, options: { includeTitles: true; contextualOnly?: boolean }): Promise<Pick<ConfigDescription, "plugin" | "title">[]>;
  describe(token: string, plugin: string, draft?: ConfigPatch): Promise<ConfigDescription>;
  patch(token: string, plugin: string, revision: number, patch: ConfigPatch): Promise<ConfigDescription>;
  action(token: string, plugin: string, revision: number, id: string, input?: ConfigRecord, confirmed?: boolean): Promise<ConfigDescription>;
}
