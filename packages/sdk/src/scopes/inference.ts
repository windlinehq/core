import type { JsonSchema } from "../core.js";
import type {
  DelegationProof,
  ModelInfo,
  ModelRef,
  ReasoningEffort,
  ScopeProvider,
  TokenUsage,
  ToolErrorCode,
  ToolMediationMode,
  ToolResult,
  ToolResultPart,
} from "../shared.js";

export const INFERENCE_SCOPE_REF = "inference@1" as const;

export interface NativeToolInfo {
  name: string;
  description?: string;
  canDisable: boolean;
  enabledByDefault: boolean;
}

export interface ProviderCapabilities {
  /** Advisory, user-facing explanation for unavailable turns. Always authorize again at dispatch. */
  runBlockedReason?: string;
  provider: string;
  label: string;
  supportsStreaming: boolean;
  supportsTools: boolean;
  supportsStructuredOutput: boolean;
  supportsImages: boolean;
  canDisableNativeTools: boolean;
  nativeToolsDisabled: boolean;
  unmediatedNativeTools: NativeToolInfo[];
  triggersOwnCompaction: boolean;
  exposesCompactionBoundary: boolean;
  supportsNativeCompaction?: boolean;
}

export type CompactionOwner = "plugin" | "harness";

export interface InferenceCompactRequest {
  handoff: ContextHandoff;
  model: string;
  runId?: string;
  ownerUserId?: string;
  workspaceDir?: string;
  trigger: "auto" | "overflow" | "manual";
  instructions?: string;
}

export interface InferenceCompactOptions {
  signal?: AbortSignal;
}

export type InferenceCompactResult =
  | { status: "compacted"; report: CompactionReport }
  | { status: "unavailable" };

export interface InferenceToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export type InferenceToolResult = ToolResult;

export interface InferenceToolBridge {
  list(): InferenceToolSpec[];
  call(
    callId: string,
    name: string,
    input: unknown,
    signal: AbortSignal,
  ): Promise<InferenceToolResult>;
}

export type InferenceMessageRole = "user" | "assistant" | "system" | "tool";

export interface InferenceProviderHint {
  provider: string;
  model: string;
  data: unknown;
}

export type InferenceMessagePart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "image"; data: string; mimeType: string; name?: string }
  | { type: "file"; data: string; mimeType: string; name?: string }
  | { type: "tool_call"; callId: string; name: string; input: unknown; mediation?: ToolMediationMode }
  | {
      type: "tool_result";
      callId: string;
      name: string;
      content: ToolResultPart[];
      isError?: boolean;
      errorCode?: ToolErrorCode;
      cancelled?: boolean;
    }
  | {
      type: "compaction";
      owner: CompactionOwner;
      provider?: string;
      ownerPluginId?: string;
      summary?: string | null;
      coversThroughMessageId: string;
    };

export interface InferenceMessage {
  id: string;
  role: InferenceMessageRole;
  parts: InferenceMessagePart[];
  untrusted?: boolean;
  providerHint?: InferenceProviderHint;
}

export interface HandoffAttachmentRefPart {
  type: "attachment_ref";
  attachmentId: string;
  kind: "image" | "file";
  mimeType: string;
  name?: string;
  sizeBytes: number;
}

export type HandoffEntryPart =
  | Exclude<InferenceMessagePart, { type: "image" } | { type: "file" }>
  | HandoffAttachmentRefPart;

export type HandoffEntryKind = "message" | "compaction";
export type HandoffEntryStatus = "completed" | "interrupted" | "cancelled";

export interface HandoffEntryOrigin {
  provider: string;
  model: string;
  runId?: string;
}

export interface HandoffEntry {
  id: string;
  seq: number;
  role: InferenceMessageRole;
  kind: HandoffEntryKind;
  status: HandoffEntryStatus;
  parts: HandoffEntryPart[];
  untrusted?: boolean;
  hash: string;
  origin?: HandoffEntryOrigin;
  createdAt: number;
}

export interface HandoffPrevious {
  provider: string;
  model: string;
  runId?: string;
  lastEntryId: string;
  providerChanged: boolean;
  modelChanged: boolean;
}

export interface HandoffEstimates {
  systemPromptTokens?: number;
  toolSchemaTokens?: number;
  inputTokens?: number;
}

/**
 * Stateless session context handoff object passed on every session turn.
 * Built by the caller from its stored history and never emitted on core events.
 */
export interface ContextHandoff {
  version: 1;
  sessionId: string;
  runId?: string;
  target: ModelRef;
  previous?: HandoffPrevious;
  entries: HandoffEntry[];
  /** run() always sets this. Between-turn compact() omits it because there is no new input. */
  input?: { fromEntryId: string };
  tools: InferenceToolSpec[];
  systemPromptHash?: string;
  estimates?: HandoffEstimates;
}

/** Resolves a handoff attachment_ref to JSON-safe base64 bytes on demand. */
export interface InferenceAttachmentResolver {
  read(attachmentId: string, signal: AbortSignal): Promise<{ data: string; mimeType: string }>;
}

/** Provider-triggered compaction report delivered privately to the caller (never on core events). */
export interface CompactionReport {
  owner: "harness";
  provider: string;
  ownerPluginId?: string;
  summary?: string | null;
  coversThroughMessageId: string;
  tokensBefore?: number;
  tokensAfter?: number;
  usage?: TokenUsage;
}

export type InferenceErrorCode =
  | "context_overflow"
  | "rate_limit"
  | "auth"
  | "permission_denied"
  | "model_not_found"
  | "invalid_request"
  | "cancelled"
  | "provider_unavailable"
  | "provider_error";

export const INFERENCE_ERROR_CODES = Object.freeze({
  context_overflow: "context_overflow",
  rate_limit: "rate_limit",
  auth: "auth",
  permission_denied: "permission_denied",
  model_not_found: "model_not_found",
  invalid_request: "invalid_request",
  cancelled: "cancelled",
  provider_unavailable: "provider_unavailable",
  provider_error: "provider_error",
} as const satisfies Record<InferenceErrorCode, InferenceErrorCode>);

export interface InferenceError {
  code: InferenceErrorCode;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
  providerCode?: string;
}

export type InferenceFinishReason = "stop" | "length" | "cancelled" | "error";

export type InferenceStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | {
      type: "tool_call_start";
      callId: string;
      name: string;
      input: unknown;
      mediation: ToolMediationMode;
    }
  | {
      type: "tool_call_end";
      callId: string;
      name: string;
      mediation: ToolMediationMode;
      result: InferenceToolResult;
    }
  | { type: "usage"; usage: TokenUsage }
  | { type: "compaction"; report: CompactionReport }
  | {
      type: "finish";
      reason: InferenceFinishReason;
      effortUsed?: ReasoningEffort;
      structuredOutput?: unknown;
      usage?: TokenUsage;
      error?: InferenceError;
    };

/**
 * Serializable request payload for inference@1:run().
 * Callers must supply exactly one of messages (one-shot callers) or handoff (session callers).
 */
export interface InferenceRunRequest {
  runId?: string;
  ownerUserId?: string;
  delegation?: DelegationProof;
  cacheKey?: string;
  workspaceDir?: string;
  model: string;
  effort?: ReasoningEffort;
  fast?: boolean;
  systemPrompt?: string;
  messages?: InferenceMessage[];
  handoff?: ContextHandoff;
  maxOutputTokens?: number;
  outputSchema?: JsonSchema;
  allowNativeTools?: boolean;
}

export interface InferenceRunOptions {
  /**
   * Register only while this exact turn accepts additional user text. Resolve
   * once accepted, reject on failure, and unregister with undefined on exit.
   * Never start another turn or interrupt the current one to emulate steering.
   */
  registerSteer?: (handler: ((text: string) => Promise<void>) | undefined) => void;
  tools?: InferenceToolBridge;
  /**
   * Ask the caller to approve one native operation. Only an explicit true grants consent.
   * Set metadata.nativeTool to the stable, provider-local operation name for Agent's
   * exact-match Auto rules. Never use model-supplied text as that name.
   */
  requestApproval?: (
    request: { prompt: string; toolCallId?: string; metadata?: Record<string, unknown> },
    signal?: AbortSignal,
  ) => Promise<boolean>;
  /** Ask a non-secret question. Returns a selected label, free text, or undefined on cancellation. */
  requestUserInput?: (
    request: { prompt: string; toolCallId: string; options?: { label: string; description?: string }[] },
    signal?: AbortSignal,
  ) => Promise<string | undefined>;
  attachments?: InferenceAttachmentResolver;
  onEvent?: (event: InferenceStreamEvent) => void;
  signal?: AbortSignal;
}

export interface InferenceRunResult {
  reason: InferenceFinishReason;
  text: string;
  reasoning?: string;
  effortUsed?: ReasoningEffort;
  structuredOutput?: unknown;
  usage?: TokenUsage;
  compactions?: CompactionReport[];
  providerHint?: InferenceProviderHint;
  error?: InferenceError;
}

/** Consumer-facing method signatures for inference@1. */
export interface InferenceScope {
  getCapabilities(): Promise<ProviderCapabilities>;
  listModels(): Promise<ModelInfo[]>;
  run(req: InferenceRunRequest, opts?: InferenceRunOptions): Promise<InferenceRunResult>;
  compact?(req: InferenceCompactRequest, opts?: InferenceCompactOptions): Promise<InferenceCompactResult>;
}

/** Provider-side implementation contract for inference@1 (leading CallInfo stamped by core). */
export type InferenceScopeProvider = ScopeProvider<InferenceScope>;

/** Redacted public payload for inference@1:RunStart. */
export interface InferenceRunStartEvent {
  provider: string;
  runId?: string;
  caller: string;
  ownerUserId?: string;
  model: string;
  effort?: ReasoningEffort;
  fast?: boolean;
  maxOutputTokens?: number;
  messageCount: number;
  hasSystemPrompt: boolean;
  hasTools: boolean;
  hasOutputSchema: boolean;
  allowNativeTools: boolean;
}

/** Redacted public EventEnd.result for inference@1:RunStart. */
export interface InferenceRunEndSummary {
  reason: InferenceFinishReason;
  effortUsed?: ReasoningEffort;
  usage?: TokenUsage;
  compactionCount?: number;
  error?: {
    code: InferenceErrorCode;
    retryable: boolean;
    retryAfterMs?: number;
  };
}

/** Redacted public payload for inference@1:Compaction. */
export interface InferenceCompactionEvent {
  owner: "harness";
  provider: string;
  runId?: string;
  caller: string;
  ownerUserId?: string;
  coversThroughMessageId: string;
  tokensBefore?: number;
  tokensAfter?: number;
  usage?: TokenUsage;
}

export interface InferenceEventMap {
  RunStart: InferenceRunStartEvent;
  Compaction: InferenceCompactionEvent;
}

export const INFERENCE_EVENTS = Object.freeze({
  RunStart: "inference@1:RunStart",
  Compaction: "inference@1:Compaction",
} as const);

export const INFERENCE_EDITABLE_FIELDS = Object.freeze({
  "inference@1:RunStart": Object.freeze([
    "/model",
    "/effort",
    "/fast",
    "/maxOutputTokens",
  ] as readonly string[]),
  "inference@1:Compaction": Object.freeze([] as readonly string[]),
} as const);
