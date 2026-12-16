import { expect, test } from "bun:test";
import { createSettingsProvider, settingsPermissions } from "../src/index.js";
import type { PluginContext, SettingsItem, SettingsResult } from "../src/index.js";

const call = { caller: "plugin:client" };
const access = { delegation: "proof" };

function contextFor(name: string, options: {
  permissions?: string[];
  check?: (input: { userId?: string; caller?: string; permission: string }) => boolean;
  emit?: (ref: string, event: string, data: unknown) => unknown;
} = {}) {
  return {
    name,
    tokens: {
      verifyDelegation: () => ({
        userId: "alice",
        plugin: name,
        permissions: options.permissions ?? ["settings.*"],
        issuedAt: 1,
        expiresAt: 100,
      }),
    },
    permissions: {
      check: (input: { userId?: string; caller?: string; permission: string }) => ({
        allowed: options.check?.(input) ?? true,
        userId: input.userId,
      }),
    },
    emit: async (ref: string, event: string, data: unknown) => {
      await options.emit?.(ref, event, data);
      return { cancelled: false, cancels: [], errors: [] };
    },
  } as unknown as PluginContext;
}

test("mutations stay bound to the opening caller and recheck current write grants", async () => {
  let writeGranted = true;
  let committed = "small";
  const provider = createSettingsProvider(contextFor("grant-provider", {
    check: ({ permission }) => permission !== settingsPermissions.write("grant-provider") || writeGranted,
  }), {
    title: "Access",
    items: () => [{ kind: "input", id: "model", label: "Model", mode: "configured", type: "text", value: committed }],
    commit: (patch) => { committed = String(patch.model); },
  });

  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const otherCaller = await provider.scope.change({ caller: "plugin:other-client" }, {
      ...access, sessionId: opened.snapshot.sessionId, revision: opened.snapshot.revision,
      inputId: "model", mode: "configured", op: "set", value: "large",
    });
    expect(otherCaller).toMatchObject({ ok: false, code: "DENIED" });
    expect(otherCaller).not.toHaveProperty("snapshot");
    expect(committed).toBe("small");

    const staged = await provider.scope.change(call, {
      ...access, sessionId: opened.snapshot.sessionId, revision: opened.snapshot.revision,
      inputId: "model", mode: "configured", op: "set", value: "large",
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;

    writeGranted = false;
    const deniedSave = await provider.scope.save(call, {
      ...access, sessionId: opened.snapshot.sessionId, revision: staged.snapshot.revision,
    });
    expect(deniedSave).toMatchObject({ ok: false, code: "DENIED" });
    expect(deniedSave).not.toHaveProperty("snapshot");
    expect(committed).toBe("small");
  } finally {
    provider.dispose();
  }
});

test("a conflicting draft keeps the competing committed value available for review", async () => {
  let committedModel = "small";
  const provider = createSettingsProvider(contextFor("review-provider"), {
    title: "Models",
    items: () => [
      { kind: "input", id: "model", label: "Model", mode: "configured", type: "text", value: committedModel },
      { kind: "display", id: "current-model", label: "Currently committed", type: "text", text: committedModel },
    ],
    commit: (patch) => { committedModel = String(patch.model); },
  });

  try {
    const first = await provider.scope.open(call, access);
    const second = await provider.scope.open(call, access);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    const firstDraft = await provider.scope.change(call, {
      ...access, sessionId: first.snapshot.sessionId, revision: first.snapshot.revision,
      inputId: "model", mode: "configured", op: "set", value: "large",
    });
    const secondDraft = await provider.scope.change(call, {
      ...access, sessionId: second.snapshot.sessionId, revision: second.snapshot.revision,
      inputId: "model", mode: "configured", op: "set", value: "medium",
    });
    expect(firstDraft.ok && secondDraft.ok).toBe(true);
    if (!firstDraft.ok || !secondDraft.ok) return;

    const secondSave = await provider.scope.save(call, {
      ...access, sessionId: second.snapshot.sessionId, revision: secondDraft.snapshot.revision,
    });
    expect(secondSave.ok).toBe(true);
    if (!secondSave.ok) return;

    const reviewed = await provider.scope.refresh(call, { ...access, sessionId: first.snapshot.sessionId });
    expect(reviewed.ok).toBe(true);
    if (!reviewed.ok) return;
    expect(reviewed.snapshot.conflicts).toEqual(["model"]);
    expect(reviewed.snapshot.items).toContainEqual(expect.objectContaining({ id: "model", value: "large" }));
    expect(reviewed.snapshot.items).toContainEqual(expect.objectContaining({ id: "current-model", text: "medium" }));
    expect(await provider.scope.save(call, {
      ...access, sessionId: first.snapshot.sessionId, revision: reviewed.snapshot.revision,
    })).toMatchObject({ ok: false, code: "CONFLICT" });
  } finally {
    provider.dispose();
  }
});

test("display refresh advances sequence without staling edits, while changed actions stale confirmations", async () => {
  let usage = 62;
  let account = "primary";
  let committedValue = "small";
  let actionCalls = 0;
  const provider = createSettingsProvider(contextFor("refresh-provider"), {
    title: "Runtime settings",
    items: () => [
      { kind: "input", id: "model", label: "Model", mode: "configured", type: "text", value: committedValue },
      { kind: "display", id: "usage", label: "Usage", type: "stat", value: usage },
      { kind: "action", id: "disconnect", label: "Disconnect", confirmation: {
        title: "Disconnect account", description: `Disconnect ${account}?`,
      } },
    ],
    commit: (patch) => { committedValue = String(patch.model); },
    action: () => { actionCalls += 1; },
  });

  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const staged = await provider.scope.change(call, {
      ...access, sessionId: opened.snapshot.sessionId, revision: opened.snapshot.revision,
      inputId: "model", mode: "configured", op: "set", value: "large",
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;

    usage = 63;
    await provider.changed();
    const displayRefresh = await provider.scope.refresh(call, { ...access, sessionId: opened.snapshot.sessionId });
    expect(displayRefresh.ok).toBe(true);
    if (!displayRefresh.ok) return;
    expect(displayRefresh.snapshot.sequence).toBeGreaterThan(staged.snapshot.sequence);
    expect(displayRefresh.snapshot.revision).toBe(staged.snapshot.revision);
    expect(displayRefresh.snapshot.items).toContainEqual(expect.objectContaining({ id: "usage", value: 63 }));

    const saved = await provider.scope.save(call, {
      ...access, sessionId: opened.snapshot.sessionId, revision: displayRefresh.snapshot.revision,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    const actionSession = await provider.scope.open(call, access);
    expect(actionSession.ok).toBe(true);
    if (!actionSession.ok) return;
    account = "secondary";
    await provider.changed();
    const changedAction = await provider.scope.refresh(call, { ...access, sessionId: actionSession.snapshot.sessionId });
    expect(changedAction.ok).toBe(true);
    if (!changedAction.ok) return;
    expect(changedAction.snapshot.revision).toBeGreaterThan(actionSession.snapshot.revision);

    const staleConfirmation = await provider.scope.action(call, {
      ...access, sessionId: actionSession.snapshot.sessionId, revision: actionSession.snapshot.revision,
      actionId: "disconnect", confirmed: true,
    });
    expect(staleConfirmation).toMatchObject({ ok: false, code: "STALE" });
    expect(actionCalls).toBe(0);
  } finally {
    provider.dispose();
  }
});

test("dependent choices validate on save while a live edit succeeds independently", async () => {
  let committed = { provider: "local", model: "local-small", enabled: true };
  const commits: Array<Record<string, unknown>> = [];
  const provider = createSettingsProvider(contextFor("dependent-provider"), {
    title: "Provider settings",
    items: (draft) => {
      const selectedProvider = String(draft.provider ?? committed.provider);
      const items: SettingsItem[] = [
        { kind: "input", id: "provider", label: "Provider", mode: "configured", type: "select", value: committed.provider,
          options: [{ value: "local", label: "Local" }, { value: "cloud", label: "Cloud" }] },
        { kind: "input", id: "model", label: "Model", mode: "configured", type: "select", value: committed.model,
          options: selectedProvider === "cloud"
            ? [{ value: "cloud-large", label: "Cloud large" }]
            : [{ value: "local-small", label: "Local small" }] },
        { kind: "input", id: "enabled", label: "Enabled", mode: "live", type: "boolean", value: committed.enabled },
      ];
      return items;
    },
    validate: (patch) => {
      const selectedProvider = String(patch.provider ?? committed.provider);
      const selectedModel = String(patch.model ?? committed.model);
      return selectedProvider === "cloud" && selectedModel !== "cloud-large"
        ? [{ inputId: "model", message: "Choose a model available from Cloud." }]
        : [];
    },
    commit: (patch) => {
      commits.push(structuredClone(patch));
      committed = { ...committed, ...patch };
    },
  });

  try {
    const opened = await provider.scope.open(call, access);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const cloudDraft = await provider.scope.change(call, {
      ...access, sessionId: opened.snapshot.sessionId, revision: opened.snapshot.revision,
      inputId: "provider", mode: "configured", op: "set", value: "cloud",
    });
    expect(cloudDraft.ok).toBe(true);
    if (!cloudDraft.ok) return;
    expect(cloudDraft.snapshot.issues).toEqual([{ inputId: "model", message: "Choose a model available from Cloud." }]);
    expect(cloudDraft.snapshot.items).toContainEqual(expect.objectContaining({
      id: "model", value: "local-small", options: [{ value: "cloud-large", label: "Cloud large" }],
    }));

    const live = await provider.scope.change(call, {
      ...access, sessionId: opened.snapshot.sessionId, revision: cloudDraft.snapshot.revision,
      inputId: "enabled", mode: "live", op: "set", value: false,
    });
    expect(live.ok).toBe(true);
    if (!live.ok) return;
    expect(committed).toEqual({ provider: "local", model: "local-small", enabled: false });
    expect(live.snapshot.dirty).toEqual(["provider"]);
    expect(live.snapshot.issues).toEqual(cloudDraft.snapshot.issues);

    const invalidSave = await provider.scope.save(call, {
      ...access, sessionId: opened.snapshot.sessionId, revision: live.snapshot.revision,
    });
    expect(invalidSave).toMatchObject({ ok: false, code: "INVALID" });
    if (invalidSave.ok || invalidSave.code !== "INVALID") return;
    expect(invalidSave.snapshot.dirty).toEqual(["provider"]);
    expect(committed.provider).toBe("local");

    const modelDraft = await provider.scope.change(call, {
      ...access, sessionId: opened.snapshot.sessionId, revision: invalidSave.snapshot.revision,
      inputId: "model", mode: "configured", op: "set", value: "cloud-large",
    });
    expect(modelDraft.ok).toBe(true);
    if (!modelDraft.ok) return;
    expect(modelDraft.snapshot.issues).toEqual([]);
    const saved = await provider.scope.save(call, {
      ...access, sessionId: opened.snapshot.sessionId, revision: modelDraft.snapshot.revision,
    });
    expect(saved.ok).toBe(true);
    expect(committed).toEqual({ provider: "cloud", model: "cloud-large", enabled: false });
    expect(commits).toEqual([
      { enabled: false },
      { provider: "cloud", model: "cloud-large" },
    ]);
  } finally {
    provider.dispose();
  }
});

test("competing secret drafts conflict without exposing either secret", async () => {
  let committedSecret = "original-secret";
  const events: unknown[] = [];
  const provider = createSettingsProvider(contextFor("secret-conflict-provider", {
    emit: (_ref, _event, data) => { events.push(data); },
  }), {
    title: "Credentials",
    items: () => [{ kind: "input", id: "api-key", label: "API key", mode: "configured", type: "secret", isSet: committedSecret !== "" }],
    commit: (patch) => { committedSecret = String(patch["api-key"] ?? ""); },
  });

  try {
    const first = await provider.scope.open(call, access);
    const second = await provider.scope.open(call, access);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    const firstDraft = await provider.scope.change(call, {
      ...access, sessionId: first.snapshot.sessionId, revision: first.snapshot.revision,
      inputId: "api-key", mode: "configured", op: "set", value: "first-replacement-secret",
    });
    const secondDraft = await provider.scope.change(call, {
      ...access, sessionId: second.snapshot.sessionId, revision: second.snapshot.revision,
      inputId: "api-key", mode: "configured", op: "set", value: "second-replacement-secret",
    });
    expect(firstDraft.ok && secondDraft.ok).toBe(true);
    if (!firstDraft.ok || !secondDraft.ok) return;
    const secondSave = await provider.scope.save(call, {
      ...access, sessionId: second.snapshot.sessionId, revision: secondDraft.snapshot.revision,
    });
    expect(secondSave.ok).toBe(true);
    if (!secondSave.ok) return;

    const refreshed = await provider.scope.refresh(call, { ...access, sessionId: first.snapshot.sessionId });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.snapshot.conflicts).toEqual(["api-key"]);
    expect(refreshed.snapshot.items).toContainEqual(expect.objectContaining({ id: "api-key", isSet: true, pending: "replace" }));
    const blocked = await provider.scope.save(call, {
      ...access, sessionId: first.snapshot.sessionId, revision: refreshed.snapshot.revision,
    });
    expect(blocked).toMatchObject({ ok: false, code: "CONFLICT" });
    if (blocked.ok) return;

    const acknowledged = await provider.scope.change(call, {
      ...access, sessionId: first.snapshot.sessionId, revision: refreshed.snapshot.revision,
      inputId: "api-key", mode: "configured", op: "set", value: "first-replacement-secret",
    });
    expect(acknowledged.ok).toBe(true);
    if (!acknowledged.ok) return;
    const firstSave = await provider.scope.save(call, {
      ...access, sessionId: first.snapshot.sessionId, revision: acknowledged.snapshot.revision,
    });
    expect(firstSave.ok).toBe(true);
    expect(committedSecret).toBe("first-replacement-secret");

    const visibleResults: Array<SettingsResult | unknown> = [firstDraft, secondDraft, secondSave, refreshed, blocked, acknowledged, firstSave, events];
    for (const result of visibleResults) {
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("first-replacement-secret");
      expect(serialized).not.toContain("second-replacement-secret");
      expect(serialized).not.toContain("original-secret");
    }
  } finally {
    provider.dispose();
  }
});

test("actions acknowledge secret rotations across sessions without exposing secret values", async () => {
  let committedSecret = "original-secret-bytes";
  const events: unknown[] = [];
  const provider = createSettingsProvider(contextFor("secret-action-provider", {
    emit: (_ref, _event, data) => { events.push(data); },
  }), {
    title: "Credentials",
    items: () => [
      { kind: "input", id: "api-key", label: "API key", mode: "configured", type: "secret", isSet: committedSecret !== "" },
      { kind: "action", id: "refresh-status", label: "Refresh status" },
      { kind: "action", id: "rotate-key", label: "Rotate API key" },
    ],
    commit: (patch) => { committedSecret = String(patch["api-key"] ?? ""); },
    action: async (id) => {
      if (id !== "rotate-key") return;
      committedSecret = "rotated-secret-bytes";
      return { changedSecretIds: ["api-key"] };
    },
  });

  try {
    const first = await provider.scope.open(call, access);
    const second = await provider.scope.open(call, access);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    const firstDraft = await provider.scope.change(call, {
      ...access, sessionId: first.snapshot.sessionId, revision: first.snapshot.revision,
      inputId: "api-key", mode: "configured", op: "set", value: "first-replacement-secret",
    });
    const secondDraft = await provider.scope.change(call, {
      ...access, sessionId: second.snapshot.sessionId, revision: second.snapshot.revision,
      inputId: "api-key", mode: "configured", op: "set", value: "second-replacement-secret",
    });
    expect(firstDraft.ok && secondDraft.ok).toBe(true);
    if (!firstDraft.ok || !secondDraft.ok) return;

    const unrelatedAction = await provider.scope.action(call, {
      ...access, sessionId: first.snapshot.sessionId, revision: firstDraft.snapshot.revision,
      actionId: "refresh-status",
    });
    expect(unrelatedAction.ok).toBe(true);
    if (!unrelatedAction.ok) return;
    expect(unrelatedAction.snapshot.conflicts).toEqual([]);

    const rotation = await provider.scope.action(call, {
      ...access, sessionId: first.snapshot.sessionId, revision: unrelatedAction.snapshot.revision,
      actionId: "rotate-key",
    });
    expect(rotation.ok).toBe(true);
    if (!rotation.ok) return;
    expect(rotation.snapshot.conflicts).toEqual(["api-key"]);
    expect(rotation.snapshot.items).toContainEqual(expect.objectContaining({ id: "api-key", isSet: true, pending: "replace" }));
    expect(await provider.scope.save(call, {
      ...access, sessionId: first.snapshot.sessionId, revision: rotation.snapshot.revision,
    })).toMatchObject({ ok: false, code: "CONFLICT" });

    const refreshedSecond = await provider.scope.refresh(call, { ...access, sessionId: second.snapshot.sessionId });
    expect(refreshedSecond.ok).toBe(true);
    if (!refreshedSecond.ok) return;
    expect(refreshedSecond.snapshot.conflicts).toEqual(["api-key"]);
    expect(refreshedSecond.snapshot.items).toContainEqual(expect.objectContaining({ id: "api-key", isSet: true, pending: "replace" }));
    expect(refreshedSecond.snapshot.items).toContainEqual(expect.objectContaining({
      kind: "display", id: "api-key__current_value", text: "The saved secret changed. Its value is hidden.",
    }));
    expect(await provider.scope.save(call, {
      ...access, sessionId: second.snapshot.sessionId, revision: refreshedSecond.snapshot.revision,
    })).toMatchObject({ ok: false, code: "CONFLICT" });

    const firstAcknowledged = await provider.scope.change(call, {
      ...access, sessionId: first.snapshot.sessionId, revision: rotation.snapshot.revision,
      inputId: "api-key", mode: "configured", op: "set", value: "first-replacement-secret",
    });
    expect(firstAcknowledged.ok).toBe(true);
    if (!firstAcknowledged.ok) return;
    expect(firstAcknowledged.snapshot.conflicts).toEqual([]);
    const firstSaved = await provider.scope.save(call, {
      ...access, sessionId: first.snapshot.sessionId, revision: firstAcknowledged.snapshot.revision,
    });
    expect(firstSaved.ok).toBe(true);
    expect(committedSecret).toBe("first-replacement-secret");

    const secondAfterFirstSave = await provider.scope.refresh(call, { ...access, sessionId: second.snapshot.sessionId });
    expect(secondAfterFirstSave.ok).toBe(true);
    if (!secondAfterFirstSave.ok) return;
    expect(secondAfterFirstSave.snapshot.conflicts).toEqual(["api-key"]);
    const secondAcknowledged = await provider.scope.change(call, {
      ...access, sessionId: second.snapshot.sessionId, revision: secondAfterFirstSave.snapshot.revision,
      inputId: "api-key", mode: "configured", op: "set", value: "second-replacement-secret",
    });
    expect(secondAcknowledged.ok).toBe(true);
    if (!secondAcknowledged.ok) return;
    const secondSaved = await provider.scope.save(call, {
      ...access, sessionId: second.snapshot.sessionId, revision: secondAcknowledged.snapshot.revision,
    });
    expect(secondSaved.ok).toBe(true);
    expect(committedSecret).toBe("second-replacement-secret");

    const visibleResults: Array<SettingsResult | unknown> = [
      first, second, firstDraft, secondDraft, unrelatedAction, rotation, refreshedSecond,
      firstAcknowledged, firstSaved, secondAfterFirstSave, secondAcknowledged, secondSaved, events,
    ];
    for (const result of visibleResults) {
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("original-secret-bytes");
      expect(serialized).not.toContain("rotated-secret-bytes");
      expect(serialized).not.toContain("first-replacement-secret");
      expect(serialized).not.toContain("second-replacement-secret");
    }
  } finally {
    provider.dispose();
  }
});
