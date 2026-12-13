import { expect, test } from "bun:test";
import type {
  AgentScopeProvider,
  AuthScopeProvider,
  CallInfo,
  ContextHandoff,
  ContextScopeProvider,
  DeliveryMode,
  InferenceRunRequest,
  InferenceScopeProvider,
  ModelInfo,
  ModelRef,
  PluginDefinition,
  ReasoningEffort,
  ScopeContractMap,
  ScopeImplementation,
  ScopeProviderMap,
  SecretScopeProvider,
  SecretSelector,
  ToolResult,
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
const _checkContextProvider: AssertAssignable<ContextScopeProvider, ScopeImplementation> = true;
const _checkTriggersProvider: AssertAssignable<TriggersScopeProvider, ScopeImplementation> = true;

// Compile-time check: ScopeContractMap and ScopeProviderMap cover all seven scopes.
type ExpectedScopeRefs =
  | "agent@1"
  | "context@1"
  | "triggers@1"
  | "auth@1"
  | "inference@1"
  | "tools@1"
  | "secret@1";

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
  };
  const result: ToolResult = {
    content: [{ type: "text", text: "ok" }],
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
    listTools: async () => [],
    getTool: async () => null,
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
  expect(_checkContractKeys).toBe(true);
  expect(_checkProviderKeys).toBe(true);
  expect(_validDelivery).toBe("queue");
  expect(_validEffort).toBe("max");
  expect(_byId.id).toBe("sec_1");
  expect(_byName.name).toBe("api-key");
  expect(modelInfo.supportsTools).toBe(true);
  expect(result.content).toHaveLength(1);
  expect(runReq.handoff?.version).toBe(1);
  expect(pluginDef.scopes?.["auth@1"]).toBe(authProvider);
  void _invalidDelivery;
  void _invalidEffort;
  void _bothSelectors;
  void _idWithScope;
});
