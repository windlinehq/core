import type { DelegationProof, DeliveryMode, ScopeProvider } from "../shared.js";

export const TRIGGERS_SCOPE_REF = "triggers@1" as const;

/** Default cascade depth cap across chained event triggers. */
export const DEFAULT_TRIGGER_CASCADE_DEPTH = 3;

/** Well-known machine error codes defined by the triggers@1 contract. */
export const TRIGGER_ERROR_CODES = Object.freeze({
  CASCADE_LIMIT_EXCEEDED: "cascade_limit_exceeded",
  OVERLAP_SKIPPED: "overlap_skipped",
} as const);

export type KnownTriggerErrorCode =
  (typeof TRIGGER_ERROR_CODES)[keyof typeof TRIGGER_ERROR_CODES];

export type TriggerId = string;
export type TriggerRunId = string;
export type TriggerGrantId = string;

export type TriggerKind = "cron" | "once" | "event" | "external";

export type TriggerStatus =
  | "active"
  | "paused"
  | "completed"
  | "disabled_revoked";

export interface CronSource {
  kind: "cron";
  expression: string;
  timezone?: string;
}

export interface OnceSource {
  kind: "once";
  runAt: string;
  deleteAfterFire?: boolean;
  maxDelayMs?: number;
}

export interface EventSource {
  kind: "event";
  eventKey: string;
  includeCancelled?: boolean;
  includeFailed?: boolean;
  match?: Record<string, string | number | boolean | null>;
  cooldownMs?: number;
}

export interface ExternalSource {
  kind: "external";
  ingressPlugin: string;
  sourceKey: string;
  allowUnverified?: boolean;
  metadata?: Record<string, unknown>;
}

export type TriggerSource =
  | CronSource
  | OnceSource
  | EventSource
  | ExternalSource;

export interface AgentPromptAction {
  kind: "agent_prompt";
  delivery?: DeliveryMode;
  promptTemplate: string;
}

export interface ToolCallAction {
  kind: "tool_call";
  toolName: string;
  input: Record<string, unknown>;
  delivery?: DeliveryMode;
}

export type TriggerAction =
  | AgentPromptAction
  | ToolCallAction;

export type TriggerActionKind = TriggerAction["kind"];

export interface TriggerAuthorityInput {
  delegation: DelegationProof;
  allowedPermissions: string[];
  deniedPermissions?: string[];
  allowWildcardOnExternal?: boolean;
  expiresAt?: number;
}

/** Public-safe authority view returned on Trigger records (never includes tokens or raw DelegationProof). */
export interface TriggerAuthority {
  readonly grantId: TriggerGrantId;
  readonly delegationId: string;
  readonly triggerOwnerUserId: string;
  readonly sessionOwnerUserId: string;
  readonly caller: string;
  readonly allowedPermissions: readonly string[];
  readonly deniedPermissions: readonly string[];
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly revokedAt?: number;
}

export type MissedRunPolicy = "skip" | "run_once" | "run_all";
export type OverlapPolicy = "skip" | "queue" | "allow" | "cancel_previous";

export interface TriggerPolicy {
  missedRun?: MissedRunPolicy;
  maxCatchUp?: number;
  overlap?: OverlapPolicy;
  maxQueueDepth?: number;
  maxConcurrent?: number;
  timeoutMs?: number;
}

export type ResolvedTriggerPolicy = Required<Pick<TriggerPolicy, "missedRun" | "overlap">> & TriggerPolicy;

export interface Trigger {
  id: TriggerId;
  sessionId: string;
  name: string;
  description?: string;
  status: TriggerStatus;
  source: TriggerSource;
  action: TriggerAction;
  authority: TriggerAuthority;
  policy: ResolvedTriggerPolicy;
  nextRunAt?: string;
  lastRunAt?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface TriggerPayloadSourceEvent {
  scope: string;
  event: string;
  emitter: string;
}

export interface TriggerPayloadExternalMeta {
  ingressPlugin: string;
  sourceKey: string;
  verified: boolean;
  headers?: Record<string, string>;
}

/** Internal delivery envelope assembled by triggers@1 when dispatching to agent@1 (never broadcast on events). */
export interface TriggerPayload {
  readonly untrusted?: boolean;
  readonly triggerId: TriggerId;
  readonly triggerKind: TriggerKind;
  readonly firedAt: string;
  readonly deliveryId?: string;
  readonly sourceEvent?: TriggerPayloadSourceEvent;
  readonly externalMeta?: TriggerPayloadExternalMeta;
  readonly data?: unknown;
}

export type TriggerRunStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped"
  | "denied"
  | "interrupted"
  | "unknown";

export type TriggerRunReason = "scheduled" | "event" | "external" | "manual" | "catch_up";

export interface TriggerRunRecord {
  runId: TriggerRunId;
  triggerId: TriggerId;
  sessionId: string;
  agentRunId?: string;
  toolCallId?: string;
  status: TriggerRunStatus;
  reason: TriggerRunReason;
  triggerOwnerUserId: string;
  sessionOwnerUserId: string;
  grantId: TriggerGrantId;
  untrusted?: boolean;
  deliveryId?: string;
  errorCode?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface ExternalDeliveryInput {
  sourceKey: string;
  deliveryId?: string;
  verified: boolean;
  headers?: Record<string, string>;
  data: unknown;
}

export interface ExternalDeliveryResult {
  matchedTriggerIds: TriggerId[];
  runIds: TriggerRunId[];
  deduplicated?: boolean;
}

export interface CreateTriggerInput {
  sessionId: string;
  name: string;
  description?: string;
  source: TriggerSource;
  action: TriggerAction;
  authority: TriggerAuthorityInput;
  policy?: TriggerPolicy;
  paused?: boolean;
  metadata?: Record<string, unknown>;
}

export interface UpdateTriggerPatch {
  name?: string;
  description?: string;
  source?: TriggerSource;
  action?: TriggerAction;
  authority?: TriggerAuthorityInput;
  policy?: TriggerPolicy;
  metadata?: Record<string, unknown>;
}

export interface TriggerListFilter {
  sessionId?: string;
  kind?: TriggerKind;
  status?: TriggerStatus;
  triggerOwnerUserId?: string;
  sessionOwnerUserId?: string;
  caller?: string;
  sourceKey?: string;
  eventKey?: string;
  limit?: number;
  cursor?: string;
}

export interface TriggerAuthOptions {
  delegation: DelegationProof;
}

export interface ListTriggersResult {
  triggers: Trigger[];
  nextCursor?: string;
}

export interface PauseTriggerOptions extends TriggerAuthOptions {
  reason?: string;
}

export interface RenewTriggerGrantOptions {
  resume?: boolean;
}

export interface FireTriggerOptions extends TriggerAuthOptions {
  data?: unknown;
  ignorePaused?: boolean;
}

export interface CancelTriggerRunOptions extends TriggerAuthOptions {
  reason?: string;
}

export interface TriggerRunListFilter {
  triggerId?: TriggerId;
  sessionId?: string;
  status?: TriggerRunStatus;
  limit?: number;
  cursor?: string;
}

export interface ListTriggerRunsResult {
  runs: TriggerRunRecord[];
  nextCursor?: string;
}

/** Consumer-facing method signatures for triggers@1. */
export interface TriggersScope {
  createTrigger(input: CreateTriggerInput): Promise<Trigger>;
  listTriggers(
    filter: TriggerListFilter | undefined,
    opts: TriggerAuthOptions,
  ): Promise<ListTriggersResult>;
  getTrigger(triggerId: TriggerId, opts: TriggerAuthOptions): Promise<Trigger | null>;
  updateTrigger(
    triggerId: TriggerId,
    patch: UpdateTriggerPatch,
    opts: TriggerAuthOptions,
  ): Promise<Trigger>;
  deleteTrigger(triggerId: TriggerId, opts: TriggerAuthOptions): Promise<void>;
  pauseTrigger(triggerId: TriggerId, opts: PauseTriggerOptions): Promise<Trigger>;
  resumeTrigger(triggerId: TriggerId, opts: TriggerAuthOptions): Promise<Trigger>;
  renewTriggerGrant(
    triggerId: TriggerId,
    authority: TriggerAuthorityInput,
    opts?: RenewTriggerGrantOptions,
  ): Promise<Trigger>;
  listSupportedEventKeys(): Promise<string[]>;
  fireTrigger(triggerId: TriggerId, opts: FireTriggerOptions): Promise<TriggerRunRecord>;
  cancelTriggerRun(runId: TriggerRunId, opts: CancelTriggerRunOptions): Promise<boolean>;
  getTriggerRun(runId: TriggerRunId, opts: TriggerAuthOptions): Promise<TriggerRunRecord | null>;
  listTriggerRuns(
    filter: TriggerRunListFilter | undefined,
    opts: TriggerAuthOptions,
  ): Promise<ListTriggerRunsResult>;
  deliverExternal(input: ExternalDeliveryInput): Promise<ExternalDeliveryResult>;
}

/** Provider-side implementation contract for triggers@1 (leading CallInfo stamped by core). */
export type TriggersScopeProvider = ScopeProvider<TriggersScope>;

/** Redacted public payload for triggers@1:TriggerCreate. */
export interface TriggerCreateEvent {
  sessionId: string;
  name: string;
  description?: string;
  sourceKind: TriggerKind;
  actionKind: TriggerActionKind;
  toolName?: string;
  policy: ResolvedTriggerPolicy;
  paused?: boolean;
  metadata?: Record<string, unknown>;
  ownerUserId: string;
  sessionOwnerUserId: string;
  caller: string;
}

export interface TriggerCreateEndResult {
  triggerId: TriggerId;
  sessionId: string;
  status: TriggerStatus;
  grantId: TriggerGrantId;
  nextRunAt?: string;
  createdAt: string;
}

/** Redacted public payload for triggers@1:TriggerUpdate. */
export interface TriggerUpdateEvent {
  triggerId: TriggerId;
  sessionId: string;
  name?: string;
  description?: string;
  sourceKind?: TriggerKind;
  actionKind?: TriggerActionKind;
  toolName?: string;
  policy?: TriggerPolicy;
  metadata?: Record<string, unknown>;
  authorityChanged: boolean;
  ownerUserId: string;
  sessionOwnerUserId: string;
  caller: string;
}

export interface TriggerUpdateEndResult {
  triggerId: TriggerId;
  sessionId: string;
  status: TriggerStatus;
  grantId: TriggerGrantId;
  nextRunAt?: string;
  updatedAt: string;
}

/** Redacted public payload for triggers@1:TriggerDelete. */
export interface TriggerDeleteEvent {
  triggerId: TriggerId;
  sessionId: string;
  grantId: TriggerGrantId;
  ownerUserId: string;
  sessionOwnerUserId: string;
  caller: string;
}

export interface TriggerDeleteEndResult {
  triggerId: TriggerId;
  deleted: true;
  grantRevoked: true;
}

/** Redacted public payload for triggers@1:TriggerPause. */
export interface TriggerPauseEvent {
  triggerId: TriggerId;
  sessionId: string;
  paused: boolean;
  reason?: string;
  ownerUserId: string;
  sessionOwnerUserId: string;
  caller: string;
}

export interface TriggerPauseEndResult {
  triggerId: TriggerId;
  status: TriggerStatus;
  nextRunAt?: string;
}

/** Redacted public payload for triggers@1:TriggerGrantRenew. */
export interface TriggerGrantRenewEvent {
  triggerId: TriggerId;
  sessionId: string;
  previousGrantId: TriggerGrantId;
  newGrantId: TriggerGrantId;
  expiresAt: number;
  ownerUserId: string;
  sessionOwnerUserId: string;
  caller: string;
}

export interface TriggerGrantRenewEndResult {
  triggerId: TriggerId;
  grantId: TriggerGrantId;
  status: TriggerStatus;
  expiresAt: number;
}

/** Redacted public payload for triggers@1:TriggerFire. */
export interface TriggerFireEvent {
  runId: TriggerRunId;
  triggerId: TriggerId;
  sessionId: string;
  triggerKind: TriggerKind;
  actionKind: TriggerActionKind;
  toolName?: string;
  reason: TriggerRunReason;
  grantId: TriggerGrantId;
  untrusted?: boolean;
  deliveryId?: string;
  sourceKey?: string;
  eventKey?: string;
  ingressPlugin?: string;
  verified?: boolean;
  ownerUserId: string;
  sessionOwnerUserId: string;
  caller: string;
}

export interface TriggerFireEndResult {
  runId: TriggerRunId;
  triggerId: TriggerId;
  sessionId: string;
  agentRunId?: string;
  status: TriggerRunStatus;
  reason: TriggerRunReason;
  untrusted?: boolean;
  startedAt: string;
  finishedAt?: string;
  errorCode?: string;
}

export interface TriggersEventMap {
  TriggerCreate: TriggerCreateEvent;
  TriggerUpdate: TriggerUpdateEvent;
  TriggerDelete: TriggerDeleteEvent;
  TriggerPause: TriggerPauseEvent;
  TriggerGrantRenew: TriggerGrantRenewEvent;
  TriggerFire: TriggerFireEvent;
}

export const TRIGGERS_EVENTS = Object.freeze({
  TriggerCreate: "triggers@1:TriggerCreate",
  TriggerUpdate: "triggers@1:TriggerUpdate",
  TriggerDelete: "triggers@1:TriggerDelete",
  TriggerPause: "triggers@1:TriggerPause",
  TriggerGrantRenew: "triggers@1:TriggerGrantRenew",
  TriggerFire: "triggers@1:TriggerFire",
} as const);

export const TRIGGERS_EDITABLE_FIELDS = Object.freeze({
  "triggers@1:TriggerCreate": Object.freeze([
    "/name",
    "/description",
    "/policy",
    "/paused",
    "/metadata",
  ] as readonly string[]),
  "triggers@1:TriggerUpdate": Object.freeze([
    "/name",
    "/description",
    "/policy",
    "/metadata",
  ] as readonly string[]),
  "triggers@1:TriggerDelete": Object.freeze([] as readonly string[]),
  "triggers@1:TriggerPause": Object.freeze(["/reason"] as readonly string[]),
  "triggers@1:TriggerGrantRenew": Object.freeze([] as readonly string[]),
  "triggers@1:TriggerFire": Object.freeze([] as readonly string[]),
} as const);
