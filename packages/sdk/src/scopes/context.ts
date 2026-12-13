import type { ScopeProvider } from "../shared.js";

export const CONTEXT_SCOPE_REF = "context@1" as const;

export const DEFAULT_INSTRUCTION_GLOBS = Object.freeze([
  "AGENTS.md",
  "CLAUDE.md",
] as const);

export const DEFAULT_TRANSFORM_RULE_PRIORITY = 100;

export type ContextSectionCacheHint = "static" | "dynamic";

export interface ContextEntryInput {
  id: string;
  priority: number;
  title?: string;
  cacheHint?: ContextSectionCacheHint;
  content?: string;
  render?: (req: ContextPullRequest) => string | null | Promise<string | null>;
}

export interface ContextEntrySummary {
  id: string;
  priority: number;
  title?: string;
  cacheHint: ContextSectionCacheHint;
  caller: string;
  dynamic: boolean;
}

export interface PromptSection {
  id: string;
  priority: number;
  title?: string;
  content: string;
  cacheHint: ContextSectionCacheHint;
  source: string;
  bytes: number;
  estimatedTokens: number;
}

export interface ContextPullModelInfo {
  id: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface ContextPullRequest {
  sessionId: string;
  projectId: string;
  workspaceDir: string;
  ownerUserId: string;
  model?: ContextPullModelInfo;
  activePaths?: string[];
  systemPromptBudgetTokens?: number;
  toolSchemaTokens?: number;
  attachmentTokens?: number;
  completionReserveTokens?: number;
}

export interface BuiltPrompt {
  sections: PromptSection[];
  rendered: string;
  estimatedTokens: number;
  loadedFiles: string[];
}

export type ContextErrorCode = "CONTEXT_BUDGET_EXCEEDED";

export const CONTEXT_ERROR_CODES = Object.freeze({
  CONTEXT_BUDGET_EXCEEDED: "CONTEXT_BUDGET_EXCEEDED",
} as const satisfies Record<ContextErrorCode, ContextErrorCode>);

export interface ContextBudgetEntryUsage {
  id: string;
  caller: string;
  source: string;
  bytes: number;
  estimatedTokens: number;
}

export interface ContextBudgetErrorDetails {
  code: "CONTEXT_BUDGET_EXCEEDED";
  message: string;
  neededTokens: number;
  availableTokens: number;
  offendingEntryId: string;
  entries?: ContextBudgetEntryUsage[];
}

/**
 * Thrown by context@1:buildSystemPrompt when the assembled prompt or an oversized
 * instruction file exceeds the available token budget.
 */
export class ContextBudgetError extends Error implements ContextBudgetErrorDetails {
  readonly code = "CONTEXT_BUDGET_EXCEEDED" as const;
  readonly neededTokens: number;
  readonly availableTokens: number;
  readonly offendingEntryId: string;
  readonly entries?: ContextBudgetEntryUsage[];

  constructor(details: Omit<ContextBudgetErrorDetails, "code"> & { cause?: unknown }) {
    super(details.message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = "ContextBudgetError";
    this.neededTokens = details.neededTokens;
    this.availableTokens = details.availableTokens;
    this.offendingEntryId = details.offendingEntryId;
    if (details.entries !== undefined) {
      this.entries = details.entries;
    }
  }
}

export function isContextBudgetError(value: unknown): value is ContextBudgetError | ContextBudgetErrorDetails {
  if (value instanceof ContextBudgetError) return true;
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<ContextBudgetErrorDetails>;
  return (
    candidate.code === "CONTEXT_BUDGET_EXCEEDED" &&
    typeof candidate.message === "string" &&
    typeof candidate.neededTokens === "number" &&
    typeof candidate.availableTokens === "number" &&
    typeof candidate.offendingEntryId === "string"
  );
}

export type MessageDecoratorRole = "user" | "assistant" | "tool";

export interface MessageDecoratorMetadata {
  channel?: string;
  caller: string;
  ownerUserId?: string;
  timestamp: string;
  role: MessageDecoratorRole;
  untrusted?: boolean;
  meta?: Record<string, string>;
}

export interface MessageDecoratorInput {
  id: string;
  priority: number;
  channels?: string[];
  decorate: (meta: MessageDecoratorMetadata) => string | null | Promise<string | null>;
}

export interface MessageDecoratorSummary {
  id: string;
  priority: number;
  channels?: string[];
  caller: string;
}

export type TransformTarget = "user" | "toolResult";
export type TransformOnLimit = "skip" | "fail";

export interface MessageTransformRule {
  id: string;
  priority?: number;
  pattern: string;
  replace: string;
  targets?: TransformTarget[];
  maxInputBytes?: number;
  onLimit?: TransformOnLimit;
}

export interface TransformRulesSnapshot {
  version: number;
  rules: MessageTransformRule[];
}

export type SkillSource = "workspace" | "home" | "plugin";

export interface SkillSummary {
  name: string;
  description: string;
  source: SkillSource;
  path: string;
}

export interface SkillDetail extends SkillSummary {
  body: string;
  dir: string;
  bundledFiles: string[];
}

export interface SkillBundledFile {
  file: string;
  content: string;
  mimeType: string;
  encoding: "utf8" | "base64";
}

export interface CompactionPromptInput {
  sessionId: string;
  workspaceDir: string;
  instructions?: string;
}

export interface CompactionPromptResult {
  systemPrompt: string;
  preserveRecentTokens: number;
}

export interface ComputeBudgetInput {
  contextWindow: number;
  maxOutputTokens?: number;
  systemPromptTokens: number;
  historyTokens: number;
  toolSchemaTokens?: number;
  attachmentTokens?: number;
  completionReserveTokens?: number;
}

export interface ComputeBudgetResult {
  shouldCompact: boolean;
  targetHistoryTokens: number;
  reservedOutputTokens: number;
}

export interface ListSkillsInput {
  workspaceDir: string;
  ownerUserId?: string;
}

export interface ReadSkillInput {
  workspaceDir: string;
  ownerUserId?: string;
  name: string;
  file?: string;
}

export interface ListInstructionFilesInput {
  workspaceDir: string;
  activePaths?: string[];
}

export type InstructionFileScope = "user" | "project" | "rule";

export interface InstructionFileInfo {
  path: string;
  scope: InstructionFileScope;
  bytes: number;
}

export interface AddContextEntryResult {
  id: string;
  replaced: boolean;
}

export interface AddMessageDecoratorResult {
  id: string;
}

export interface AddTransformRuleResult {
  id: string;
  version: number;
}

export interface RemoveTransformRuleResult {
  version: number;
}

/** Consumer-facing method signatures for context@1. */
export interface ContextScope {
  buildSystemPrompt(req: ContextPullRequest): Promise<BuiltPrompt>;
  decorateMessage(meta: MessageDecoratorMetadata): Promise<string[]>;
  listTransformRules(): Promise<TransformRulesSnapshot>;
  getCompactionPrompt(input: CompactionPromptInput): Promise<CompactionPromptResult>;
  estimateTokens(text: string): Promise<number>;
  computeBudget(input: ComputeBudgetInput): Promise<ComputeBudgetResult>;
  listSkills(input: ListSkillsInput): Promise<SkillSummary[]>;
  readSkill(input: ReadSkillInput): Promise<SkillDetail | SkillBundledFile>;
  listInstructionFiles(input: ListInstructionFilesInput): Promise<InstructionFileInfo[]>;
  addEntry(entry: ContextEntryInput): Promise<AddContextEntryResult>;
  removeEntry(id: string): Promise<void>;
  listEntries(): Promise<ContextEntrySummary[]>;
  addDecorator(decorator: MessageDecoratorInput): Promise<AddMessageDecoratorResult>;
  removeDecorator(id: string): Promise<void>;
  listDecorators(): Promise<MessageDecoratorSummary[]>;
  addTransformRule(rule: MessageTransformRule): Promise<AddTransformRuleResult>;
  removeTransformRule(id: string): Promise<RemoveTransformRuleResult>;
}

/** Provider-side implementation contract for context@1 (leading CallInfo stamped by core). */
export type ContextScopeProvider = ScopeProvider<ContextScope>;

/** Redacted public payload for context@1:BuildPrompt. */
export interface ContextBuildPromptEvent {
  sessionId: string;
  projectId: string;
  workspaceDir: string;
  ownerUserId: string;
  caller: string;
  modelId?: string;
  activePaths?: string[];
  systemPromptBudgetTokens?: number;
  toolSchemaTokens?: number;
  attachmentTokens?: number;
  completionReserveTokens?: number;
}

/** Redacted EventEnd.result for context@1:BuildPrompt. */
export interface ContextBuildPromptEndResult {
  sectionCount: number;
  sectionIds: string[];
  estimatedTokens: number;
  loadedFileCount: number;
  loadedFiles: string[];
}

/** Redacted public payload for context@1:DecorateMessage. */
export interface ContextDecorateMessageEvent {
  channel?: string;
  caller: string;
  ownerUserId?: string;
  timestamp: string;
  role: MessageDecoratorRole;
  untrusted?: boolean;
  metaKeys: string[];
}

/** Redacted EventEnd.result for context@1:DecorateMessage. */
export interface ContextDecorateMessageEndResult {
  decorationCount: number;
}

/** Redacted public payload for context@1:SkillRead. */
export interface ContextSkillReadEvent {
  workspaceDir: string;
  ownerUserId?: string;
  caller: string;
  name: string;
  file?: string;
}

/** Redacted EventEnd.result for context@1:SkillRead. */
export interface ContextSkillReadEndResult {
  name: string;
  source: SkillSource;
  file?: string;
  bytes: number;
}

/** Redacted public payload for context@1:EntryAdd. */
export interface ContextEntryAddEvent {
  id: string;
  priority: number;
  cacheHint: ContextSectionCacheHint;
  dynamic: boolean;
  caller: string;
}

export type ContextEntryAddEndResult = AddContextEntryResult;

/** Redacted public payload for context@1:TransformRuleAdd. */
export interface ContextTransformRuleAddEvent {
  id: string;
  priority: number;
  targets: TransformTarget[];
  onLimit: TransformOnLimit;
  hasMaxInputBytes: boolean;
  caller: string;
}

export type ContextTransformRuleAddEndResult = AddTransformRuleResult;

export type TransformRulesChangeReason = "added" | "removed" | "plugin_cleanup";

/** Redacted public payload for context@1:TransformRulesChanged. */
export interface ContextTransformRulesChangedEvent {
  version: number;
  reason: TransformRulesChangeReason;
  ruleId?: string;
  affectedPlugin?: string;
  ruleCount: number;
  caller: string;
}

export interface ContextEventMap {
  BuildPrompt: ContextBuildPromptEvent;
  DecorateMessage: ContextDecorateMessageEvent;
  SkillRead: ContextSkillReadEvent;
  EntryAdd: ContextEntryAddEvent;
  TransformRuleAdd: ContextTransformRuleAddEvent;
  TransformRulesChanged: ContextTransformRulesChangedEvent;
}

export const CONTEXT_EVENTS = Object.freeze({
  BuildPrompt: "context@1:BuildPrompt",
  DecorateMessage: "context@1:DecorateMessage",
  SkillRead: "context@1:SkillRead",
  EntryAdd: "context@1:EntryAdd",
  TransformRuleAdd: "context@1:TransformRuleAdd",
  TransformRulesChanged: "context@1:TransformRulesChanged",
} as const);

export const CONTEXT_EDITABLE_FIELDS = Object.freeze({
  "context@1:BuildPrompt": Object.freeze(["/completionReserveTokens"] as readonly string[]),
  "context@1:DecorateMessage": Object.freeze([] as readonly string[]),
  "context@1:SkillRead": Object.freeze([] as readonly string[]),
  "context@1:EntryAdd": Object.freeze([] as readonly string[]),
  "context@1:TransformRuleAdd": Object.freeze([] as readonly string[]),
  "context@1:TransformRulesChanged": Object.freeze([] as readonly string[]),
} as const);
