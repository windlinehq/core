import type { CallInfo, SignedDelegation } from "./core.js";

/** Core user identifier. */
export type UserId = string;

/**
 * Serialized single-hop signed delegation string (SignedDelegation["delegation"]).
 * Authorizes a single named plugin; core does not chain or re-delegate proofs.
 */
export type DelegationProof = SignedDelegation["delegation"];

/** Closed canonical reasoning effort levels shared across inference@1 and agent@1. */
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export const REASONING_EFFORTS = Object.freeze([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const);

/** Message and tool execution delivery modes shared across agent@1 and triggers@1. */
export type DeliveryMode = "queue" | "interrupt";

export const DELIVERY_MODES = Object.freeze([
  "queue",
  "interrupt",
] as const);

/** Model selection reference shared across agent@1 and inference@1. */
export interface ModelRef {
  provider: string;
  model: string;
  effort?: ReasoningEffort;
  fast?: boolean;
}

/** Model descriptor returned by inference@1:listModels and agent@1:listModels. */
export interface ModelInfo {
  /** Advisory, user-facing explanation for unavailable turns. Always authorize again at dispatch. */
  runBlockedReason?: string;
  provider: string;
  id: string;
  label: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsTools: boolean;
  supportsStreaming?: boolean;
  supportsStructuredOutput?: boolean;
  supportsImages?: boolean;
  supportsFast?: boolean;
  efforts?: ReasoningEffort[];
  metadata?: Record<string, unknown> & {
    /** Upstream picker visibility when the model provider exposes it. */
    visibility?: "list" | "hide" | "none";
    /** Compatibility flag used by providers whose catalog exposes a hidden boolean. */
    hidden?: boolean;
  };
}

/** Canonical token usage accounting shared across inference@1 and agent@1. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  contextTokens?: number;
  /** Effective capacity reported for this turn, in tokens. */
  contextWindow?: number;
}

/** Whether a tool call was mediated through Windline or executed natively by an inference harness. */
export type ToolMediationMode = "windline" | "native";

/** Provider-local tool name. */
export type ToolName = string;

/** Unique identifier for a single tool invocation. */
export type ToolCallId = string;

/** JSON-safe tool result content part shared across tools@1, agent@1, and inference@1. */
export type ToolResultPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; uri: string; text?: string; mimeType?: string };

/** Closed union of machine-readable tool error codes. */
export type ToolErrorCode =
  | "TOOL_NOT_FOUND"
  | "TOOL_INVALID_INPUT"
  | "TOOL_INVALID_OUTPUT"
  | "TOOL_RUN_CANCELLED"
  | "TOOL_PERMISSION_DENIED"
  | "TOOL_TIMEOUT"
  | "TOOL_ABORTED"
  | "TOOL_EXECUTION_ERROR"
  | "TOOL_PROVIDER_UNLOADED"
  | "TOOL_PROVIDER_KIA"
  | "TOOL_PROVIDER_MIA"
  | "TOOL_OUTCOME_UNKNOWN";

export const TOOL_ERROR_CODES = Object.freeze({
  TOOL_NOT_FOUND: "TOOL_NOT_FOUND",
  TOOL_INVALID_INPUT: "TOOL_INVALID_INPUT",
  TOOL_INVALID_OUTPUT: "TOOL_INVALID_OUTPUT",
  TOOL_RUN_CANCELLED: "TOOL_RUN_CANCELLED",
  TOOL_PERMISSION_DENIED: "TOOL_PERMISSION_DENIED",
  TOOL_TIMEOUT: "TOOL_TIMEOUT",
  TOOL_ABORTED: "TOOL_ABORTED",
  TOOL_EXECUTION_ERROR: "TOOL_EXECUTION_ERROR",
  TOOL_PROVIDER_UNLOADED: "TOOL_PROVIDER_UNLOADED",
  TOOL_PROVIDER_KIA: "TOOL_PROVIDER_KIA",
  TOOL_PROVIDER_MIA: "TOOL_PROVIDER_MIA",
  TOOL_OUTCOME_UNKNOWN: "TOOL_OUTCOME_UNKNOWN",
} as const satisfies Record<ToolErrorCode, ToolErrorCode>);

/** Structured tool invocation result shared across tools@1, agent@1, and inference@1. */
export interface ToolResult {
  content: ToolResultPart[];
  /**
   * Files for the conversation, returned by tools@1 providers. Data is standard
   * base64. Agent stores successful outputs as assistant file parts and strips
   * this field before returning the result to inference or saving run metadata.
   */
  attachments?: { name: string; mimeType: string; data: string }[];
  isError?: boolean;
  errorCode?: ToolErrorCode;
  cancelled?: boolean;
}

/** Transforms a consumer-facing scope method signature into its provider-side signature with leading CallInfo. */
export type ScopeMethodFn<Fn> = Fn extends (...args: infer Args) => infer Return
  ? (call: CallInfo, ...args: Args) => Return | Awaited<Return>
  : never;

/** Transforms a consumer-facing scope method interface into the provider implementation shape core expects. */
export type ScopeProvider<Methods extends object> = {
  [K in keyof Methods]: ScopeMethodFn<Exclude<Methods[K], undefined>>;
};
