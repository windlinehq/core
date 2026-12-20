import type { JsonSchema } from "../core.js";
import type {
  DelegationProof,
  ScopeProvider,
  ToolCallId,
  ToolErrorCode,
  ToolName,
  ToolResult,
} from "../shared.js";

export const TOOLS_SCOPE_REF = "tools@1" as const;

export type ToolIdempotency = "read_only" | "idempotent" | "non_idempotent";

export interface ToolSpec {
  name: ToolName;
  provider: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  /**
   * Suggest showing the model this tool's schema only when needed.
   * Agents may ignore the hint. Omitted means false. Discovery, invocation
   * and permission checks are unchanged.
   */
  deferred?: boolean;
  permission?: string;
  idempotency?: ToolIdempotency;
  timeoutMs?: number;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

/** Input shape for optional dynamic tool registration on bridge providers. */
export type ToolSpecInput = Omit<ToolSpec, "provider">;

export interface ToolExecutionContext {
  callId: ToolCallId;
  provider: string;
  toolName: ToolName;
  caller: string;
  ownerUserId?: string;
  sessionId?: string;
  projectId?: string;
  runId?: string;
  untrusted?: boolean;
  workspaceDir?: string;
  idempotencyKey?: string;
  signal: AbortSignal;
}

export interface ToolInvocationRequest {
  /** Set only by Agent for trusted input from the session owner. Verify the stamped caller first. */
  ownerInitiated?: boolean;
  callId: ToolCallId;
  name: ToolName;
  input: unknown;
  ownerUserId?: string;
  delegation?: DelegationProof;
  sessionId?: string;
  projectId?: string;
  runId?: string;
  untrusted?: boolean;
  workspaceDir?: string;
  idempotencyKey?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type ToolRunStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "aborted"
  | "unknown";

export interface ToolRunRecord {
  callId: ToolCallId;
  provider: string;
  toolName: ToolName;
  caller: string;
  ownerUserId?: string;
  sessionId?: string;
  runId?: string;
  idempotencyKey?: string;
  status: ToolRunStatus;
  input: unknown;
  result?: ToolResult;
  errorCode?: ToolErrorCode;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface ToolRegistration {
  spec: ToolSpecInput;
  execute(input: unknown, ctx: ToolExecutionContext): Promise<ToolResult>;
}

export interface ToolRegistrationHandle {
  readonly registered: readonly ToolName[];
  readonly provider: string;
  revoke(): Promise<void>;
}

export interface ToolListFilter {
  prefix?: string;
  tags?: string[];
  names?: ToolName[];
}

export interface ToolRunListFilter {
  sessionId?: string;
  runId?: string;
  toolName?: ToolName;
  status?: ToolRunStatus;
  limit?: number;
}

/** Consumer-facing method signatures for tools@1. */
export interface ToolsScope {
  listTools(filter?: ToolListFilter): Promise<ToolSpec[]>;
  getTool(name: ToolName): Promise<ToolSpec | null>;
  invokeTool(request: ToolInvocationRequest): Promise<ToolResult>;
  cancelToolRun(callId: ToolCallId, reason?: string): Promise<boolean>;
  getToolRun(callId: ToolCallId): Promise<ToolRunRecord | null>;
  listToolRuns(filter?: ToolRunListFilter): Promise<ToolRunRecord[]>;
  registerTools?(tools: ToolRegistration[]): Promise<ToolRegistrationHandle>;
  unregisterTools?(names: ToolName[]): Promise<void>;
}

/** Provider-side implementation contract for tools@1 (leading CallInfo stamped by core). */
export type ToolsScopeProvider = ScopeProvider<ToolsScope>;

/** Redacted advisory payload for tools@1:ToolsChanged. */
export interface ToolsChangedEventData {
  provider: string;
  reason: "added" | "removed" | "updated";
  added: ToolName[];
  removed: ToolName[];
}

export type ToolsChangedEvent = ToolsChangedEventData;

export interface ToolsEventMap {
  ToolsChanged: ToolsChangedEventData;
}

export const TOOLS_EVENTS = Object.freeze({
  ToolsChanged: "tools@1:ToolsChanged",
} as const);

export const TOOLS_EDITABLE_FIELDS = Object.freeze({
  "tools@1:ToolsChanged": Object.freeze([] as readonly string[]),
} as const);
