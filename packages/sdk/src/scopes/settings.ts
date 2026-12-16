import type { JsonSchema } from "../core.js";
import type { DelegationProof, ScopeProvider } from "../shared.js";

export const SETTINGS_SCOPE_REF = "settings@1" as const;

export type SettingValue = string | number | boolean | SettingValue[] | { [key: string]: SettingValue };

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

export interface ItemBase {
  id: string;
  label: string;
  description?: string;
  details?: string;
  keywords?: string[];
  advanced?: boolean;
}

export interface Availability {
  disabled?: boolean;
  disabledReason?: string;
}

export interface Option extends Availability {
  value: string;
  label: string;
  description?: string;
}

export type ValueSpec =
  | { type: "text" | "multiline"; minLength?: number; maxLength?: number }
  | { type: "boolean" }
  | { type: "number"; min?: number; max?: number; step?: number; unit?: string }
  | { type: "select" | "multiselect"; options: Option[] }
  | { type: "path"; target: "file" | "directory" }
  | { type: "duration"; minMs?: number; maxMs?: number }
  | { type: "date" | "time" | "datetime" }
  | { type: "list"; items: ValueSpec; minItems?: number; maxItems?: number }
  | { type: "object"; fields: (ItemBase & ValueSpec & { required?: boolean })[] };

export type SettingInput = ItemBase & Availability & {
  kind: "input";
  required?: boolean;
} & (
  | { mode: "configured"; requiresRestart?: boolean }
  | { mode: "live"; requiresRestart?: never }
) & (
  | (ValueSpec & { value?: SettingValue; default?: SettingValue })
  | { type: "secret"; isSet: boolean; pending?: "replace" | "clear"; value?: never; default?: never }
);

export type SettingDisplay = ItemBase & { kind: "display" } & (
  | { type: "text" | "code"; text: string }
  | { type: "status" | "notice"; text: string; tone: Tone }
  | { type: "progress"; value: number; max: number; unit?: string }
  | { type: "stat"; value: number; unit?: string }
  | { type: "link"; href: string }
  | { type: "keyValue"; entries: { label: string; value: string }[] }
);

export interface SettingAction extends ItemBase, Availability {
  kind: "action";
  tone?: Tone;
  confirmation?: { title: string; description: string };
}

export interface SettingGroup extends ItemBase {
  kind: "group";
  items: SettingsItem[];
}

export type SettingsItem = SettingInput | SettingDisplay | SettingAction | SettingGroup;

export interface SettingsIssue {
  inputId?: string;
  path?: string;
  message: string;
}

export interface SettingsSnapshot {
  sessionId: string;
  title: string;
  sequence: number;
  revision: number;
  items: SettingsItem[];
  dirty: string[];
  conflicts: string[];
  issues: SettingsIssue[];
  restartPending: boolean;
}

export interface SettingsAccess {
  delegation: DelegationProof;
}

export interface SettingsSession extends SettingsAccess {
  sessionId: string;
}

export interface SettingsEdit extends SettingsSession {
  revision: number;
}

export type SettingsChange = SettingsEdit & {
  inputId: string;
  mode: "configured" | "live";
} & ({ op: "set"; value: SettingValue } | { op: "clear" });

export interface SettingsInvocation extends SettingsEdit {
  actionId: string;
  confirmed?: boolean;
}

export type SettingsResult =
  | { ok: true; snapshot: SettingsSnapshot }
  | {
      ok: false;
      code: "INVALID" | "STALE" | "CONFLICT" | "DISABLED";
      snapshot: SettingsSnapshot;
      message: string;
    }
  | { ok: false; code: "DENIED" | "SESSION_GONE" | "UNAVAILABLE" | "OUTCOME_UNKNOWN"; message: string };

export interface SettingsScope {
  open(input: SettingsAccess): Promise<SettingsResult>;
  refresh(input: SettingsSession): Promise<SettingsResult>;
  change(input: SettingsChange): Promise<SettingsResult>;
  save(input: SettingsEdit): Promise<SettingsResult>;
  discard(input: SettingsEdit): Promise<SettingsResult>;
  action(input: SettingsInvocation): Promise<SettingsResult>;
  close(input: SettingsSession): Promise<void>;
}

export type SettingsScopeProvider = ScopeProvider<SettingsScope>;

export interface SettingsEventMap {
  Changed: Record<string, never>;
}

export const SETTINGS_EVENTS = Object.freeze({
  Changed: "settings@1:Changed",
} as const);

export const SETTINGS_EDITABLE_FIELDS = Object.freeze({
  "settings@1:Changed": Object.freeze([] as readonly string[]),
} as const);

export const SETTINGS_EVENT_SCHEMAS = Object.freeze({
  "settings@1:Changed": Object.freeze({
    type: "object",
    properties: Object.freeze({}),
    additionalProperties: false,
  } satisfies JsonSchema),
} as const);
