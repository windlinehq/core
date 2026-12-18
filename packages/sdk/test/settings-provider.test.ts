import { expect, test } from "bun:test";
import { createSettingsProvider } from "../src/index.js";
import { settingsPermissions } from "../src/index.js";
import type { PluginContext, SettingsItem, SettingsResult } from "../src/index.js";

const call = { caller: "plugin:client" };
const access = { delegation: "proof" };

function setup(initial: Record<string, unknown> = { model: "small", enabled: true }) {
  let committed: Record<string, unknown> = {
    model: "small",
    enabled: true,
    ...structuredClone(initial),
  };
  const commits: Array<Record<string, unknown>> = [];
  const events: Array<{
    ref: string;
    event: string;
    data: unknown;
    options: unknown;
  }> = [];
  const context = {
    name: "example-provider",
    tokens: {
      verifyDelegation: () => ({
        userId: "alice",
        plugin: "example-provider",
        permissions: ["settings.*"],
        issuedAt: 1,
        expiresAt: 100,
      }),
    },
    permissions: { check: () => ({ allowed: true, userId: "alice" }) },
    emit: async (ref: string, event: string, data: unknown, _run: unknown, options: unknown) => {
      events.push({ ref, event, data, options });
      return { cancelled: false, cancels: [], errors: [] };
    },
  } as unknown as PluginContext;
  const provider = createSettingsProvider(context, {
    title: "Example",
    items: () => {
      const items: SettingsItem[] = [
        {
          kind: "input",
          id: "model",
          label: "Model",
          mode: "configured",
          type: "select",
          value: committed.model as string,
          options: [
            { value: "small", label: "Small" },
            { value: "medium", label: "Medium" },
            { value: "large", label: "Large" },
          ],
        },
      ];
      if (Object.hasOwn(committed, "enabled")) {
        items.push({
          kind: "input",
          id: "enabled",
          label: "Enabled",
          mode: "live",
          type: "boolean",
          value: committed.enabled as boolean,
        });
      }
      return items;
    },
    validate: (patch) => (Object.hasOwn(patch, "model") && patch.model === "" ? [{ inputId: "model", message: "Choose a model." }] : []),
    commit: (patch) => {
      for (const key of Object.keys(patch)) {
        if (patch[key] === undefined) delete committed[key];
        else committed[key] = structuredClone(patch[key]);
      }
      commits.push(structuredClone(patch));
    },
  });
  return {
    provider,
    committed: () => structuredClone(committed),
    commits,
    events,
  };
}

test("configured drafts stay private while live edits commit immediately and save commits drafts", async () => {
  const { provider, committed, commits, events } = setup();
  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const staged = await provider.scope.change(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      inputId: "model",
      mode: "configured",
      op: "set",
      value: "large",
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(staged.snapshot.items[0]).toMatchObject({ value: "large" });
    expect(staged.snapshot.dirty).toEqual(["model"]);
    expect(committed()).toEqual({ model: "small", enabled: true });
    expect(commits).toEqual([]);

    const live = await provider.scope.change(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: staged.snapshot.revision,
      inputId: "enabled",
      mode: "live",
      op: "set",
      value: false,
    });
    expect(live.ok).toBe(true);
    if (!live.ok) return;
    expect(committed()).toEqual({ model: "small", enabled: false });
    expect(live.snapshot.items[0]).toMatchObject({ value: "large" });
    expect(live.snapshot.items[1]).toMatchObject({ value: false });
    expect(live.snapshot.dirty).toEqual(["model"]);

    const saved = await provider.scope.save(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: live.snapshot.revision,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(committed()).toEqual({ model: "large", enabled: false });
    expect(saved.snapshot.dirty).toEqual([]);
    expect(commits).toHaveLength(2);
    expect(
      events.map(({ ref, event, data, options }) => ({
        ref,
        event,
        data,
        options,
      })),
    ).toEqual([
      {
        ref: "settings@1",
        event: "Changed",
        data: {},
        options: { editableFields: [] },
      },
      {
        ref: "settings@1",
        event: "Changed",
        data: {},
        options: { editableFields: [] },
      },
    ]);
  } finally {
    provider.dispose();
  }
});

test("saving a staged clear is blocked if the setting becomes disabled", async () => {
  let committed = "configured value";
  let disabled = false;
  const commits: Array<Record<string, unknown>> = [];
  const { context, events } = setupContext();
  const provider = createSettingsProvider(context, {
    title: "Availability",
    items: () => [
      {
        kind: "input",
        id: "setting",
        label: "Setting",
        mode: "configured",
        type: "text",
        value: committed,
        ...(disabled ? { disabled: true, disabledReason: "Setting is unavailable." } : {}),
      },
    ],
    commit(patch) {
      commits.push(structuredClone(patch));
      if (patch.setting === undefined) committed = "";
      else committed = String(patch.setting);
    },
  });
  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const staged = await provider.scope.change(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      inputId: "setting",
      mode: "configured",
      op: "clear",
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(staged.snapshot.dirty).toEqual(["setting"]);

    disabled = true;
    const refreshed = await provider.scope.refresh(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
    });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.snapshot.items[0]).toMatchObject({ disabled: true, disabledReason: "Setting is unavailable." });

    const saved = await provider.scope.save(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: refreshed.snapshot.revision,
    });
    expect(saved).toMatchObject({ ok: false, code: "DISABLED" });
    if ("snapshot" in saved) {
      expect(saved.snapshot.dirty).toEqual(["setting"]);
      expect(saved.snapshot.items[0]).toMatchObject({ disabled: true, disabledReason: "Setting is unavailable." });
      expect(saved.snapshot.items[0]).not.toHaveProperty("value");
    }
    expect(committed).toBe("configured value");
    expect(commits).toEqual([]);
    expect(events).toEqual([]);
  } finally {
    provider.dispose();
  }
});

test("conflicts block save until a fresh edit acknowledges the latest baseline", async () => {
  const { provider, committed } = setup({ model: "small" });
  try {
    const first = await provider.scope.open(call, access);
    const second = await provider.scope.open(call, access);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    const firstDraft = await provider.scope.change(call, {
      ...access,
      sessionId: first.snapshot.sessionId,
      revision: first.snapshot.revision,
      inputId: "model",
      mode: "configured",
      op: "set",
      value: "large",
    });
    const secondDraft = await provider.scope.change(call, {
      ...access,
      sessionId: second.snapshot.sessionId,
      revision: second.snapshot.revision,
      inputId: "model",
      mode: "configured",
      op: "set",
      value: "medium",
    });
    expect(firstDraft.ok && secondDraft.ok).toBe(true);
    if (!firstDraft.ok || !secondDraft.ok) return;
    const secondSave = await provider.scope.save(call, {
      ...access,
      sessionId: second.snapshot.sessionId,
      revision: secondDraft.snapshot.revision,
    });
    expect(secondSave.ok).toBe(true);
    expect(committed().model).toBe("medium");

    const refreshed = await provider.scope.refresh(call, {
      ...access,
      sessionId: first.snapshot.sessionId,
    });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.snapshot.conflicts).toEqual(["model"]);
    expect(refreshed.snapshot.revision).toBeGreaterThan(firstDraft.snapshot.revision);
    expect(refreshed.snapshot.items[0]).toMatchObject({ value: "large" });
    expect(refreshed.snapshot.items).toContainEqual({
      kind: "display",
      id: "model__current_value",
      label: "Current saved value for Model",
      type: "code",
      text: '"medium"',
    });
    const blocked = await provider.scope.save(call, {
      ...access,
      sessionId: first.snapshot.sessionId,
      revision: refreshed.snapshot.revision,
    });
    expect(blocked).toMatchObject({ ok: false, code: "CONFLICT" });

    const reviewed = await provider.scope.change(call, {
      ...access,
      sessionId: first.snapshot.sessionId,
      revision: refreshed.snapshot.revision,
      inputId: "model",
      mode: "configured",
      op: "set",
      value: "large",
    });
    expect(reviewed.ok).toBe(true);
    if (!reviewed.ok) return;
    expect(reviewed.snapshot.conflicts).toEqual([]);
    const overwrite = await provider.scope.save(call, {
      ...access,
      sessionId: first.snapshot.sessionId,
      revision: reviewed.snapshot.revision,
    });
    expect(overwrite.ok).toBe(true);
    expect(committed().model).toBe("large");
  } finally {
    provider.dispose();
  }
});

test("stale writes and closed sessions fail without applying edits", async () => {
  const { provider, committed } = setup({ model: "small" });
  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const stale = await provider.scope.change(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: 0,
      inputId: "model",
      mode: "configured",
      op: "set",
      value: "large",
    });
    expect(stale).toMatchObject({ ok: false, code: "STALE" });
    expect(committed().model).toBe("small");
    await provider.scope.close(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
    });
    expect(
      await provider.scope.refresh(call, {
        ...access,
        sessionId: opened.snapshot.sessionId,
      }),
    ).toMatchObject({ ok: false, code: "SESSION_GONE" });
  } finally {
    provider.dispose();
  }
});

test("secret drafts are redacted from snapshots", async () => {
  const context = {
    name: "secret-provider",
    tokens: {
      verifyDelegation: () => ({
        userId: "alice",
        plugin: "secret-provider",
        permissions: ["settings.*"],
        issuedAt: 1,
        expiresAt: 100,
      }),
    },
    permissions: { check: () => ({ allowed: true }) },
    emit: async () => ({ cancelled: false, cancels: [], errors: [] }),
  } as unknown as PluginContext;
  let persisted = "";
  const provider = createSettingsProvider(context, {
    title: "Secret settings",
    items: () => [
      {
        kind: "input",
        id: "api-key",
        label: "API key",
        mode: "configured",
        type: "secret",
        isSet: persisted !== "",
      },
    ],
    commit: (patch) => {
      persisted = String(patch["api-key"] ?? "");
    },
  });
  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const staged = await provider.scope.change(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      inputId: "api-key",
      mode: "configured",
      op: "set",
      value: "private-secret-bytes",
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(staged.snapshot.items[0]).toMatchObject({
      type: "secret",
      isSet: false,
      pending: "replace",
    });
    expect(staged.snapshot.items[0]).not.toHaveProperty("value");
    expect(JSON.stringify(staged.snapshot)).not.toContain("private-secret-bytes");
    const saved = await provider.scope.save(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: staged.snapshot.revision,
    });
    expect(saved.ok).toBe(true);
    expect(persisted).toBe("private-secret-bytes");
    if (saved.ok) expect(JSON.stringify(saved.snapshot)).not.toContain("private-secret-bytes");
  } finally {
    provider.dispose();
  }
});

test("draft values recompute dependent options without changing committed values", async () => {
  let committed = { provider: "local", model: "local-small" };
  const commits: Array<Record<string, unknown>> = [];
  const { context } = setupContext();
  const provider = createSettingsProvider(context, {
    title: "Dependent settings",
    items: (draft) => [
      {
        kind: "input",
        id: "provider",
        label: "Provider",
        mode: "configured",
        type: "select",
        value: committed.provider,
        options: [
          { value: "local", label: "Local" },
          { value: "cloud", label: "Cloud" },
        ],
      },
      {
        kind: "input",
        id: "model",
        label: "Model",
        mode: "configured",
        type: "select",
        value: committed.model,
        options:
          (draft.provider ?? committed.provider) === "cloud"
            ? [
                { value: "local-small", label: "Local small" },
                { value: "cloud-large", label: "Cloud large" },
              ]
            : [{ value: "local-small", label: "Local small" }],
      },
    ],
    commit(patch) {
      commits.push(structuredClone(patch));
      committed = { ...committed, ...patch };
    },
  });
  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const stagedProvider = await provider.scope.change(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      inputId: "provider",
      mode: "configured",
      op: "set",
      value: "cloud",
    });
    expect(stagedProvider.ok).toBe(true);
    if (!stagedProvider.ok) return;
    expect(committed.provider).toBe("local");
    expect(stagedProvider.snapshot.items[1]).toMatchObject({
      value: "local-small",
      options: [{ value: "local-small" }, { value: "cloud-large" }],
    });
    const stagedModel = await provider.scope.change(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: stagedProvider.snapshot.revision,
      inputId: "model",
      mode: "configured",
      op: "set",
      value: "cloud-large",
    });
    expect(stagedModel.ok).toBe(true);
    if (!stagedModel.ok) return;
    const saved = await provider.scope.save(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: stagedModel.snapshot.revision,
    });
    expect(saved.ok).toBe(true);
    expect(committed).toEqual({ provider: "cloud", model: "cloud-large" });
    expect(commits).toEqual([{ provider: "cloud", model: "cloud-large" }]);
  } finally {
    provider.dispose();
  }
});

test("secret replacements conflict after an empty update even when committed presence stays true", async () => {
  let committedSecret = "original-secret";
  let persistedPatch: Record<string, unknown> | undefined;
  const { context, events } = setupContext();
  const provider = createSettingsProvider(context, {
    title: "Credentials",
    items: () => [
      {
        kind: "input",
        id: "api-key",
        label: "API key",
        mode: "configured",
        type: "secret",
        isSet: committedSecret !== "",
      },
    ],
    commit(patch) {
      persistedPatch = structuredClone(patch);
      committedSecret = String(patch["api-key"] ?? "");
    },
  });
  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const staged = await provider.scope.change(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      inputId: "api-key",
      mode: "configured",
      op: "set",
      value: "replacement-secret",
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(JSON.stringify(staged.snapshot)).not.toContain("replacement-secret");

    committedSecret = "other-secret";
    await provider.changed();
    expect(events.at(-1)).toMatchObject({
      ref: "settings@1",
      event: "Changed",
      data: {},
    });
    const refreshed = await provider.scope.refresh(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
    });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.snapshot.conflicts).toEqual(["api-key"]);
    expect(JSON.stringify(refreshed.snapshot)).not.toContain("other-secret");

    const acknowledged = await provider.scope.change(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: refreshed.snapshot.revision,
      inputId: "api-key",
      mode: "configured",
      op: "set",
      value: "replacement-secret",
    });
    expect(acknowledged.ok).toBe(true);
    if (!acknowledged.ok) return;
    const saved = await provider.scope.save(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: acknowledged.snapshot.revision,
    });
    expect(saved.ok).toBe(true);
    expect(persistedPatch).toEqual({ "api-key": "replacement-secret" });
    expect(JSON.stringify(saved)).not.toContain("replacement-secret");
  } finally {
    provider.dispose();
  }
});

test("actions acknowledge changed secret IDs and conflict matching drafts without exposing bytes", async () => {
  let committedSecret = "original-secret";
  const { context, events } = setupContext();
  const provider = createSettingsProvider(context, {
    title: "Credential actions",
    items: () => [
      {
        kind: "input",
        id: "api-key",
        label: "API key",
        mode: "configured",
        type: "secret",
        isSet: committedSecret.length > 0,
      },
      { kind: "action", id: "rotate", label: "Rotate API key" },
    ],
    commit(patch) {
      committedSecret = String(patch["api-key"] ?? "");
    },
    action(id) {
      expect(id).toBe("rotate");
      committedSecret = "rotated-secret-bytes";
      return { changedSecretIds: ["api-key"] };
    },
  });
  try {
    const editor = await provider.scope.open(call, access);
    const actionOwner = await provider.scope.open(call, access);
    expect(editor.ok && actionOwner.ok).toBe(true);
    if (!editor.ok || !actionOwner.ok) return;

    const staged = await provider.scope.change(call, {
      ...access,
      sessionId: editor.snapshot.sessionId,
      revision: editor.snapshot.revision,
      inputId: "api-key",
      mode: "configured",
      op: "set",
      value: "pending-secret-bytes",
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;

    const rotated = await provider.scope.action(call, {
      ...access,
      sessionId: actionOwner.snapshot.sessionId,
      revision: actionOwner.snapshot.revision,
      actionId: "rotate",
    });
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) return;
    expect(JSON.stringify(rotated)).not.toContain("rotated-secret-bytes");
    expect(JSON.stringify(rotated)).not.toContain("pending-secret-bytes");
    expect(events.at(-1)).toMatchObject({ data: {} });

    const refreshed = await provider.scope.refresh(call, {
      ...access,
      sessionId: editor.snapshot.sessionId,
    });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.snapshot.conflicts).toEqual(["api-key"]);
    expect(refreshed.snapshot.items[0]).toMatchObject({ type: "secret", isSet: true, pending: "replace" });
    expect(JSON.stringify(refreshed.snapshot)).not.toContain("rotated-secret-bytes");

    const blocked = await provider.scope.save(call, {
      ...access,
      sessionId: editor.snapshot.sessionId,
      revision: refreshed.snapshot.revision,
    });
    expect(blocked).toMatchObject({ ok: false, code: "CONFLICT" });

    const acknowledged = await provider.scope.change(call, {
      ...access,
      sessionId: editor.snapshot.sessionId,
      revision: refreshed.snapshot.revision,
      inputId: "api-key",
      mode: "configured",
      op: "set",
      value: "pending-secret-bytes",
    });
    expect(acknowledged.ok).toBe(true);
    if (!acknowledged.ok) return;
    const saved = await provider.scope.save(call, {
      ...access,
      sessionId: editor.snapshot.sessionId,
      revision: acknowledged.snapshot.revision,
    });
    expect(saved.ok).toBe(true);
    expect(JSON.stringify(saved)).not.toContain("pending-secret-bytes");
  } finally {
    provider.dispose();
  }
});

test.each(["callback throws", "acknowledgement is invalid"] as const)(
"unknown action outcomes (%s) conflict dirty secrets before another session can save them", async (failureMode) => {
  let committedSecret = "original-secret";
  const { context, events } = setupContext();
  const provider = createSettingsProvider(context, {
    title: "Unknown credential action",
    items: () => [
      { kind: "input", id: "api-key", label: "API key", mode: "configured", type: "secret", isSet: committedSecret.length > 0 },
      { kind: "action", id: "rotate", label: "Rotate API key" },
    ],
    commit() {},
    action() {
      committedSecret = "rotated-secret-bytes";
      if (failureMode === "callback throws") throw new Error("connection closed after the rotation request");
      return { changedSecretIds: "api-key" } as unknown as { changedSecretIds: readonly string[] };
    },
  });
  try {
    const editor = await provider.scope.open(call, access);
    const actionOwner = await provider.scope.open(call, access);
    expect(editor.ok && actionOwner.ok).toBe(true);
    if (!editor.ok || !actionOwner.ok) return;
    const staged = await provider.scope.change(call, {
      ...access,
      sessionId: editor.snapshot.sessionId,
      revision: editor.snapshot.revision,
      inputId: "api-key",
      mode: "configured",
      op: "set",
      value: "pending-secret-bytes",
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;

    const outcome = await provider.scope.action(call, {
      ...access,
      sessionId: actionOwner.snapshot.sessionId,
      revision: actionOwner.snapshot.revision,
      actionId: "rotate",
    });
    expect(outcome).toMatchObject({ ok: false, code: "OUTCOME_UNKNOWN" });
    expect(events.at(-1)).toMatchObject({ data: {} });
    expect(JSON.stringify(events)).not.toContain("rotated-secret-bytes");

    const refreshed = await provider.scope.refresh(call, {
      ...access,
      sessionId: editor.snapshot.sessionId,
    });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.snapshot.conflicts).toEqual(["api-key"]);
    expect(JSON.stringify(refreshed.snapshot)).not.toContain("rotated-secret-bytes");
    const blocked = await provider.scope.save(call, {
      ...access,
      sessionId: editor.snapshot.sessionId,
      revision: refreshed.snapshot.revision,
    });
    expect(blocked).toMatchObject({ ok: false, code: "CONFLICT" });
  } finally {
    provider.dispose();
  }
});

test("unrelated live commits do not conflict with a staged secret", async () => {
  let committed = { secretSet: false, enabled: true };
  const { context } = setupContext();
  const provider = createSettingsProvider(context, {
    title: "Independent settings",
    items: () => [
      {
        kind: "input",
        id: "token",
        label: "Token",
        mode: "configured",
        type: "secret",
        isSet: committed.secretSet,
      },
      {
        kind: "input",
        id: "enabled",
        label: "Enabled",
        mode: "live",
        type: "boolean",
        value: committed.enabled,
      },
    ],
    commit(patch) {
      committed = { ...committed, ...patch };
    },
  });
  try {
    const first = await provider.scope.open(call, access);
    const second = await provider.scope.open(call, access);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    const stagedSecret = await provider.scope.change(call, {
      ...access,
      sessionId: first.snapshot.sessionId,
      revision: first.snapshot.revision,
      inputId: "token",
      mode: "configured",
      op: "set",
      value: "private-token",
    });
    expect(stagedSecret.ok).toBe(true);
    if (!stagedSecret.ok) return;
    const liveChange = await provider.scope.change(call, {
      ...access,
      sessionId: second.snapshot.sessionId,
      revision: second.snapshot.revision,
      inputId: "enabled",
      mode: "live",
      op: "set",
      value: false,
    });
    expect(liveChange.ok).toBe(true);
    const refreshed = await provider.scope.refresh(call, {
      ...access,
      sessionId: first.snapshot.sessionId,
    });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.snapshot.conflicts).toEqual([]);
    expect(refreshed.snapshot.dirty).toEqual(["token"]);
  } finally {
    provider.dispose();
  }
});

test("secret draft bytes are omitted from item callbacks and redacted in validation issues", async () => {
  const { context } = setupContext();
  const provider = createSettingsProvider(context, {
    title: "Secret validation",
    items: (draft) => [
      {
        kind: "input",
        id: "token",
        label: "Token",
        mode: "configured",
        type: "secret",
        isSet: false,
      },
      {
        kind: "display",
        id: "status",
        label: "Status",
        type: "text",
        text: `Draft token: ${String(draft.token ?? "none")}`,
      },
    ],
    validate: (patch) => (typeof patch.token === "string" ? [{ inputId: "token", message: `Rejected ${patch.token}` }] : []),
    commit() {},
  });
  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const staged = await provider.scope.change(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      inputId: "token",
      mode: "configured",
      op: "set",
      value: "sensitive-bytes",
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(staged.snapshot.issues).toEqual([{ inputId: "token", message: "Rejected [redacted]" }]);
    expect(staged.snapshot.items[1]).toMatchObject({
      text: "Draft token: none",
    });
    expect(JSON.stringify(staged.snapshot)).not.toContain("sensitive-bytes");
    const discarded = await provider.scope.discard(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: staged.snapshot.revision,
    });
    expect(discarded.ok).toBe(true);
    if (!discarded.ok) return;
    const shortSecret = await provider.scope.change(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: discarded.snapshot.revision,
      inputId: "token",
      mode: "configured",
      op: "set",
      value: "a",
    });
    expect(shortSecret.ok).toBe(true);
    if (!shortSecret.ok) return;
    expect(shortSecret.snapshot.issues).toEqual([{ inputId: "token", message: "Validation failed." }]);
    expect(shortSecret.snapshot.items[0]).toMatchObject({
      kind: "input",
      id: "token",
      type: "secret",
      pending: "replace",
    });
    expect(shortSecret.snapshot.items[1]).toMatchObject({
      kind: "display",
      id: "status",
      text: "Draft token: none",
    });
  } finally {
    provider.dispose();
  }
});

test("permission subset, user grants, and caller binding are checked on every call", async () => {
  const checked: Array<{
    userId?: string;
    caller?: string;
    permission: string;
  }> = [];
  const context = {
    name: "example-provider",
    tokens: {
      verifyDelegation: (token: string, input: { expectedPlugin?: string }) => {
        expect(token).toBe("proof");
        expect(input.expectedPlugin).toBe("example-provider");
        return {
          id: "delegation",
          userId: "alice",
          plugin: "example-provider",
          permissions: [settingsPermissions.read("example-provider"), settingsPermissions.write("example-provider")],
          issuedAt: 1,
          expiresAt: 100,
        };
      },
    },
    permissions: {
      check(input: { userId?: string; caller?: string; permission: string }) {
        checked.push(input);
        return {
          allowed: input.userId === "alice" && input.caller === "plugin:client",
          userId: input.userId,
        };
      },
    },
    emit: async () => ({ cancelled: false, cancels: [], errors: [] }),
  } as unknown as PluginContext;
  const provider = createSettingsProvider(context, {
    title: "Permission checks",
    items: () => [
      {
        kind: "input",
        id: "model",
        label: "Model",
        mode: "configured",
        type: "text",
        value: "small",
      },
    ],
    commit() {},
  });
  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const edited = await provider.scope.change(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      inputId: "model",
      mode: "configured",
      op: "set",
      value: "large",
    });
    expect(edited.ok).toBe(true);
    expect(checked.map(({ permission }) => permission)).toEqual([
      settingsPermissions.read("example-provider"),
      settingsPermissions.read("example-provider"),
      settingsPermissions.write("example-provider"),
    ]);
    const differentCaller = await provider.scope.refresh(
      { caller: "plugin:other-client" },
      {
        ...access,
        sessionId: opened.snapshot.sessionId,
      },
    );
    expect(differentCaller).toMatchObject({ ok: false, code: "DENIED" });
  } finally {
    provider.dispose();
  }

  const subsetContext = {
    name: "example-provider",
    tokens: {
      verifyDelegation: () => ({
        userId: "alice",
        plugin: "example-provider",
        permissions: [settingsPermissions.read("example-provider")],
      }),
    },
    permissions: { check: () => ({ allowed: true, userId: "alice" }) },
    emit: async () => ({ cancelled: false, cancels: [], errors: [] }),
  } as unknown as PluginContext;
  const subsetProvider = createSettingsProvider(subsetContext, {
    title: "Permission subset",
    items: () => [
      {
        kind: "input",
        id: "model",
        label: "Model",
        mode: "configured",
        type: "text",
        value: "small",
      },
    ],
    commit() {},
  });
  try {
    const opened = await subsetProvider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const denied = await subsetProvider.scope.change(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      inputId: "model",
      mode: "configured",
      op: "set",
      value: "large",
    });
    expect(denied).toMatchObject({ ok: false, code: "DENIED" });
  } finally {
    subsetProvider.dispose();
  }
});

test("actions require their own permission and explicit confirmation", async () => {
  const checked: string[] = [];
  const context = {
    name: "example-provider",
    tokens: {
      verifyDelegation: () => ({
        userId: "alice",
        plugin: "example-provider",
        permissions: [settingsPermissions.read("example-provider"), settingsPermissions.action("example-provider", "reconnect")],
      }),
    },
    permissions: {
      check(input: { permission: string }) {
        checked.push(input.permission);
        return { allowed: true, userId: "alice" };
      },
    },
    emit: async () => ({ cancelled: false, cancels: [], errors: [] }),
  } as unknown as PluginContext;
  let actions = 0;
  const provider = createSettingsProvider(context, {
    title: "Actions",
    items: () => [
      {
        kind: "group",
        id: "account",
        label: "Account",
        items: [
          {
            kind: "action",
            id: "reconnect",
            label: "Reconnect",
            confirmation: {
              title: "Reconnect?",
              description: "Refresh the connection.",
            },
          },
        ],
      },
    ],
    commit() {},
    action(id) {
      expect(id).toBe("reconnect");
      actions += 1;
    },
  });
  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const unconfirmed = await provider.scope.action(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      actionId: "reconnect",
    });
    expect(unconfirmed).toMatchObject({ ok: false, code: "INVALID" });
    expect(actions).toBe(0);
    const done = await provider.scope.action(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      actionId: "reconnect",
      confirmed: true,
    });
    expect(done.ok).toBe(true);
    expect(actions).toBe(1);
    expect(checked).toEqual([
      settingsPermissions.read("example-provider"),
      settingsPermissions.read("example-provider"),
      settingsPermissions.action("example-provider", "reconnect"),
      settingsPermissions.read("example-provider"),
      settingsPermissions.action("example-provider", "reconnect"),
    ]);
  } finally {
    provider.dispose();
  }
});

test("display-only updates advance sequence without invalidating edits", async () => {
  let quota = 3;
  const { context } = setupContext();
  const provider = createSettingsProvider(context, {
    title: "Quota",
    items: () => [
      {
        kind: "input",
        id: "enabled",
        label: "Enabled",
        mode: "configured",
        type: "boolean",
        value: true,
      },
      {
        kind: "display",
        id: "quota",
        label: "Quota",
        type: "stat",
        value: quota,
      },
    ],
    commit() {},
  });
  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    quota = 2;
    await provider.changed();
    const refreshed = await provider.scope.refresh(call, {
      ...access,
      sessionId: opened.snapshot.sessionId,
    });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.snapshot.sequence).toBeGreaterThan(opened.snapshot.sequence);
    expect(refreshed.snapshot.revision).toBe(opened.snapshot.revision);
    expect(refreshed.snapshot.items[1]).toMatchObject({ value: 2 });
  } finally {
    provider.dispose();
  }
});

test("a Changed hook can refresh its session and idle sessions expire", async () => {
  let provider: ReturnType<typeof createSettingsProvider>;
  let sessionId = "";
  let hookResult: SettingsResult | undefined;
  const base = setupContext();
  const context = {
    ...base.context,
    emit: async () => {
      if (sessionId)
        hookResult = await provider.scope.refresh(call, {
          ...access,
          sessionId,
        });
      return { cancelled: false, cancels: [], errors: [] };
    },
  } as unknown as PluginContext;
  let committed = "before";
  provider = createSettingsProvider(context, {
    title: "Sessions",
    idleTimeoutMs: 50,
    items: () => [
      {
        kind: "input",
        id: "value",
        label: "Value",
        mode: "configured",
        type: "text",
        value: committed,
      },
    ],
    commit(patch) {
      committed = String(patch.value);
    },
  });
  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    sessionId = opened.snapshot.sessionId;
    const staged = await provider.scope.change(call, {
      ...access,
      sessionId,
      revision: opened.snapshot.revision,
      inputId: "value",
      mode: "configured",
      op: "set",
      value: "after",
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    const save = provider.scope.save(call, {
      ...access,
      sessionId,
      revision: staged.snapshot.revision,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("refresh hook deadlocked")), 500);
    });
    let saved: Awaited<typeof save>;
    try {
      saved = await Promise.race([save, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    expect(saved.ok).toBe(true);
    expect(hookResult?.ok).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(await provider.scope.refresh(call, { ...access, sessionId })).toMatchObject({
      ok: false,
      code: "SESSION_GONE",
    });
  } finally {
    provider.dispose();
  }
});

function setupContext() {
  const events: Array<{ ref: string; event: string; data: unknown }> = [];
  const context = {
    name: "example-provider",
    tokens: {
      verifyDelegation: () => ({
        userId: "alice",
        plugin: "example-provider",
        permissions: ["settings.*"],
        issuedAt: 1,
        expiresAt: 100,
      }),
    },
    permissions: { check: () => ({ allowed: true, userId: "alice" }) },
    emit: async (ref: string, event: string, data: unknown) => {
      events.push({ ref, event, data });
      return { cancelled: false, cancels: [], errors: [] };
    },
  } as unknown as PluginContext;
  return { context, events };
}
