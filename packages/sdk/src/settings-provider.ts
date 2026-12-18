import type { CallInfo, PluginContext } from "./core.js";
import { settingsPermissions } from "./permissions.js";
import type { SettingValue, SettingInput, SettingsIssue, SettingsItem, SettingsResult, SettingsScopeProvider, SettingsSnapshot } from "./scopes/settings.js";
import { assertSettingsItems, sameSettingValue, validateSettingValue } from "./settings-validation.js";

/** Values submitted to a settings provider. An own key with `undefined` clears that setting. */
export type SettingsPatch = Readonly<Record<string, SettingValue | undefined>>;

/** Acknowledges secret inputs changed by a settings action without exposing secret values. */
export interface SettingsActionResult {
  changedSecretIds: readonly string[];
}

export interface SettingsProviderOptions {
  title: string;
  /** Return committed values and options. `draft` contains only this session's staged edits. */
  items(draft: SettingsPatch): SettingsItem[] | Promise<SettingsItem[]>;
  /** Persist only the submitted keys. An undefined value clears its setting. */
  commit(patch: SettingsPatch): void | Promise<void>;
  validate?(patch: SettingsPatch): SettingsIssue[] | Promise<SettingsIssue[]>;
  /**
   * Run the selected action. Return changedSecretIds when it replaces or clears secrets,
   * including rotations where the secret remains set. Existing actions may return void.
   */
  action?(id: string): void | SettingsActionResult | Promise<void | SettingsActionResult>;
  idleTimeoutMs?: number;
}

export interface SettingsProvider {
  scope: SettingsScopeProvider;
  dispose(): void;
  changed(): Promise<void>;
}

interface DraftEntry {
  value: SettingValue | undefined;
  clear: boolean;
  secret: boolean;
}

interface Baseline {
  present: boolean;
  value?: SettingValue | boolean;
}

interface ProviderSession {
  id: string;
  userId: string;
  caller: string;
  touchedAt: number;
  timer?: ReturnType<typeof setTimeout>;
  revision: number;
  sequence: number;
  draft: Map<string, DraftEntry>;
  baselines: Map<string, Baseline>;
  conflicts: Set<string>;
  secretConflicts: Set<string>;
  missingDirty: Set<string>;
  issues: SettingsIssue[];
  restartPending: boolean;
  lastSemanticSignature?: string;
  lastSnapshotSignature?: string;
  lastInputs: Map<string, SettingInput>;
}

interface AuthorizedIdentity {
  userId: string;
  caller: string;
}

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const SETTINGS_SCOPE = "settings@1" as const;

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function cloneValue<T>(value: T): T {
  return structuredClone(value);
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if (typeof value !== "object" || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key], seen);
  return Object.freeze(value);
}

function secretValues(session: ProviderSession): string[] {
  const values: string[] = [];
  for (const draft of session.draft.values()) {
    if (draft.secret && !draft.clear && typeof draft.value === "string" && draft.value.length > 0) {
      values.push(draft.value);
    }
  }
  return values;
}

function redactSecretText(text: string, secrets: readonly string[]): string {
  let redacted = text;
  for (const secret of secrets) redacted = redacted.split(secret).join("[redacted]");
  return redacted;
}

function redactIssues(issues: SettingsIssue[], secrets: readonly string[]): SettingsIssue[] {
  return issues.map((issue) => {
    const hasShortSecret = secrets.some((secret) => secret.length < 4 && issue.message.includes(secret));
    return {
      ...issue,
      message: hasShortSecret ? "Validation failed." : redactSecretText(issue.message, secrets),
    };
  });
}

function patchFromDraft(draft: Map<string, DraftEntry>): SettingsPatch {
  const patch = Object.create(null) as Record<string, SettingValue | undefined>;
  for (const [id, entry] of draft) {
    Object.defineProperty(patch, id, {
      value: entry.clear ? undefined : cloneValue(entry.value),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return deepFreeze(patch);
}

function patchForItems(draft: Map<string, DraftEntry>): SettingsPatch {
  const ordinaryDraft = new Map([...draft].filter(([, entry]) => !entry.secret));
  return patchFromDraft(ordinaryDraft);
}

function issuesForClear(input: SettingInput): SettingsIssue[] {
  return input.required
    ? [
        {
          inputId: input.id,
          message: "This setting is required and cannot be cleared.",
        },
      ]
    : [];
}

function permissionPatternMatches(pattern: string, node: string): boolean {
  if (pattern === "*") return true;
  return pattern.endsWith(".*") ? node.startsWith(pattern.slice(0, -1)) : pattern === node;
}

function itemIdentity(item: SettingsItem): string {
  if (item.kind === "input") return `input:${item.type}:${item.mode}`;
  if (item.kind === "display") return `display:${item.type}`;
  return item.kind;
}

function settingInputs(items: SettingsItem[]): Map<string, SettingInput> {
  const result = new Map<string, SettingInput>();
  const visit = (entries: SettingsItem[]): void => {
    for (const item of entries) {
      if (item.kind === "input") result.set(item.id, item);
      else if (item.kind === "group") visit(item.items);
    }
  };
  visit(items);
  return result;
}

function allItemIds(items: SettingsItem[]): Set<string> {
  const ids = new Set<string>();
  const visit = (entries: SettingsItem[]): void => {
    for (const item of entries) {
      ids.add(item.id);
      if (item.kind === "group") visit(item.items);
    }
  };
  visit(items);
  return ids;
}

function assertStableIdentities(items: SettingsItem[], identities: Map<string, string>): void {
  const visit = (entries: SettingsItem[]): void => {
    for (const item of entries) {
      const nextIdentity = itemIdentity(item);
      const knownIdentity = identities.get(item.id);
      if (knownIdentity !== undefined && knownIdentity !== nextIdentity) {
        throw new Error(`Settings item ID ${JSON.stringify(item.id)} changed type or mode.`);
      }
      identities.set(item.id, nextIdentity);
      if (item.kind === "group") visit(item.items);
    }
  };
  visit(items);
}

function semanticItems(items: SettingsItem[]): unknown[] {
  const result: unknown[] = [];
  const visit = (entries: SettingsItem[], parents: string[]): void => {
    for (const item of entries) {
      if (item.kind === "group") {
        visit(item.items, [...parents, item.id]);
      } else if (item.kind === "input" || item.kind === "action") {
        result.push({ parents, item });
      }
    }
  };
  visit(items, []);
  return result;
}

function baselineFor(input: SettingInput | undefined): Baseline {
  if (!input) return { present: false };
  if (input.type === "secret") return { present: true, value: input.isSet };
  return hasOwn(input, "value") ? { present: true, value: cloneValue(input.value) } : { present: false };
}

function sameBaseline(left: Baseline, right: Baseline): boolean {
  return left.present === right.present && (!left.present || sameSettingValue(left.value, right.value));
}

function inputIsSecret(input: SettingInput): boolean {
  return input.type === "secret";
}

function actionChangedSecretIds(result: void | SettingsActionResult): ReadonlySet<string> | undefined {
  if (result === undefined) return undefined;
  if (
    typeof result !== "object" ||
    result === null ||
    !Array.isArray(result.changedSecretIds) ||
    !result.changedSecretIds.every((id) => typeof id === "string")
  ) {
    throw new TypeError("Settings action returned an invalid secret change acknowledgement.");
  }
  return new Set(result.changedSecretIds);
}

function snapshotResult(snapshot: SettingsSnapshot): SettingsResult {
  return { ok: true, snapshot };
}

function failure(code: "DENIED" | "SESSION_GONE" | "UNAVAILABLE" | "OUTCOME_UNKNOWN", message: string): SettingsResult {
  return { ok: false, code, message };
}

/** Build a protected runtime provider for the settings@1 scope. */
export function createSettingsProvider(context: PluginContext, options: SettingsProviderOptions): SettingsProvider {
  if (typeof options.title !== "string" || !options.title.trim()) throw new TypeError("Settings title must be a nonempty string.");
  if (options.idleTimeoutMs !== undefined && (!Number.isSafeInteger(options.idleTimeoutMs) || options.idleTimeoutMs < 1 || options.idleTimeoutMs > MAX_IDLE_TIMEOUT_MS)) {
    throw new RangeError(`idleTimeoutMs must be a positive safe integer no greater than ${MAX_IDLE_TIMEOUT_MS}.`);
  }

  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const sessions = new Map<string, ProviderSession>();
  const identities = new Map<string, string>();
  let disposed = false;
  let serial: Promise<void> = Promise.resolve();

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = serial.then(operation, operation);
    serial = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function incrementRevision(session: ProviderSession): void {
    if (!Number.isSafeInteger(session.revision + 1)) throw new Error("Settings revision limit reached.");
    session.revision += 1;
  }

  function incrementSequence(session: ProviderSession): void {
    if (!Number.isSafeInteger(session.sequence + 1)) throw new Error("Settings sequence limit reached.");
    session.sequence += 1;
  }

  function clearSession(session: ProviderSession): void {
    if (session.timer !== undefined) clearTimeout(session.timer);
    session.timer = undefined;
    session.draft.clear();
    session.baselines.clear();
    session.conflicts.clear();
    session.secretConflicts.clear();
    session.missingDirty.clear();
    session.issues = [];
    session.lastInputs.clear();
  }

  function expire(session: ProviderSession): void {
    void enqueue(async () => {
      if (sessions.get(session.id) !== session) return;
      if (Date.now() - session.touchedAt < idleTimeoutMs) {
        scheduleExpiry(session);
        return;
      }
      sessions.delete(session.id);
      clearSession(session);
    });
  }

  function scheduleExpiry(session: ProviderSession): void {
    if (session.timer !== undefined) clearTimeout(session.timer);
    session.timer = setTimeout(() => expire(session), idleTimeoutMs);
    (session.timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  }

  function touch(session: ProviderSession): void {
    session.touchedAt = Date.now();
    scheduleExpiry(session);
  }

  function sweepExpired(): void {
    const now = Date.now();
    for (const session of sessions.values()) {
      if (now - session.touchedAt >= idleTimeoutMs) {
        sessions.delete(session.id);
        clearSession(session);
      }
    }
  }

  function scrubSessions(): void {
    for (const session of sessions.values()) clearSession(session);
    sessions.clear();
  }

  async function authorize(call: CallInfo, delegation: unknown, permissions: readonly string[]): Promise<AuthorizedIdentity | undefined> {
    if (typeof call?.caller !== "string" || typeof delegation !== "string" || !delegation) return undefined;
    try {
      // The proof is addressed to this provider plugin. The call principal remains a separate
      // permission check because it may be a client plugin with a different name.
      const verified = context.tokens.verifyDelegation(delegation, {
        expectedPlugin: context.name,
      });
      for (const permission of permissions) {
        if (verified.permissions !== undefined && !verified.permissions.some((pattern) => permissionPatternMatches(pattern, permission))) return undefined;
        const result = context.permissions.check({
          userId: verified.userId,
          caller: call.caller,
          permission,
        });
        if (!result.allowed) return undefined;
      }
      return { userId: verified.userId, caller: call.caller };
    } catch {
      return undefined;
    }
  }

  function sessionFor(id: unknown, identity: AuthorizedIdentity): { session: ProviderSession } | { failure: "DENIED" | "SESSION_GONE" } {
    if (typeof id !== "string") return { failure: "SESSION_GONE" };
    const session = sessions.get(id);
    if (!session) return { failure: "SESSION_GONE" };
    if (session.userId !== identity.userId || session.caller !== identity.caller) return { failure: "DENIED" };
    if (Date.now() - session.touchedAt >= idleTimeoutMs) {
      sessions.delete(id);
      clearSession(session);
      return { failure: "SESSION_GONE" };
    }
    return { session };
  }

  async function readBaseItems(draft: Map<string, DraftEntry>): Promise<SettingsItem[]> {
    const items = await options.items(patchForItems(draft));
    assertSettingsItems(items);
    assertStableIdentities(items, identities);
    return cloneValue(items);
  }

  function renderItems(session: ProviderSession, baseItems: SettingsItem[], baseInputs: Map<string, SettingInput>): SettingsItem[] {
    const rendered = cloneValue(baseItems);
    const inputs = settingInputs(rendered);
    for (const [id, entry] of session.draft) {
      const input = inputs.get(id);
      if (!input) {
        session.missingDirty.add(id);
        continue;
      }
      session.missingDirty.delete(id);
      if (inputIsSecret(input)) {
        const committedInput = baseInputs.get(id);
        const secretInput = input as Extract<SettingInput, { type: "secret" }>;
        secretInput.isSet = committedInput?.type === "secret" ? committedInput.isSet : false;
        if (entry.clear) secretInput.pending = "clear";
        else secretInput.pending = "replace";
        delete input.value;
        delete input.default;
      } else if (entry.clear) {
        delete input.value;
      } else {
        input.value = cloneValue(entry.value as SettingValue);
      }
    }

    for (const id of [...session.missingDirty]) {
      const remembered = session.lastInputs.get(id);
      if (!remembered || inputs.has(id)) continue;
      const hidden = cloneValue(remembered);
      hidden.disabled = true;
      hidden.disabledReason = "This edited setting is no longer available. Discard the draft to remove it.";
      rendered.push(hidden);
    }

    const usedIds = allItemIds(rendered);
    for (const id of session.conflicts) {
      const input = baseInputs.get(id);
      let text: string;
      if (!input) {
        text = "This setting is no longer available in the current settings tree.";
      } else if (input.type === "secret") {
        text = "The saved secret changed. Its value is hidden.";
      } else {
        const baseline = baselineFor(input);
        text = !baseline.present ? "Unset" : JSON.stringify(baseline.value);
      }
      let displayId = `${id}__current_value`;
      let suffix = 1;
      while (usedIds.has(displayId)) displayId = `${id}__current_value_${suffix++}`;
      usedIds.add(displayId);
      rendered.push({
        kind: "display",
        id: displayId,
        label: input ? `Current saved value for ${input.label}` : "Current setting state",
        type: "code",
        text,
      });
    }
    return rendered;
  }

  async function createSnapshot(session: ProviderSession, alreadyIncremented = false): Promise<SettingsSnapshot> {
    const baseItems = await readBaseItems(session.draft);
    const baseInputs = settingInputs(baseItems);
    for (const [id] of session.draft) {
      const current = baselineFor(baseInputs.get(id));
      const baseline = session.baselines.get(id);
      if (session.secretConflicts.has(id) || !sameBaseline(baseline ?? { present: false }, current)) session.conflicts.add(id);
      else session.conflicts.delete(id);
    }

    const items = renderItems(session, baseItems, baseInputs);
    const currentInputs = settingInputs(items);
    for (const [id, input] of currentInputs) session.lastInputs.set(id, cloneValue(input));

    const nextSemantic = JSON.stringify({
      committed: semanticItems(baseItems),
      visible: semanticItems(items),
    });
    if (session.lastSemanticSignature !== undefined && session.lastSemanticSignature !== nextSemantic && !alreadyIncremented) {
      incrementRevision(session);
    }
    session.lastSemanticSignature = nextSemantic;

    const snapshotBase = {
      sessionId: session.id,
      title: options.title,
      revision: session.revision,
      items,
      dirty: [...session.draft.keys()].sort(),
      conflicts: [...session.conflicts].sort(),
      issues: cloneValue(session.issues),
      restartPending: session.restartPending,
    };
    const nextSnapshotSignature = JSON.stringify(snapshotBase);
    if (session.lastSnapshotSignature === undefined) session.sequence = 1;
    else if (session.lastSnapshotSignature !== nextSnapshotSignature) incrementSequence(session);
    session.lastSnapshotSignature = nextSnapshotSignature;
    return { ...snapshotBase, sequence: session.sequence };
  }

  function withSnapshotFailure(code: "INVALID" | "STALE" | "CONFLICT" | "DISABLED", snapshot: SettingsSnapshot, message: string): SettingsResult {
    return { ok: false, code, snapshot, message };
  }

  function permissionsForReadWrite(write: boolean): string[] {
    return [settingsPermissions.read(context.name), ...(write ? [settingsPermissions.write(context.name)] : [])];
  }

  async function emitChanged(): Promise<void> {
    try {
      await context.emit(SETTINGS_SCOPE, "Changed", {}, undefined, {
        editableFields: [],
      });
    } catch {
      // The commit has already completed. A failed refresh hint cannot undo it.
    }
  }

  async function syncAllSessions(changedSecretIds?: ReadonlySet<string> | "all", alreadyIncrementedSession?: ProviderSession): Promise<void> {
    for (const session of sessions.values()) {
      try {
        let secretConflictAdded = false;
        if (changedSecretIds !== undefined) {
          for (const [id, draft] of session.draft) {
            if (draft.secret && (changedSecretIds === "all" || changedSecretIds.has(id))) {
              session.secretConflicts.add(id);
              if (!session.conflicts.has(id)) {
                session.conflicts.add(id);
                secretConflictAdded = true;
              }
            }
          }
          if (secretConflictAdded) incrementRevision(session);
        }
        await createSnapshot(session, secretConflictAdded || session === alreadyIncrementedSession);
      } catch {
        // A broken settings view does not prevent other sessions from receiving updates.
      }
    }
  }

  function active(): boolean {
    return !disposed;
  }

  const scope: SettingsScopeProvider = {
    open: (call, input) =>
      enqueue(async () => {
        if (!active()) return failure("UNAVAILABLE", "Settings provider is unavailable.");
        sweepExpired();
        const identity = await authorize(call, input?.delegation, permissionsForReadWrite(false));
        if (!identity) return failure("DENIED", "Settings access was denied.");
        let session: ProviderSession | undefined;
        try {
          session = {
            id: globalThis.crypto.randomUUID(),
            userId: identity.userId,
            caller: identity.caller,
            touchedAt: Date.now(),
            revision: 1,
            sequence: 0,
            draft: new Map(),
            baselines: new Map(),
            conflicts: new Set(),
            secretConflicts: new Set(),
            missingDirty: new Set(),
            issues: [],
            restartPending: false,
            lastInputs: new Map(),
          };
          sessions.set(session.id, session);
          scheduleExpiry(session);
          const snapshot = await createSnapshot(session);
          if (!active()) {
            sessions.delete(session.id);
            clearSession(session);
            return failure("UNAVAILABLE", "Settings provider is unavailable.");
          }
          touch(session);
          return snapshotResult(snapshot);
        } catch {
          if (session) {
            sessions.delete(session.id);
            clearSession(session);
          }
          return failure("UNAVAILABLE", "Settings could not be loaded.");
        }
      }),

    refresh: (call, input) =>
      enqueue(async () => {
        if (!active()) return failure("UNAVAILABLE", "Settings provider is unavailable.");
        sweepExpired();
        const identity = await authorize(call, input?.delegation, permissionsForReadWrite(false));
        if (!identity) return failure("DENIED", "Settings access was denied.");
        const lookup = sessionFor(input?.sessionId, identity);
        if ("failure" in lookup) return failure(lookup.failure, lookup.failure === "DENIED" ? "Settings access was denied." : "Settings session is no longer available.");
        const session = lookup.session;
        try {
          touch(session);
          return snapshotResult(await createSnapshot(session));
        } catch {
          return failure("UNAVAILABLE", "Settings could not be refreshed.");
        }
      }),

    change: (call, input) => {
      let shouldEmit = false;
      return enqueue(async () => {
        if (!active()) return failure("UNAVAILABLE", "Settings provider is unavailable.");
        sweepExpired();
        const identity = await authorize(call, input?.delegation, permissionsForReadWrite(true));
        if (!identity) return failure("DENIED", "Settings access was denied.");
        const lookup = sessionFor(input?.sessionId, identity);
        if ("failure" in lookup) return failure(lookup.failure, lookup.failure === "DENIED" ? "Settings access was denied." : "Settings session is no longer available.");
        const session = lookup.session;
        touch(session);
        let commitFinished = false;
        try {
          const current = await createSnapshot(session);
          if (!Number.isSafeInteger(input.revision) || input.revision !== session.revision) {
            return withSnapshotFailure("STALE", current, "Settings changed. Review the current snapshot before editing.");
          }
          if (typeof input.inputId !== "string" || (input.mode !== "configured" && input.mode !== "live") || (input.op !== "set" && input.op !== "clear")) {
            return withSnapshotFailure("INVALID", current, "The setting change is malformed.");
          }
          const item = settingInputs(current.items).get(input.inputId);
          if (!item || item.mode !== input.mode) {
            return withSnapshotFailure("INVALID", current, "The setting does not exist in the current settings tree.");
          }
          if (item.disabled) {
            return withSnapshotFailure("DISABLED", current, item.disabledReason ?? "This setting is disabled.");
          }
          if (input.op === "clear") {
            const issues = issuesForClear(item);
            if (issues.length) {
              return withSnapshotFailure("INVALID", current, issues[0]!.message);
            }
          } else {
            const validation = validateSettingValue(item, input.value);
            if (validation === "INVALID") return withSnapshotFailure("INVALID", current, "The setting value is invalid.");
            if (validation === "DISABLED") return withSnapshotFailure("DISABLED", current, "The selected setting option is disabled.");
          }

          const nextEntry: DraftEntry =
            input.op === "clear"
              ? { value: undefined, clear: true, secret: inputIsSecret(item) }
              : {
                  value: cloneValue(input.value),
                  clear: false,
                  secret: inputIsSecret(item),
                };

          if (input.mode === "live") {
            const patch = Object.create(null) as Record<string, SettingValue | undefined>;
            Object.defineProperty(patch, input.inputId, {
              value: nextEntry.clear ? undefined : cloneValue(nextEntry.value),
              enumerable: true,
            });
            const immutablePatch = deepFreeze(patch);
            if (options.validate) {
              const issues = await options.validate(immutablePatch);
              if (issues.length) {
                const submittedSecret = input.op === "set" && inputIsSecret(item) && typeof input.value === "string" ? [input.value] : [];
                session.issues = redactIssues(issues, [...secretValues(session), ...submittedSecret]);
                return withSnapshotFailure("INVALID", await createSnapshot(session), "The setting change did not pass validation.");
              }
            }
            const precommit = await createSnapshot(session);
            if (session.revision !== input.revision) {
              return withSnapshotFailure("STALE", precommit, "Settings changed before the live setting could be applied.");
            }
            if (!active()) return failure("UNAVAILABLE", "Settings provider is unavailable.");
            try {
              await options.commit(immutablePatch);
              commitFinished = true;
            } catch {
              return failure("OUTCOME_UNKNOWN", "The setting operation did not report whether it completed.");
            }
            incrementRevision(session);
            await syncAllSessions(nextEntry.secret ? new Set([input.inputId]) : undefined, session);
            shouldEmit = true;
            return snapshotResult(await createSnapshot(session, true));
          }

          const oldEntry = session.draft.get(input.inputId);
          const oldBaseline = session.baselines.get(input.inputId);
          const oldIssueList = session.issues;
          const oldRevision = session.revision;
          const oldSequence = session.sequence;
          const oldSemanticSignature = session.lastSemanticSignature;
          const oldSnapshotSignature = session.lastSnapshotSignature;
          const oldWasConflict = session.conflicts.has(input.inputId);
          const oldWasSecretConflict = session.secretConflicts.has(input.inputId);
          const oldMissingDirty = new Set(session.missingDirty);
          const oldLastInputs = new Map(session.lastInputs);
          const baseline = baselineFor(settingInputs(await readBaseItems(session.draft)).get(input.inputId));
          const isBaseline = nextEntry.clear ? !baseline.present : baseline.present && sameSettingValue(baseline.value, nextEntry.value);
          if (isBaseline) {
            session.draft.delete(input.inputId);
            session.baselines.delete(input.inputId);
          } else {
            session.baselines.set(input.inputId, baseline);
            session.draft.set(input.inputId, nextEntry);
          }
          session.conflicts.delete(input.inputId);
          session.secretConflicts.delete(input.inputId);
          const patch = patchFromDraft(session.draft);
          try {
            session.issues = options.validate ? redactIssues(await options.validate(patch), secretValues(session)) : [];
            incrementRevision(session);
            return snapshotResult(await createSnapshot(session, true));
          } catch {
            if (oldEntry) session.draft.set(input.inputId, oldEntry);
            else session.draft.delete(input.inputId);
            if (oldBaseline) session.baselines.set(input.inputId, oldBaseline);
            else session.baselines.delete(input.inputId);
            if (oldWasConflict) session.conflicts.add(input.inputId);
            else session.conflicts.delete(input.inputId);
            if (oldWasSecretConflict) session.secretConflicts.add(input.inputId);
            else session.secretConflicts.delete(input.inputId);
            session.issues = oldIssueList;
            session.revision = oldRevision;
            session.sequence = oldSequence;
            session.lastSemanticSignature = oldSemanticSignature;
            session.lastSnapshotSignature = oldSnapshotSignature;
            session.missingDirty = oldMissingDirty;
            session.lastInputs = oldLastInputs;
            return failure("UNAVAILABLE", "The setting change could not be evaluated.");
          }
        } catch {
          return failure(
            commitFinished ? "OUTCOME_UNKNOWN" : "UNAVAILABLE",
            commitFinished ? "The setting operation completed, but its final state could not be read." : "The setting change could not be evaluated.",
          );
        }
      }).then(async (result) => {
        if (shouldEmit) await emitChanged();
        return result;
      });
    },

    save: (call, input) => {
      let shouldEmit = false;
      return enqueue(async () => {
        if (!active()) return failure("UNAVAILABLE", "Settings provider is unavailable.");
        sweepExpired();
        const identity = await authorize(call, input?.delegation, permissionsForReadWrite(true));
        if (!identity) return failure("DENIED", "Settings access was denied.");
        const lookup = sessionFor(input?.sessionId, identity);
        if ("failure" in lookup) return failure(lookup.failure, lookup.failure === "DENIED" ? "Settings access was denied." : "Settings session is no longer available.");
        const session = lookup.session;
        touch(session);
        let commitFinished = false;
        try {
          let current = await createSnapshot(session);
          if (!Number.isSafeInteger(input.revision) || input.revision !== session.revision) {
            return withSnapshotFailure("STALE", current, "Settings changed. Review the current snapshot before saving.");
          }
          if (session.draft.size === 0) return snapshotResult(current);
          if (session.conflicts.size) return withSnapshotFailure("CONFLICT", current, "Some edited settings changed elsewhere. Review them before saving.");
          if (session.missingDirty.size) {
            const missing = [...session.missingDirty].map((inputId) => ({
              inputId,
              message: "This edited setting is no longer available.",
            }));
            session.issues = missing;
            return withSnapshotFailure("INVALID", await createSnapshot(session), "Resolve or discard settings that are no longer available.");
          }

          const inputs = settingInputs(current.items);
          for (const [id, entry] of session.draft) {
            const item = inputs.get(id);
            if (!item) continue;
            if (item.disabled) {
              return withSnapshotFailure("DISABLED", current, item.disabledReason ?? "This setting is disabled.");
            }
            if (entry.clear) {
              if (item.required) {
                session.issues = issuesForClear(item);
                return withSnapshotFailure("INVALID", await createSnapshot(session), "A required setting cannot be cleared.");
              }
            } else {
              const validation = validateSettingValue(item, entry.value);
              if (validation === "INVALID" || validation === "DISABLED") {
                const code = validation === "DISABLED" ? "DISABLED" : "INVALID";
                return withSnapshotFailure(code, current, validation === "DISABLED" ? "A selected option is disabled." : "A setting value is invalid.");
              }
            }
          }

          const patch = patchFromDraft(session.draft);
          const issues = options.validate ? await options.validate(patch) : [];
          if (issues.length) {
            session.issues = redactIssues(issues, secretValues(session));
            return withSnapshotFailure("INVALID", await createSnapshot(session), "The settings changes did not pass validation.");
          }

          // Re-read just before the commit so external updates observed during validation become stale/conflict results.
          current = await createSnapshot(session);
          if (session.revision !== input.revision) {
            return withSnapshotFailure("STALE", current, "Settings changed before the save could be applied.");
          }
          if (session.conflicts.size) return withSnapshotFailure("CONFLICT", current, "Some edited settings changed elsewhere. Review them before saving.");

          const changedSecretIds = new Set([...session.draft].filter(([, draft]) => draft.secret).map(([id]) => id));
          const restartPending = [...session.draft.keys()].some((id) => inputs.get(id)?.requiresRestart === true);
          if (!active()) return failure("UNAVAILABLE", "Settings provider is unavailable.");
          try {
            await options.commit(patch);
            commitFinished = true;
          } catch {
            return failure("OUTCOME_UNKNOWN", "The save did not report whether it completed.");
          }
          session.draft.clear();
          session.baselines.clear();
          session.conflicts.clear();
          session.secretConflicts.clear();
          session.missingDirty.clear();
          session.issues = [];
          session.restartPending = session.restartPending || restartPending;
          incrementRevision(session);
          await syncAllSessions(changedSecretIds, session);
          shouldEmit = true;
          return snapshotResult(await createSnapshot(session, true));
        } catch {
          return failure(
            commitFinished ? "OUTCOME_UNKNOWN" : "UNAVAILABLE",
            commitFinished ? "The save completed, but its final state could not be read." : "Settings could not be saved.",
          );
        }
      }).then(async (result) => {
        if (shouldEmit) await emitChanged();
        return result;
      });
    },

    discard: (call, input) =>
      enqueue(async () => {
        if (!active()) return failure("UNAVAILABLE", "Settings provider is unavailable.");
        sweepExpired();
        const identity = await authorize(call, input?.delegation, permissionsForReadWrite(false));
        if (!identity) return failure("DENIED", "Settings access was denied.");
        const lookup = sessionFor(input?.sessionId, identity);
        if ("failure" in lookup) return failure(lookup.failure, lookup.failure === "DENIED" ? "Settings access was denied." : "Settings session is no longer available.");
        const session = lookup.session;
        touch(session);
        try {
          const current = await createSnapshot(session);
          if (!Number.isSafeInteger(input.revision) || input.revision !== session.revision) {
            return withSnapshotFailure("STALE", current, "Settings changed. Review the current snapshot before discarding.");
          }
          if (session.draft.size || session.issues.length || session.conflicts.size) {
            session.draft.clear();
            session.baselines.clear();
            session.conflicts.clear();
            session.secretConflicts.clear();
            session.missingDirty.clear();
            session.issues = [];
            incrementRevision(session);
          }
          return snapshotResult(await createSnapshot(session, true));
        } catch {
          return failure("UNAVAILABLE", "Settings could not be discarded.");
        }
      }),

    action: (call, input) => {
      let shouldEmit = false;
      return enqueue(async () => {
        if (!active()) return failure("UNAVAILABLE", "Settings provider is unavailable.");
        sweepExpired();
        const actionId = input?.actionId;
        let actionPermission: string;
        try {
          if (typeof actionId !== "string") return failure("DENIED", "Settings access was denied.");
          actionPermission = settingsPermissions.action(context.name, actionId);
        } catch {
          return failure("DENIED", "Settings access was denied.");
        }
        const identity = await authorize(call, input?.delegation, [settingsPermissions.read(context.name), actionPermission]);
        if (!identity) return failure("DENIED", "Settings access was denied.");
        const lookup = sessionFor(input?.sessionId, identity);
        if ("failure" in lookup) return failure(lookup.failure, lookup.failure === "DENIED" ? "Settings access was denied." : "Settings session is no longer available.");
        const session = lookup.session;
        touch(session);
        let actionFinished = false;
        try {
          const current = await createSnapshot(session);
          if (!Number.isSafeInteger(input.revision) || input.revision !== session.revision) {
            return withSnapshotFailure("STALE", current, "Settings changed. Review the current snapshot before running this action.");
          }
          const findAction = (items: SettingsItem[]): SettingsItem | undefined => {
            for (const item of items) {
              if (item.kind === "action" && item.id === actionId) return item;
              if (item.kind === "group") {
                const nested = findAction(item.items);
                if (nested) return nested;
              }
            }
            return undefined;
          };
          const target = findAction(current.items);
          if (!target || target.kind !== "action") {
            return withSnapshotFailure("INVALID", current, "The action does not exist in the current settings tree.");
          }
          if (target.disabled) return withSnapshotFailure("DISABLED", current, target.disabledReason ?? "This action is disabled.");
          if (target.confirmation && input.confirmed !== true) {
            return withSnapshotFailure("INVALID", current, "Explicit confirmation is required for this action.");
          }
          if (!options.action) return failure("UNAVAILABLE", "This settings provider does not support actions.");
          if (!active()) return failure("UNAVAILABLE", "Settings provider is unavailable.");
          let actionResult: void | SettingsActionResult;
          try {
            actionResult = await options.action(actionId);
            actionFinished = true;
          } catch {
            // The callback may have changed a secret before it failed. Without an
            // acknowledgement, conservatively prevent stale secret drafts from saving.
            await syncAllSessions("all");
            shouldEmit = true;
            return failure("OUTCOME_UNKNOWN", "The action did not report whether it completed.");
          }
          let changedSecretIds: ReadonlySet<string> | undefined;
          try {
            changedSecretIds = actionChangedSecretIds(actionResult);
          } catch {
            // The action completed, but its secret-change acknowledgement is unusable.
            await syncAllSessions("all");
            shouldEmit = true;
            return failure("OUTCOME_UNKNOWN", "The action completed without a valid change acknowledgement.");
          }
          await syncAllSessions(changedSecretIds);
          shouldEmit = true;
          return snapshotResult(await createSnapshot(session));
        } catch {
          return failure(
            actionFinished ? "OUTCOME_UNKNOWN" : "UNAVAILABLE",
            actionFinished ? "The action completed, but its final state could not be read." : "The action could not be evaluated.",
          );
        }
      }).then(async (result) => {
        if (shouldEmit) await emitChanged();
        return result;
      });
    },

    close: (call, input) =>
      enqueue(async () => {
        if (!active()) return;
        sweepExpired();
        const identity = await authorize(call, input?.delegation, permissionsForReadWrite(false));
        if (!identity || typeof input?.sessionId !== "string") return;
        const session = sessions.get(input.sessionId);
        if (!session || session.userId !== identity.userId || session.caller !== identity.caller) return;
        sessions.delete(session.id);
        clearSession(session);
      }),
  };

  return {
    scope,
    dispose() {
      disposed = true;
      scrubSessions();
    },
    async changed() {
      if (disposed) return;
      await enqueue(async () => {
        if (!disposed) await syncAllSessions("all");
      });
      if (!disposed) await emitChanged();
    },
  };
}
