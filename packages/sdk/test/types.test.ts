import { expect, test } from "bun:test";
import type {
  AgentScopeProvider,
  AgentScope,
  AgentInterruption,
  Message,
  SendInterruptionInput,
  AuthScopeProvider,
  BackgroundExecutionContext,
  CallInfo,
  ConfigPath,
  ConfigPatch,
  ConfigField,
  ContextHandoff,
  ContextScopeProvider,
  DeliveryMode,
  IconData,
  InferenceRunOptions,
  InferenceRunRequest,
  InferenceScopeProvider,
  ModelInfo,
  ModelRef,
  PluginCliHost,
  PluginContext,
  PluginDefinition,
  PluginMetadata,
  PluginRunInvocation,
  ProjectConfigResult,
  ReasoningEffort,
  ScopeContractMap,
  ScopeEventMap,
  ScopeImplementation,
  ScopeProviderMap,
  SecretScopeProvider,
  SecretSelector,
  ToolResult,
  ToolSpec,
  ToolSpecInput,
  UpdateSessionPatch,
  ToolsScopeProvider,
} from "../src/index.js";

// Compile-time check: every scope provider contract is assignable to ScopeImplementation.
type AssertAssignable<T, U> = [T] extends [U] ? true : never;

const _checkAuthProvider: AssertAssignable<AuthScopeProvider, ScopeImplementation> = true;
const _checkInferenceProvider: AssertAssignable<InferenceScopeProvider, ScopeImplementation> = true;
const _checkToolsProvider: AssertAssignable<ToolsScopeProvider, ScopeImplementation> = true;
const _checkSecretProvider: AssertAssignable<SecretScopeProvider, ScopeImplementation> = true;
const _checkAgentProvider: AssertAssignable<AgentScopeProvider, ScopeImplementation> = true;
const _optionalSteer: AssertAssignable<undefined, AgentScope["steerRun"]> = true;
const _steerInput: Parameters<NonNullable<AgentScope["steerRun"]>> = [
  "session", "run", { delegation: "proof", text: "Use the staging database." },
];
const _registerSteer: NonNullable<InferenceRunOptions["registerSteer"]> = (handler) => {
  if (handler) void handler("Use the staging database.");
};
const _optionalInterruption: AssertAssignable<undefined, AgentScope["sendInterruption"]> = true;
const _interruptionInput: Parameters<NonNullable<AgentScope["sendInterruption"]>>[0] = {
  sessionId: "parent", title: "Review finished", content: "Two changes requested.", delegation: "proof",
} satisfies SendInterruptionInput;
const _interruptionOutput: AssertAssignable<Message["interruption"], AgentInterruption | undefined> = true;
const _principalRead: Parameters<AgentScope["getSession"]>[1] = { principalUserId: "writer" };
const _principalReply: Parameters<AgentScope["respondToInteraction"]>[1] = {
  ..._principalRead, sessionId: "session", runId: "run", approved: true,
};
// @ts-expect-error Session auth cannot combine the two identities.
const _mixed: Parameters<AgentScope["getSessionMessages"]>[1] = { principalUserId: "writer", delegation: "proof" };
// @ts-expect-error Sender authentication does not grant session administration.
const _principalDelete: Parameters<AgentScope["deleteSession"]>[1] = _principalRead;
const _optionalTransfer: AssertAssignable<undefined, AgentScope["transferSession"]> = true;
// @ts-expect-error A channel principal cannot authorize ownership transfers.
const _principalTransfer: Parameters<NonNullable<AgentScope["transferSession"]>>[2] = _principalRead;
const _optionalMessageFile: AssertAssignable<undefined, AgentScope["getMessageFile"]> = true;
const _optionalGetProjectConfig: AssertAssignable<undefined, AgentScope["getProjectConfig"]> = true;
const _optionalPatchProjectConfig: AssertAssignable<undefined, AgentScope["patchProjectConfig"]> = true;
const _checkContextProvider: AssertAssignable<ContextScopeProvider, ScopeImplementation> = true;

// Compile-time check: ScopeContractMap and ScopeProviderMap cover all six scopes.
type ExpectedScopeRefs =
  | "agent@1"
  | "context@1"
  | "auth@1"
  | "inference@1"
  | "tools@1"
  | "secret@1";

const _checkContractKeys: AssertAssignable<ExpectedScopeRefs, keyof ScopeContractMap> = true;
const _checkProviderKeys: AssertAssignable<ExpectedScopeRefs, keyof ScopeProviderMap> = true;

const _onlyContracts: AssertAssignable<keyof ScopeContractMap, ExpectedScopeRefs> = true;
const _onlyProviders: AssertAssignable<keyof ScopeProviderMap, ExpectedScopeRefs> = true;
const _onlyEvents: AssertAssignable<keyof ScopeEventMap, ExpectedScopeRefs> = true;
const _background: BackgroundExecutionContext = {
  backgroundId: "job", grantId: "grant", backgroundOwnerUserId: "owner", allowedPermissions: ["inference.run"],
};
const _backgroundInput = {
  sessionId: "session", title: "Done", content: "Ready", backgroundContext: _background,
} satisfies SendInterruptionInput;

// Compile-time check: DeliveryMode excludes removed "steer" value.
const _validDelivery: DeliveryMode = "queue";
// @ts-expect-error steer was removed from DeliveryMode
const _invalidDelivery: DeliveryMode = "steer";

// Compile-time check: ReasoningEffort is the closed five-value union.
const _validEffort: ReasoningEffort = "max";
// @ts-expect-error provider aliases are not valid ReasoningEffort values
const _invalidEffort: ReasoningEffort = "med";

const _projectMove: UpdateSessionPatch = { projectId: "project_2" };
const _projectConfigPatch: ConfigPatch = { defaultModel: null };
const _projectConfigResult: ProjectConfigResult = { revision: null, overrides: {}, writable: false };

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

  const _optionalCliHost: AssertAssignable<undefined, PluginRunInvocation["cli"]> = true;
  const _cliHostContract: AssertAssignable<PluginCliHost | undefined, PluginRunInvocation["cli"]> = true;
  const _optionalCliInvocation: AssertAssignable<undefined, PluginContext["cliInvocation"]> = true;
  const _cliInvocationContract: AssertAssignable<boolean | undefined, PluginContext["cliInvocation"]> = true;
  expect(_optionalCliHost).toBe(true);
  expect(_cliHostContract).toBe(true);
  expect(_optionalCliInvocation).toBe(true);
  expect(_cliInvocationContract).toBe(true);
  expect(_checkAuthProvider).toBe(true);
  expect(_checkInferenceProvider).toBe(true);
  expect(_checkToolsProvider).toBe(true);
  expect(_checkSecretProvider).toBe(true);
  expect(_checkAgentProvider).toBe(true);
  expect(_checkContextProvider).toBe(true);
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

test("config extensions describe options and actions without providing a scope", async () => {
  const fields: ConfigField[] = [
    { control: "model", options: "modelRefs" },
    { control: "models", options: "modelKeys" },
    { control: "tools", options: "toolNames" },
  ];
  const _collections = [
    { control: "json", collection: { itemTitle: "Route", labelFields: ["spaceId", "senderId"] } },
    { collection: { itemTitle: "Channel", keyTitle: "Channel ID", defaultsKey: "*" }, options: "channels.{key}" },
    { control: "session" },
    { lines: true },
    // @ts-expect-error A collection needs a singular item title.
    { collection: { keyTitle: "Channel ID" } },
  ] satisfies ConfigField[];
  const plugin: PluginDefinition = {
    init(context) {
      const initial = context.config.get();
      const channel: ConfigPath = ["guilds", "100", "channels", "200"];
      const read = context.config.getPath(channel);
      const bind = (id: string): Promise<boolean> =>
        context.config.set([...channel, "sessionId"], id, { ifAbsent: true });
      const remove = (): Promise<boolean> => context.config.unset(["routes", 0]);
      void [read, bind, remove];
      const stop = context.config.onChange((next, previous) => {
        if (next.region !== previous.region) context.log("Region changed");
      });
      if (initial.enabled === false) stop();
    },
    config: {
      describe({ values }) {
        return {
          options: {
            regions: [{ label: "West", value: { id: "west" } }],
            modelRefs: [{ label: "Small", value: { provider: "demo", model: "small" }, efforts: ["low"], supportsFast: true }],
            modelKeys: [{ provider: "demo", label: "Small", value: "demo/small" }],
            toolNames: [{ provider: "files", label: "Read", value: "files/read" }],
          },
          actions: [{ id: "connect", title: "Connect", disabled: !values.region }],
          displays: [{ title: "Status", text: "Offline" }],
        };
      },
      action({ id, input }) {
        if (id !== "connect" || input.cancel) throw new Error("Cancelled");
      },
    },
  };
  const data = await plugin.config!.describe!({ values: { region: "west" }, userId: "alice" });
  expect(data.actions?.[0].disabled).toBe(false);
  expect(data.options?.regions[0].value).toEqual({ id: "west" });
  for (const field of fields) expect(data.options?.[field.options!]).toHaveLength(1);
});
