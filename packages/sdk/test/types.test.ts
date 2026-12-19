import { expect, test } from "bun:test";
import type {
  AgentScopeProvider,
  AgentScope,
  AgentInterruption,
  Message,
  SendInterruptionInput,
  Availability,
  AuthScopeProvider,
  CallInfo,
  ContextHandoff,
  ContextScopeProvider,
  DeliveryMode,
  IconData,
  InferenceRunRequest,
  InferenceScopeProvider,
  ItemBase,
  ModelInfo,
  ModelRef,
  Option,
  PluginDefinition,
  PluginMetadata,
  ReasoningEffort,
  ScopeContractMap,
  ScopeImplementation,
  ScopeProviderMap,
  SecretScopeProvider,
  SettingAction,
  SettingDisplay,
  SettingGroup,
  SettingInput,
  SettingValue,
  SettingsIssue,
  SettingsItem,
  SettingsSnapshot,
  SettingsScopeProvider,
  Tone,
  ValueSpec,
  SecretSelector,
  ToolResult,
  ToolSpec,
  ToolSpecInput,
  UpdateSessionPatch,
  ToolsScopeProvider,
  TriggersScopeProvider,
} from "../src/index.js";

// Compile-time check: every scope provider contract is assignable to ScopeImplementation.
type AssertAssignable<T, U> = [T] extends [U] ? true : never;

const _checkAuthProvider: AssertAssignable<AuthScopeProvider, ScopeImplementation> = true;
const _checkInferenceProvider: AssertAssignable<InferenceScopeProvider, ScopeImplementation> = true;
const _checkToolsProvider: AssertAssignable<ToolsScopeProvider, ScopeImplementation> = true;
const _checkSecretProvider: AssertAssignable<SecretScopeProvider, ScopeImplementation> = true;
const _checkAgentProvider: AssertAssignable<AgentScopeProvider, ScopeImplementation> = true;
const _optionalInterruption: AssertAssignable<undefined, AgentScope["sendInterruption"]> = true;
const _interruptionInput: Parameters<NonNullable<AgentScope["sendInterruption"]>>[0] = {
  sessionId: "parent", title: "Review finished", content: "Two changes requested.", delegation: "proof",
} satisfies SendInterruptionInput;
const _interruptionOutput: AssertAssignable<Message["interruption"], AgentInterruption | undefined> = true;
const _optionalMessageFile: AssertAssignable<undefined, AgentScope["getMessageFile"]> = true;
const _checkContextProvider: AssertAssignable<ContextScopeProvider, ScopeImplementation> = true;
const _checkTriggersProvider: AssertAssignable<TriggersScopeProvider, ScopeImplementation> = true;
const _checkSettingsProvider: AssertAssignable<SettingsScopeProvider, ScopeImplementation> = true;

const settingValue: SettingValue = { enabled: true, model: "small" };
const settingOption: Option = { value: "small", label: "Small" };
const settingSpec: ValueSpec = { type: "select", options: [settingOption] };
const settingInput: SettingInput = {
  kind: "input",
  id: "model",
  label: "Model",
  mode: "configured",
  type: "select",
  options: [settingOption],
  value: "small",
};
const settingDisplay: SettingDisplay = { kind: "display", id: "quota", label: "Quota", type: "stat", value: 3 };
const settingAction: SettingAction = { kind: "action", id: "test", label: "Test connection" };
const settingGroup: SettingGroup = { kind: "group", id: "general", label: "General", items: [settingInput] };
const settingItem: SettingsItem = settingGroup;
const settingIssue: SettingsIssue = { inputId: "model", message: "Choose a model." };
const settingTone: Tone = "warning";
const itemBase: ItemBase = { id: "model", label: "Model" };
const settingAvailability: Availability = { disabled: true, disabledReason: "Managed by policy." };
const settingSnapshot: SettingsSnapshot = {
  sessionId: "session_1",
  title: "Inference",
  sequence: 1,
  revision: 1,
  items: [settingGroup, settingDisplay, settingAction],
  dirty: [],
  conflicts: [],
  issues: [settingIssue],
  restartPending: false,
};

// Compile-time check: ScopeContractMap and ScopeProviderMap cover all eight scopes.
type ExpectedScopeRefs =
  | "agent@1"
  | "context@1"
  | "triggers@1"
  | "auth@1"
  | "inference@1"
  | "tools@1"
  | "secret@1"
  | "settings@1";

const _checkContractKeys: AssertAssignable<ExpectedScopeRefs, keyof ScopeContractMap> = true;
const _checkProviderKeys: AssertAssignable<ExpectedScopeRefs, keyof ScopeProviderMap> = true;

// Compile-time check: DeliveryMode excludes removed "steer" value.
const _validDelivery: DeliveryMode = "queue";
// @ts-expect-error steer was removed from DeliveryMode
const _invalidDelivery: DeliveryMode = "steer";

// Compile-time check: ReasoningEffort is the closed five-value union.
const _validEffort: ReasoningEffort = "max";
// @ts-expect-error provider aliases are not valid ReasoningEffort values
const _invalidEffort: ReasoningEffort = "med";

const _projectMove: UpdateSessionPatch = { projectId: "project_2" };

const _toolInput: ToolSpecInput = {
  name: "export", description: "Export a calendar", inputSchema: { type: "object" },
};
const _deferredInput: ToolSpecInput = { ..._toolInput, deferred: true };
const _deferredSpec: ToolSpec = { ..._deferredInput, provider: "calendar" };
// @ts-expect-error deferral is a boolean hint
const _invalidDeferral: ToolSpec = { ..._deferredSpec, deferred: "true" };

// Compile-time check: SecretSelector enforces id vs name mutual exclusivity.
const _byId: SecretSelector = { id: "sec_1" };
const _byName: SecretSelector = { name: "api-key", scope: { kind: "plugin", plugin: "p" } };
// @ts-expect-error id and name cannot both be specified
const _bothSelectors: SecretSelector = { id: "sec_1", name: "api-key" };
// @ts-expect-error id and scope cannot be combined
const _idWithScope: SecretSelector = { id: "sec_1", scope: { kind: "plugin", plugin: "p" } };

// Compile-time check: inference@1 exposes run() only (no generate()).
// @ts-expect-error generate() was removed from inference@1
type _NoGenerate = ScopeContractMap["inference@1"]["generate"];

test("plugin icons and agent project icons share the same image contract", () => {
  const icon: IconData = { mimeType: "image/svg+xml", data: "PHN2Zy8+" };
  const plugin: PluginMetadata = { name: "example", icon };
  const input: Parameters<AgentScope["createProject"]>[0] = {
    name: "Demo", icon: plugin.icon, workspaceDir: "/tmp", delegation: "proof",
  };
  const patch: Parameters<AgentScope["updateProject"]>[1] = { icon: null };
  expect(input.icon).toBe(icon);
  expect(patch.icon).toBeNull();
});

test("type-level contract assertions compile cleanly", () => {
  const model: ModelRef = { provider: "windline-codex", model: "gpt-5", effort: "high", fast: true };
  const modelInfo: ModelInfo = {
    provider: "windline-codex",
    id: "gpt-5",
    label: "GPT-5",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    metadata: { visibility: "list", hidden: false },
  };
  const result: ToolResult = {
    content: [{ type: "text", text: "ok" }],
    attachments: [{ name: "hello.txt", mimeType: "text/plain", data: "aGk=" }],
    isError: false,
  };
  const handoff: ContextHandoff = {
    version: 1,
    sessionId: "sess_1",
    target: model,
    entries: [
      {
        id: "msg_1",
        seq: 1,
        role: "user",
        kind: "message",
        status: "completed",
        parts: [{ type: "text", text: "hello" }],
        hash: "0".repeat(64),
        createdAt: 1_700_000_000_000,
      },
    ],
    input: { fromEntryId: "msg_1" },
    tools: [],
  };
  const runReq: InferenceRunRequest = {
    model: model.model,
    handoff,
  };

  const authProvider: AuthScopeProvider = {
    describe: (_call: CallInfo) => ({ id: "p", label: "P", flow: "credentials" }),
    beginLogin: async (_call) => ({ challengeId: "c1", flow: "credentials", expiresAt: 1 }),
    completeLogin: async (_call, _input) => ({
      token: "wlt_x",
      tokenId: "t1",
      userId: "alice",
      provider: "p",
      externalId: "ext1",
      authenticatedAt: 1,
      expiresAt: 2,
    }),
    attachUser: async () => {},
    detachUser: async () => {},
  };

  const toolsProvider: ToolsScopeProvider = {
    listTools: async () => [_deferredSpec],
    getTool: async (_call, name) => name === _deferredSpec.name ? _deferredSpec : null,
    invokeTool: async () => result,
    cancelToolRun: async () => false,
    getToolRun: async () => null,
    listToolRuns: async () => [],
  };

  const pluginDef: PluginDefinition = {
    init() {},
    scopes: { "auth@1": authProvider, "tools@1": toolsProvider },
  };

  expect(_checkAuthProvider).toBe(true);
  expect(_checkInferenceProvider).toBe(true);
  expect(_checkToolsProvider).toBe(true);
  expect(_checkSecretProvider).toBe(true);
  expect(_checkAgentProvider).toBe(true);
  expect(_checkContextProvider).toBe(true);
  expect(_checkTriggersProvider).toBe(true);
  expect(_checkSettingsProvider).toBe(true);
  expect(_checkContractKeys).toBe(true);
  expect(_checkProviderKeys).toBe(true);
  expect(_validDelivery).toBe("queue");
  expect(_validEffort).toBe("max");
  expect(_byId.id).toBe("sec_1");
  expect(_byName.name).toBe("api-key");
  expect(modelInfo.supportsTools).toBe(true);
  expect(result.content).toHaveLength(1);
  expect(runReq.handoff?.version).toBe(1);
  expect(settingSpec.type).toBe("select");
  expect(settingInput.value).toBe("small");
  expect(settingDisplay.value).toBe(3);
  expect(settingAction.kind).toBe("action");
  expect(settingItem.id).toBe("general");
  expect(settingSnapshot.issues[0].message).toBe("Choose a model.");
  expect(settingValue.enabled).toBe(true);
  expect(settingTone).toBe("warning");
  expect(itemBase.label).toBe("Model");
  expect(settingAvailability.disabled).toBe(true);
  expect(pluginDef.scopes?.["auth@1"]).toBe(authProvider);
  void _invalidDelivery;
  void _invalidEffort;
  void _bothSelectors;
  void _idWithScope;
});
