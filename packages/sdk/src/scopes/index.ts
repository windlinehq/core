import { AGENT_EDITABLE_FIELDS, type AgentEventMap, type AgentScope, type AgentScopeProvider } from "./agent.js";
import { AUTH_EDITABLE_FIELDS, type AuthEventMap, type AuthScope, type AuthScopeProvider } from "./auth.js";
import { CONTEXT_EDITABLE_FIELDS, type ContextEventMap, type ContextScope, type ContextScopeProvider } from "./context.js";
import { INFERENCE_EDITABLE_FIELDS, type InferenceEventMap, type InferenceScope, type InferenceScopeProvider } from "./inference.js";
import { SECRET_EDITABLE_FIELDS, type SecretEventMap, type SecretScopeMethods, type SecretScopeProvider } from "./secret.js";
import { SETTINGS_EDITABLE_FIELDS, type SettingsEventMap, type SettingsScope, type SettingsScopeProvider } from "./settings.js";
import { TOOLS_EDITABLE_FIELDS, type ToolsEventMap, type ToolsScope, type ToolsScopeProvider } from "./tools.js";
import { TRIGGERS_EDITABLE_FIELDS, type TriggersEventMap, type TriggersScope, type TriggersScopeProvider } from "./triggers.js";

/** Maps each known @1 scope ref to its consumer-facing method interface. */
export interface ScopeContractMap {
  "agent@1": AgentScope;
  "context@1": ContextScope;
  "triggers@1": TriggersScope;
  "auth@1": AuthScope;
  "inference@1": InferenceScope;
  "tools@1": ToolsScope;
  "secret@1": SecretScopeMethods;
  "settings@1": SettingsScope;
}

/** Maps each known @1 scope ref to its provider-side implementation contract. */
export interface ScopeProviderMap {
  "agent@1": AgentScopeProvider;
  "context@1": ContextScopeProvider;
  "triggers@1": TriggersScopeProvider;
  "auth@1": AuthScopeProvider;
  "inference@1": InferenceScopeProvider;
  "tools@1": ToolsScopeProvider;
  "secret@1": SecretScopeProvider;
  "settings@1": SettingsScopeProvider;
}

/** Maps each known @1 scope ref to its event payload map. */
export interface ScopeEventMap {
  "agent@1": AgentEventMap;
  "context@1": ContextEventMap;
  "triggers@1": TriggersEventMap;
  "auth@1": AuthEventMap;
  "inference@1": InferenceEventMap;
  "tools@1": ToolsEventMap;
  "secret@1": SecretEventMap;
  "settings@1": SettingsEventMap;
}

/** Combined frozen map of RFC 6901 editableFields lists for every standard scope event. */
export const SCOPE_EDITABLE_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ...AGENT_EDITABLE_FIELDS,
  ...CONTEXT_EDITABLE_FIELDS,
  ...TRIGGERS_EDITABLE_FIELDS,
  ...AUTH_EDITABLE_FIELDS,
  ...INFERENCE_EDITABLE_FIELDS,
  ...TOOLS_EDITABLE_FIELDS,
  ...SECRET_EDITABLE_FIELDS,
  ...SETTINGS_EDITABLE_FIELDS,
});
