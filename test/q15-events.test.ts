import { expect, test } from "bun:test";
import { startCore } from "@windline/core";
import type { EventEnd, EventEnvelope, PluginContext } from "@windline/sdk";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

const HOOK_KEY = "agent@1:ToolRun";

function writeProvider(home: string, name = "provider", provides: string[] = ["agent@1"]) {
  const scopesLiteral = provides.map((ref) => `${JSON.stringify(ref)}: {}`).join(", ");
  return writePlugin(
    home,
    name,
    { provides: provides as `${string}@${bigint}`[] },
    `
      export let emit;
      export default {
        scopes: { ${scopesLiteral} },
        init(context) { emit = context.emit; },
      };
    `,
  );
}

test("concurrent edit hooks run together on isolated drafts and merge disjoint edits", async () => {
  await withTempHome(async (home) => {
    const providerDir = await writeProvider(home);
    const editorADir = await writePlugin(
      home,
      "editor-a",
      { hooks: [HOOK_KEY] },
      `
        let onEnter;
        export const entered = new Promise((resolve) => { onEnter = resolve; });
        let onRelease;
        export const gate = new Promise((resolve) => { onRelease = resolve; });
        export function release() { onRelease(); }
        export let savedDraft;
        export let seenAfterGate;
        export default {
          hooks: {
            "${HOOK_KEY}": {
              async edit(envelope) {
                savedDraft = envelope.data;
                envelope.data.a = "from-a";
                envelope.data.nested.left = 1;
                onEnter();
                await gate;
                seenAfterGate = structuredClone(envelope.data);
              },
            },
          },
          init() {},
        };
      `,
    );
    const editorBDir = await writePlugin(
      home,
      "editor-b",
      { hooks: [HOOK_KEY] },
      `
        let onEnter;
        export const entered = new Promise((resolve) => { onEnter = resolve; });
        let onRelease;
        export const gate = new Promise((resolve) => { onRelease = resolve; });
        export function release() { onRelease(); }
        export let seenAfterGate;
        export default {
          hooks: {
            "${HOOK_KEY}": {
              async edit(envelope) {
                envelope.data.b = "from-b";
                envelope.data.nested.right = 2;
                onEnter();
                await gate;
                seenAfterGate = structuredClone(envelope.data);
              },
            },
          },
          init() {},
        };
      `,
    );
    const observerDir = await writePlugin(
      home,
      "observer",
      { hooks: [HOOK_KEY] },
      `
        export let checkedData;
        export let endInfo;
        export default {
          hooks: {
            "${HOOK_KEY}": {
              check(envelope) {
                checkedData = envelope.data;
              },
              end(info) {
                endInfo = info;
              },
            },
          },
          init() {},
        };
      `,
    );

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      const { emit }: Pick<PluginContext, "emit"> = await loadPlugin(providerDir);
      const editorA = await loadPlugin(editorADir);
      const editorB = await loadPlugin(editorBDir);
      const observer = await loadPlugin(observerDir);

      let runData: unknown;
      const emitPromise = emit(
        "agent@1",
        "ToolRun",
        { base: true, nested: { keep: "yes" } },
        (envelope) => {
          runData = envelope.data;
          return "ok";
        },
      );

      await Promise.all([editorA.entered, editorB.entered]);
      editorA.release();
      await Bun.sleep(0);
      expect(editorA.seenAfterGate.a).toBe("from-a");
      editorA.savedDraft.a = "late write";
      editorB.release();

      const outcome = await emitPromise;
      expect(outcome.cancelled).toBe(false);
      expect(outcome.cancels).toEqual([]);
      expect(outcome.result).toBe("ok");

      // Each editor only saw its own mutations, not the other concurrent editor's.
      expect(editorA.seenAfterGate).toEqual({
        base: true,
        a: "from-a",
        nested: { keep: "yes", left: 1 },
      });
      expect(editorB.seenAfterGate).toEqual({
        base: true,
        b: "from-b",
        nested: { keep: "yes", right: 2 },
      });

      const expectedMerged = {
        base: true,
        a: "from-a",
        b: "from-b",
        nested: { keep: "yes", left: 1, right: 2 },
      };
      expect(observer.checkedData).toEqual(expectedMerged);
      expect(runData).toEqual(expectedMerged);
      expect(observer.endInfo.cancelled).toBe(false);
      expect(observer.endInfo.envelope.data).toEqual(expectedMerged);
    } finally {
      await core.stop();
    }
  });
});

test("no-op writes do not count as changes or conflict with real edits or authority checks", async () => {
  await withTempHome(async (home) => {
    const providerDir = await writeProvider(home);
    await writePlugin(
      home,
      "noop-editor",
      { hooks: [HOOK_KEY] },
      `
        export default {
          hooks: {
            "${HOOK_KEY}": {
              edit(envelope) {
                envelope.data.command = "ls";
                envelope.data.items = ["a", "b"];
                envelope.data.caller = "plugin:caller";
                envelope.data.ownerUserId = "user-1";
                envelope.data.delegation = { sig: "abc" };
              },
            },
          },
          init() {},
        };
      `,
    );
    await writePlugin(
      home,
      "real-editor",
      { hooks: [HOOK_KEY] },
      `
        export default {
          hooks: {
            "${HOOK_KEY}": {
              edit(envelope) {
                envelope.data.command = "pwd";
                envelope.data.items = ["x"];
              },
            },
          },
          init() {},
        };
      `,
    );

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      const { emit }: Pick<PluginContext, "emit"> = await loadPlugin(providerDir);
      let runData: unknown;
      const outcome = await emit(
        "agent@1",
        "ToolRun",
        {
          command: "ls",
          items: ["a", "b"],
          caller: "plugin:caller",
          ownerUserId: "user-1",
          delegation: { sig: "abc" },
        },
        (envelope) => {
          runData = envelope.data;
          return "ran";
        },
      );

      expect(outcome.cancelled).toBe(false);
      expect(outcome.cancels).toEqual([]);
      expect(outcome.result).toBe("ran");
      expect(runData).toEqual({
        command: "pwd",
        items: ["x"],
        caller: "plugin:caller",
        ownerUserId: "user-1",
        delegation: { sig: "abc" },
      });
    } finally {
      await core.stop();
    }
  });
});

test("rejects overlapping edits to the same path and skips check and run while running end", async () => {
  await withTempHome(async (home) => {
    const providerDir = await writeProvider(home);
    await writePlugin(
      home,
      "editor-1",
      { hooks: [HOOK_KEY] },
      `
        export default {
          hooks: {
            "${HOOK_KEY}": {
              edit(envelope) { envelope.data.args.path = "/tmp/one"; },
            },
          },
          init() {},
        };
      `,
    );
    await writePlugin(
      home,
      "editor-2",
      { hooks: [HOOK_KEY] },
      `
        export default {
          hooks: {
            "${HOOK_KEY}": {
              edit(envelope) { envelope.data.args.path = "/tmp/two"; },
            },
          },
          init() {},
        };
      `,
    );
    const observerDir = await writePlugin(
      home,
      "observer",
      { hooks: [HOOK_KEY] },
      `
        export let checkCalled = false;
        export let endInfo;
        export default {
          hooks: {
            "${HOOK_KEY}": {
              check() { checkCalled = true; },
              end(info) { endInfo = info; },
            },
          },
          init() {},
        };
      `,
    );

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      const { emit }: Pick<PluginContext, "emit"> = await loadPlugin(providerDir);
      const observer = await loadPlugin(observerDir);

      let runCalled = false;
      const outcome = await emit(
        "agent@1",
        "ToolRun",
        { args: { path: "/tmp/orig" } },
        () => {
          runCalled = true;
          return "should-not-run";
        },
      );

      expect(outcome.cancelled).toBe(true);
      expect(outcome.result).toBeUndefined();
      expect(outcome.cancels.length).toBe(1);
      expect(outcome.cancels[0].reason?.toLowerCase()).toContain("conflict");
      expect(observer.checkCalled).toBe(false);
      expect(runCalled).toBe(false);
      expect(observer.endInfo.cancelled).toBe(true);
      expect(observer.endInfo.cancels).toEqual(outcome.cancels);
    } finally {
      await core.stop();
    }
  });
});

test("rejects ancestor/descendant edits when one editor replaces or deletes parent and another edits child", async () => {
  for (const mode of ["replace", "delete"] as const) {
    await withTempHome(async (home) => {
      const providerDir = await writeProvider(home);
      const parentEdit =
        mode === "replace"
          ? `envelope.data.nested = { replaced: true };`
          : `delete envelope.data.nested;`;
      await writePlugin(
        home,
        "parent-editor",
        { hooks: [HOOK_KEY] },
        `
          export default {
            hooks: {
              "${HOOK_KEY}": {
                edit(envelope) { ${parentEdit} },
              },
            },
            init() {},
          };
        `,
      );
      await writePlugin(
        home,
        "child-editor",
        { hooks: [HOOK_KEY] },
        `
          export default {
            hooks: {
              "${HOOK_KEY}": {
                edit(envelope) { envelope.data.nested.value = 99; },
              },
            },
            init() {},
          };
        `,
      );
      const observerDir = await writePlugin(
        home,
        "observer",
        { hooks: [HOOK_KEY] },
        `
          export let checkCalled = false;
          export let endInfo;
          export default {
            hooks: {
              "${HOOK_KEY}": {
                check() { checkCalled = true; },
                end(info) { endInfo = info; },
              },
            },
            init() {},
          };
        `,
      );

      const core = await startCore({ home });
      try {
        expect(core.rejected).toEqual([]);
        const { emit }: Pick<PluginContext, "emit"> = await loadPlugin(providerDir);
        const observer = await loadPlugin(observerDir);

        let runCalled = false;
        const outcome = await emit("agent@1", "ToolRun", { nested: { value: 1 } }, () => {
          runCalled = true;
        });

        expect(outcome.cancelled).toBe(true);
        expect(outcome.cancels.length).toBe(1);
        expect(observer.checkCalled).toBe(false);
        expect(runCalled).toBe(false);
        expect(observer.endInfo.cancelled).toBe(true);
      } finally {
        await core.stop();
      }
    });
  }
});

test("rejects concurrent edits to the same array but merges edits to two different arrays", async () => {
  await withTempHome(async (home) => {
    const providerDir = await writeProvider(home);
    await writePlugin(
      home,
      "same-array-1",
      { hooks: ["agent@1:SameArray"] },
      `
        export default {
          hooks: {
            "agent@1:SameArray": {
              edit(envelope) { envelope.data.items[0] = "changed-0"; },
            },
          },
          init() {},
        };
      `,
    );
    await writePlugin(
      home,
      "same-array-2",
      { hooks: ["agent@1:SameArray"] },
      `
        export default {
          hooks: {
            "agent@1:SameArray": {
              edit(envelope) { envelope.data.items[1] = "changed-1"; },
            },
          },
          init() {},
        };
      `,
    );
    await writePlugin(
      home,
      "diff-array-1",
      { hooks: ["agent@1:DiffArrays"] },
      `
        export default {
          hooks: {
            "agent@1:DiffArrays": {
              edit(envelope) { envelope.data.tags[0] = "v2"; },
            },
          },
          init() {},
        };
      `,
    );
    await writePlugin(
      home,
      "diff-array-2",
      { hooks: ["agent@1:DiffArrays"] },
      `
        export default {
          hooks: {
            "agent@1:DiffArrays": {
              edit(envelope) { envelope.data.files[0] = "b.txt"; },
            },
          },
          init() {},
        };
      `,
    );

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      const { emit }: Pick<PluginContext, "emit"> = await loadPlugin(providerDir);

      let sameArrayRan = false;
      const sameOutcome = await emit(
        "agent@1",
        "SameArray",
        { items: ["a", "b"] },
        () => {
          sameArrayRan = true;
        },
      );
      expect(sameOutcome.cancelled).toBe(true);
      expect(sameArrayRan).toBe(false);

      let diffData: unknown;
      const diffOutcome = await emit(
        "agent@1",
        "DiffArrays",
        { tags: ["v1"], files: ["a.txt"] },
        (envelope) => {
          diffData = envelope.data;
          return "merged";
        },
      );
      expect(diffOutcome.cancelled).toBe(false);
      expect(diffOutcome.result).toBe("merged");
      expect(diffData).toEqual({ tags: ["v2"], files: ["b.txt"] });
    } finally {
      await core.stop();
    }
  });
});

test("rejects mutation of authority fields (direct, delete, add, nested delegation.sig, authority.ownerUserId)", async () => {
  const cases: Array<{ name: string; initial: Record<string, unknown>; mutation: string }> = [
    {
      name: "direct caller change",
      initial: { caller: "plugin:orig" },
      mutation: `envelope.data.caller = "plugin:spoof";`,
    },
    {
      name: "direct ownerUserId change",
      initial: { ownerUserId: "user-1" },
      mutation: `envelope.data.ownerUserId = "user-2";`,
    },
    {
      name: "direct delegation change",
      initial: { delegation: "tok-1" },
      mutation: `envelope.data.delegation = "tok-2";`,
    },
    {
      name: "delete caller",
      initial: { caller: "plugin:orig", ok: true },
      mutation: `delete envelope.data.caller;`,
    },
    {
      name: "add ownerUserId",
      initial: { ok: true },
      mutation: `envelope.data.ownerUserId = "injected";`,
    },
    {
      name: "nested delegation.sig",
      initial: { delegation: { sig: "valid-sig" } },
      mutation: `envelope.data.delegation.sig = "forged-sig";`,
    },
    {
      name: "nested authority.ownerUserId",
      initial: { authority: { ownerUserId: "user-1" } },
      mutation: `envelope.data.authority.ownerUserId = "user-2";`,
    },
  ];

  for (const testCase of cases) {
    await withTempHome(async (home) => {
      const providerDir = await writeProvider(home);
      await writePlugin(
        home,
        "bad-editor",
        { hooks: [HOOK_KEY] },
        `
          export default {
            hooks: {
              "${HOOK_KEY}": {
                edit(envelope) { ${testCase.mutation} },
              },
            },
            init() {},
          };
        `,
      );
      const observerDir = await writePlugin(
        home,
        "observer",
        { hooks: [HOOK_KEY] },
        `
          export let checkCalled = false;
          export let endInfo;
          export default {
            hooks: {
              "${HOOK_KEY}": {
                check() { checkCalled = true; },
                end(info) { endInfo = info; },
              },
            },
            init() {},
          };
        `,
      );

      const core = await startCore({ home });
      try {
        expect(core.rejected).toEqual([]);
        const { emit }: Pick<PluginContext, "emit"> = await loadPlugin(providerDir);
        const observer = await loadPlugin(observerDir);

        let runCalled = false;
        const outcome = await emit("agent@1", "ToolRun", testCase.initial, () => {
          runCalled = true;
        });

        expect(outcome.cancelled).toBe(true);
        expect(outcome.cancels.length).toBe(1);
        expect(observer.checkCalled).toBe(false);
        expect(runCalled).toBe(false);
        expect(observer.endInfo.cancelled).toBe(true);
      } finally {
        await core.stop();
      }
    });
  }
});

test("rejects an edit hook that throws or rejects and still runs end", async () => {
  await withTempHome(async (home) => {
    const providerDir = await writeProvider(home);
    await writePlugin(
      home,
      "throwing-editor",
      { hooks: [HOOK_KEY] },
      `
        export default {
          hooks: {
            "${HOOK_KEY}": {
              async edit() {
                throw new Error("editor exploded");
              },
            },
          },
          init() {},
        };
      `,
    );
    const observerDir = await writePlugin(
      home,
      "observer",
      { hooks: [HOOK_KEY] },
      `
        export let checkCalled = false;
        export let endInfo;
        export default {
          hooks: {
            "${HOOK_KEY}": {
              check() { checkCalled = true; },
              end(info) { endInfo = info; },
            },
          },
          init() {},
        };
      `,
    );

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      const { emit }: Pick<PluginContext, "emit"> = await loadPlugin(providerDir);
      const observer = await loadPlugin(observerDir);

      let runCalled = false;
      const outcome = await emit("agent@1", "ToolRun", { x: 1 }, () => {
        runCalled = true;
      });

      expect(outcome.cancelled).toBe(true);
      expect(outcome.cancels).toEqual([
        { by: "plugin:throwing-editor", reason: "editor exploded" },
      ]);
      expect(observer.checkCalled).toBe(false);
      expect(runCalled).toBe(false);
      expect(observer.endInfo.cancelled).toBe(true);
      expect(observer.endInfo.cancels).toEqual(outcome.cancels);
    } finally {
      await core.stop();
    }
  });
});

test("validates eventSchemas per provider on multi-provider scopes and per-emit schema options", async () => {
  await withTempHome(async (home) => {
    const toolsADir = await writePlugin(
      home,
      "tools-a",
      { provides: ["tools@1"] },
      `
        export let emit;
        export default {
          scopes: { "tools@1": {} },
          eventSchemas: {
            "tools@1:Run": {
              type: "object",
              required: ["cmd"],
              properties: { cmd: { type: "string" } },
              additionalProperties: false,
            },
          },
          init(context) { emit = context.emit; },
        };
      `,
    );
    const toolsBDir = await writePlugin(
      home,
      "tools-b",
      { provides: ["tools@1"] },
      `
        export let emit;
        export default {
          scopes: { "tools@1": {} },
          eventSchemas: {
            "tools@1:Run": {
              type: "object",
              required: ["count"],
              properties: { count: { type: "integer", minimum: 1 } },
              additionalProperties: false,
            },
          },
          init(context) { emit = context.emit; },
        };
      `,
    );
    const editorDir = await writePlugin(
      home,
      "schema-editor",
      { hooks: ["tools@1:Run"] },
      `
        export let mode = "noop";
        export function setMode(next) { mode = next; }
        export default {
          hooks: {
            "tools@1:Run": {
              edit(envelope) {
                if (mode === "valid-cmd") envelope.data.cmd = "echo hi";
                if (mode === "break-type") envelope.data.cmd = 12345;
                if (mode === "delete-required") delete envelope.data.cmd;
              },
            },
          },
          init() {},
        };
      `,
    );
    const observerDir = await writePlugin(
      home,
      "observer",
      { hooks: ["tools@1:Run"] },
      `
        export let checkCount = 0;
        export let lastEnd;
        export function reset() { checkCount = 0; lastEnd = undefined; }
        export default {
          hooks: {
            "tools@1:Run": {
              check() { checkCount += 1; },
              end(info) { lastEnd = info; },
            },
          },
          init() {},
        };
      `,
    );

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      const toolsA: Pick<PluginContext, "emit"> = await loadPlugin(toolsADir);
      const toolsB: Pick<PluginContext, "emit"> = await loadPlugin(toolsBDir);
      const editor = await loadPlugin(editorDir);
      const observer = await loadPlugin(observerDir);

      // Valid merged payload passes tools-a schema.
      editor.setMode("valid-cmd");
      let ran = false;
      const okA = await toolsA.emit("tools@1", "Run", { cmd: "ls" }, (env) => {
        ran = true;
        return env.data;
      });
      expect(okA.cancelled).toBe(false);
      expect(ran).toBe(true);
      expect(okA.result).toEqual({ cmd: "echo hi" });
      expect(observer.checkCount).toBe(1);

      // tools-b uses its own independent schema for tools@1:Run.
      editor.setMode("noop");
      observer.reset();
      const okB = await toolsB.emit("tools@1", "Run", { count: 3 }, (env) => env.data);
      expect(okB.cancelled).toBe(false);
      expect(okB.result).toEqual({ count: 3 });
      expect(observer.checkCount).toBe(1);

      // Invalid merged payload (wrong type) fails closed before check and run.
      editor.setMode("break-type");
      observer.reset();
      let ranBadType = false;
      const badType = await toolsA.emit("tools@1", "Run", { cmd: "ls" }, () => {
        ranBadType = true;
      });
      expect(badType.cancelled).toBe(true);
      expect(badType.cancels[0].by).toBe("core");
      expect(badType.cancels[0].reason).toContain("schema validation");
      expect(ranBadType).toBe(false);
      expect(observer.checkCount).toBe(0);
      expect(observer.lastEnd.cancelled).toBe(true);

      // Invalid merged payload (deleted required field) fails closed.
      editor.setMode("delete-required");
      observer.reset();
      const missingReq = await toolsA.emit("tools@1", "Run", { cmd: "ls" }, () => "nope");
      expect(missingReq.cancelled).toBe(true);
      expect(missingReq.cancels[0].reason).toContain("schema validation");
      expect(observer.checkCount).toBe(0);

      // Invalid original payload with no editors (different event name) fails closed via per-emit schema.
      const perEmitSchema = {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string", minLength: 2 } },
      };
      let perEmitRan = false;
      const perEmitBad = await toolsA.emit(
        "tools@1",
        "Custom",
        { id: "x" },
        () => {
          perEmitRan = true;
        },
        { schema: perEmitSchema },
      );
      expect(perEmitBad.cancelled).toBe(true);
      expect(perEmitBad.cancels[0].by).toBe("core");
      expect(perEmitBad.cancels[0].reason).toContain("schema validation");
      expect(perEmitRan).toBe(false);

      const perEmitGood = await toolsA.emit(
        "tools@1",
        "Custom",
        { id: "ok" },
        (env) => env.data,
        { schema: perEmitSchema },
      );
      expect(perEmitGood.cancelled).toBe(false);
      expect(perEmitGood.result).toEqual({ id: "ok" });
    } finally {
      await core.stop();
    }
  });
});

test("rejects invalid eventSchemas declarations (undeclared scope or invalid schema) before init", async () => {
  await withTempHome(async (home) => {
    const undeclaredDir = await writePlugin(
      home,
      "undeclared-schema",
      { provides: ["agent@1"] },
      `
        export let initCalled = false;
        export default {
          scopes: { "agent@1": {} },
          eventSchemas: {
            "other@1:Run": { type: "object" },
          },
          init() { initCalled = true; },
        };
      `,
    );
    const invalidSchemaDir = await writePlugin(
      home,
      "invalid-schema",
      { provides: ["tools@1"] },
      `
        export let initCalled = false;
        export default {
          scopes: { "tools@1": {} },
          eventSchemas: {
            "tools@1:Run": { type: "not-a-valid-json-schema-type" },
          },
          init() { initCalled = true; },
        };
      `,
    );

    const core = await startCore({ home });
    try {
      expect(core.plugins).toEqual([]);
      expect(core.rejected.map((r) => r.name).sort()).toEqual([
        "invalid-schema",
        "undeclared-schema",
      ]);
      const undeclared = await loadPlugin(undeclaredDir);
      const invalidSchema = await loadPlugin(invalidSchemaDir);
      expect(undeclared.initCalled).toBe(false);
      expect(invalidSchema.initCalled).toBe(false);
    } finally {
      await core.stop();
    }
  });
});

test("defensively copies and deep-freezes approved payload before check and run", async () => {
  await withTempHome(async (home) => {
    const providerDir = await writeProvider(home);
    const editorDir = await writePlugin(
      home,
      "draft-holder",
      { hooks: [HOOK_KEY] },
      `
        let onEnter;
        export const entered = new Promise((resolve) => { onEnter = resolve; });
        let onRelease;
        export const gate = new Promise((resolve) => { onRelease = resolve; });
        export function release() { onRelease(); }
        export let savedDraft;
        export default {
          hooks: {
            "${HOOK_KEY}": {
              async edit(envelope) {
                savedDraft = envelope.data;
                envelope.data.nested.flag = "edited";
                onEnter();
                await gate;
              },
            },
          },
          init() {},
        };
      `,
    );
    const checkerDir = await writePlugin(
      home,
      "checker",
      { hooks: [HOOK_KEY] },
      `
        export let checkEnvelope;
        export let mutateThrew = false;
        export let nestedFrozen = false;
        export let arrayFrozen = false;
        export default {
          hooks: {
            "${HOOK_KEY}": {
              check(envelope) {
                checkEnvelope = envelope;
                nestedFrozen = Object.isFrozen(envelope.data.nested);
                arrayFrozen = Object.isFrozen(envelope.data.list);
                try {
                  envelope.data.nested.flag = "tampered";
                } catch {
                  mutateThrew = true;
                }
              },
            },
          },
          init() {},
        };
      `,
    );

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      const { emit }: Pick<PluginContext, "emit"> = await loadPlugin(providerDir);
      const editor = await loadPlugin(editorDir);
      const checker = await loadPlugin(checkerDir);

      const original = { nested: { flag: "orig" }, list: [1, 2] };
      let runEnvelope: EventEnvelope<typeof original> | undefined;
      let runMutateThrew = false;

      const emitPromise = emit("agent@1", "ToolRun", original, (envelope) => {
        runEnvelope = envelope;
        // Mutating the saved draft after edit resolved must not affect run.
        editor.savedDraft.nested.flag = "post-edit-mutation";
        try {
          (envelope.data.list as number[]).push(3);
        } catch {
          runMutateThrew = true;
        }
        return envelope.data.nested.flag;
      });

      await editor.entered;
      // Mutate caller's original object while emit is in flight.
      original.nested.flag = "caller-mutated";
      original.list.push(99);
      editor.release();

      const outcome = await emitPromise;
      expect(outcome.cancelled).toBe(false);
      expect(outcome.result).toBe("edited");
      expect(checker.checkEnvelope.data === runEnvelope?.data).toBe(true);
      expect(Object.isFrozen(checker.checkEnvelope.data)).toBe(true);
      expect(checker.nestedFrozen).toBe(true);
      expect(checker.arrayFrozen).toBe(true);
      expect(checker.mutateThrew).toBe(true);
      expect(runMutateThrew).toBe(true);
      expect(runEnvelope?.data).toEqual({ nested: { flag: "edited" }, list: [1, 2] });
    } finally {
      await core.stop();
    }
  });
});

test("runs check hooks concurrently, handles cancel decision and throwing check hook", async () => {
  await withTempHome(async (home) => {
    const providerDir = await writeProvider(home);
    const checkADir = await writePlugin(
      home,
      "check-a",
      { hooks: [HOOK_KEY] },
      `
        let onEnter;
        export let entered = new Promise((resolve) => { onEnter = resolve; });
        let onRelease;
        let gate = new Promise((resolve) => { onRelease = resolve; });
        export function release() { onRelease(); }
        export let mode = "allow";
        export function configure(nextMode) {
          mode = nextMode;
          entered = new Promise((resolve) => { onEnter = resolve; });
          gate = new Promise((resolve) => { onRelease = resolve; });
        }
        export default {
          hooks: {
            "${HOOK_KEY}": {
              async check() {
                onEnter();
                await gate;
                if (mode === "cancel") return { cancel: true, reason: "denied by policy" };
                if (mode === "throw") throw new Error("check crashed");
              },
            },
          },
          init() {},
        };
      `,
    );
    const checkBDir = await writePlugin(
      home,
      "check-b",
      { hooks: [HOOK_KEY] },
      `
        let onEnter;
        export let entered = new Promise((resolve) => { onEnter = resolve; });
        let onRelease;
        let gate = new Promise((resolve) => { onRelease = resolve; });
        export function release() { onRelease(); }
        export function reset() {
          entered = new Promise((resolve) => { onEnter = resolve; });
          gate = new Promise((resolve) => { onRelease = resolve; });
        }
        export let lastEnd;
        export default {
          hooks: {
            "${HOOK_KEY}": {
              async check() {
                onEnter();
                await gate;
              },
              end(info) { lastEnd = info; },
            },
          },
          init() {},
        };
      `,
    );

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      const { emit }: Pick<PluginContext, "emit"> = await loadPlugin(providerDir);
      const checkA = await loadPlugin(checkADir);
      const checkB = await loadPlugin(checkBDir);

      // Case 1: Concurrent cancel decision.
      checkA.configure("cancel");
      checkB.reset();
      let runCalled = false;
      const cancelPromise = emit("agent@1", "ToolRun", { n: 1 }, () => {
        runCalled = true;
      });
      await Promise.all([checkA.entered, checkB.entered]);
      checkA.release();
      checkB.release();

      const cancelOutcome = await cancelPromise;
      expect(cancelOutcome.cancelled).toBe(true);
      expect(cancelOutcome.cancels).toEqual([
        { by: "plugin:check-a", reason: "denied by policy" },
      ]);
      expect(runCalled).toBe(false);
      expect((checkB.lastEnd as EventEnd).cancelled).toBe(true);

      // Case 2: Throwing check hook fails closed.
      checkA.configure("throw");
      checkB.reset();
      runCalled = false;
      const throwPromise = emit("agent@1", "ToolRun", { n: 2 }, () => {
        runCalled = true;
      });
      await Promise.all([checkA.entered, checkB.entered]);
      checkA.release();
      checkB.release();

      const throwOutcome = await throwPromise;
      expect(throwOutcome.cancelled).toBe(true);
      expect(throwOutcome.cancels).toEqual([
        { by: "plugin:check-a", reason: "check crashed" },
      ]);
      expect(runCalled).toBe(false);
      expect((checkB.lastEnd as EventEnd).cancelled).toBe(true);
    } finally {
      await core.stop();
    }
  });
});

test("times out a hung check hook, fails closed, skips run, and still runs end", async () => {
  await withTempHome(async (home) => {
    const providerDir = await writeProvider(home);
    const hungDir = await writePlugin(
      home,
      "hung-check",
      { hooks: [HOOK_KEY] },
      `
        export let endInfo;
        export default {
          hooks: {
            "${HOOK_KEY}": {
              check() {
                return new Promise(() => {});
              },
              end(info) {
                endInfo = info;
              },
            },
          },
          init() {},
        };
      `,
    );

    const core = await startCore({ home, checkTimeoutMs: 50 });
    try {
      expect(core.rejected).toEqual([]);
      const { emit }: Pick<PluginContext, "emit"> = await loadPlugin(providerDir);
      const hung = await loadPlugin(hungDir);

      let runCalled = false;
      const outcome = await emit("agent@1", "ToolRun", { ok: true }, () => {
        runCalled = true;
      });

      expect(outcome.cancelled).toBe(true);
      expect(outcome.cancels).toEqual([
        { by: "plugin:hung-check", reason: "Check hook timed out after 50ms." },
      ]);
      expect(runCalled).toBe(false);
      expect(hung.endInfo.cancelled).toBe(true);
      expect(hung.endInfo.cancels).toEqual(outcome.cancels);
    } finally {
      await core.stop();
    }
  });
});

test("rejects a plugin declaring both pre and check on the same hook key before init", async () => {
  await withTempHome(async (home) => {
    const conflictDir = await writePlugin(
      home,
      "both-pre-and-check",
      { hooks: [HOOK_KEY] },
      `
        export let initCalled = false;
        export default {
          hooks: {
            "${HOOK_KEY}": {
              pre() {},
              check() {},
            },
          },
          init() { initCalled = true; },
        };
      `,
    );

    const core = await startCore({ home });
    try {
      expect(core.plugins).toEqual([]);
      expect(core.rejected.length).toBe(1);
      expect(core.rejected[0].name).toBe("both-pre-and-check");
      expect(core.rejected[0].reason).toContain("pre");
      expect(core.rejected[0].reason).toContain("check");
      const mod = await loadPlugin(conflictDir);
      expect(mod.initCalled).toBe(false);
    } finally {
      await core.stop();
    }
  });
});

test("mutable native values and uncloneable edits never reach check or run", async () => {
  await withTempHome(async (home) => {
    const provider = await writeProvider(home);
    const editor = await writePlugin(home, "editor", { hooks: [HOOK_KEY] }, `
      export const ends = [];
      export let checks = 0;
      export default {
        init() {},
        hooks: { "${HOOK_KEY}": {
          edit({ data }) { data.value = data.kind === "map" ? new Map() : () => {}; },
          check() { checks++; },
          end(info) { ends.push(info); },
        } },
      };
    `);
    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      const { emit }: Pick<PluginContext, "emit"> = await loadPlugin(provider);
      let runs = 0;
      const run = () => ++runs;
      for (const value of [new Map(), new Date(), new Uint8Array([1])]) {
        await expect(emit("agent@1", "ToolRun", { value }, run)).rejects.toThrow(/plain records/);
      }
      for (const kind of ["map", "function"]) {
        const result = await emit("agent@1", "ToolRun", { kind }, run);
        expect(result.cancelled).toBe(true);
        expect(result.cancels[0].by).toBe("plugin:editor");
      }
      const { ends, checks } = await loadPlugin(editor);
      expect(ends).toHaveLength(2);
      expect(ends.map((end: EventEnd) => end.envelope.data)).toEqual([{ kind: "map" }, { kind: "function" }]);
      expect(checks).toBe(0);
      expect(runs).toBe(0);
    } finally {
      await core.stop();
    }
  });
});

test("enforces editableFields from plugin definition and per-emit options across providers", async () => {
  await withTempHome(async (home) => {
    const providerADir = await writePlugin(
      home,
      "provider-a",
      { provides: ["tools@1"] },
      `
        export let emit;
        export default {
          scopes: { "tools@1": {} },
          editableFields: {
            "tools@1:Run": ["/text", "/options/limit"],
            "tools@1:Locked": [],
          },
          init(context) { emit = context.emit; },
        };
      `,
    );
    const providerBDir = await writePlugin(
      home,
      "provider-b",
      { provides: ["tools@1"] },
      `
        export let emit;
        export default {
          scopes: { "tools@1": {} },
          init(context) { emit = context.emit; },
        };
      `,
    );
    const editorDir = await writePlugin(
      home,
      "field-editor",
      { hooks: ["tools@1:Run", "tools@1:Locked"] },
      `
        export let mode = "allowed";
        export function setMode(next) { mode = next; }
        export default {
          hooks: {
            "tools@1:Run": {
              edit({ data }) {
                if (mode === "allowed") {
                  data.text = "edited";
                  data.options.limit = 50;
                } else if (mode === "sibling") {
                  data.options.other = "nope";
                } else if (mode === "delete-unlisted") {
                  delete data.secret;
                } else if (mode === "override-target") {
                  data.extra = "from-override";
                } else if (mode === "authority") {
                  data.caller = "plugin:spoof";
                }
              },
            },
            "tools@1:Locked": {
              edit({ data }) {
                if (mode === "touch-locked") data.text = "changed";
              },
            },
          },
          init() {},
        };
      `,
    );
    const observerDir = await writePlugin(
      home,
      "observer",
      { hooks: ["tools@1:Run", "tools@1:Locked"] },
      `
        export let checkCount = 0;
        export let lastEnd;
        export function reset() { checkCount = 0; lastEnd = undefined; }
        export default {
          hooks: {
            "tools@1:Run": {
              check() { checkCount += 1; },
              end(info) { lastEnd = info; },
            },
            "tools@1:Locked": {
              check() { checkCount += 1; },
              end(info) { lastEnd = info; },
            },
          },
          init() {},
        };
      `,
    );

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      const providerA: Pick<PluginContext, "emit"> = await loadPlugin(providerADir);
      const providerB: Pick<PluginContext, "emit"> = await loadPlugin(providerBDir);
      const editor = await loadPlugin(editorDir);
      const observer = await loadPlugin(observerDir);

      // Allowed fields merge and reach check and run.
      editor.setMode("allowed");
      observer.reset();
      const allowed = await providerA.emit(
        "tools@1",
        "Run",
        { text: "orig", options: { limit: 10, other: "stay" }, secret: "keep" },
        (env) => env.data,
      );
      expect(allowed.cancelled).toBe(false);
      expect(allowed.result).toEqual({
        text: "edited",
        options: { limit: 50, other: "stay" },
        secret: "keep",
      });
      expect(observer.checkCount).toBe(1);

      // Unlisted nested sibling cancels the event and names the offending path.
      editor.setMode("sibling");
      observer.reset();
      let ran = false;
      const sibling = await providerA.emit(
        "tools@1",
        "Run",
        { text: "orig", options: { limit: 10, other: "stay" }, secret: "keep" },
        () => { ran = true; },
      );
      expect(sibling.cancelled).toBe(true);
      expect(sibling.cancels).toEqual([
        {
          by: "plugin:field-editor",
          reason: 'Edit hook plugin:field-editor cannot edit field "/options/other".',
        },
      ]);
      expect(ran).toBe(false);
      expect(observer.checkCount).toBe(0);
      expect(observer.lastEnd.cancelled).toBe(true);

      // Deleting an unlisted field cancels the event.
      editor.setMode("delete-unlisted");
      observer.reset();
      const deleted = await providerA.emit(
        "tools@1",
        "Run",
        { text: "orig", options: { limit: 10 }, secret: "keep" },
        () => "nope",
      );
      expect(deleted.cancelled).toBe(true);
      expect(deleted.cancels[0].reason).toContain('"/secret"');
      expect(observer.checkCount).toBe(0);

      // Provider B has no editableFields list, so it keeps existing unrestricted behavior.
      editor.setMode("sibling");
      observer.reset();
      const unrestricted = await providerB.emit(
        "tools@1",
        "Run",
        { text: "orig", options: { limit: 10, other: "stay" } },
        (env) => env.data,
      );
      expect(unrestricted.cancelled).toBe(false);
      expect(unrestricted.result).toEqual({ text: "orig", options: { limit: 10, other: "nope" } });

      // Empty editableFields list rejects any edit, allows no-op.
      editor.setMode("touch-locked");
      observer.reset();
      const locked = await providerA.emit("tools@1", "Locked", { text: "orig" }, () => "nope");
      expect(locked.cancelled).toBe(true);
      expect(locked.cancels[0].reason).toContain('"/text"');
      expect(observer.checkCount).toBe(0);

      editor.setMode("noop");
      const lockedNoop = await providerA.emit("tools@1", "Locked", { text: "orig" }, (env) => env.data);
      expect(lockedNoop.cancelled).toBe(false);
      expect(lockedNoop.result).toEqual({ text: "orig" });

      // Per-emit editableFields overrides the provider's declared list.
      editor.setMode("override-target");
      const overridden = await providerA.emit(
        "tools@1",
        "Run",
        { text: "orig", extra: "orig" },
        (env) => env.data,
        { editableFields: ["/extra"] },
      );
      expect(overridden.cancelled).toBe(false);
      expect(overridden.result).toEqual({ text: "orig", extra: "from-override" });

      // Authority fields stay locked even when per-emit editableFields includes "" or "/caller".
      editor.setMode("authority");
      for (const editableFields of [[""], ["/caller"]]) {
        const authAttempt = await providerA.emit(
          "tools@1",
          "Run",
          { caller: "plugin:orig", text: "orig" },
          () => "nope",
          { editableFields },
        );
        expect(authAttempt.cancelled).toBe(true);
        expect(authAttempt.cancels[0].reason).toContain('"caller"');
      }

      // Malformed per-emit editableFields throws.
      await expect(
        providerA.emit("tools@1", "Run", { text: "orig" }, undefined, { editableFields: ["not-a-pointer"] }),
      ).rejects.toThrow(/Invalid JSON Pointer/);
    } finally {
      await core.stop();
    }
  });
});

test("rejects invalid editableFields declarations before init", async () => {
  await withTempHome(async (home) => {
    const undeclaredDir = await writePlugin(
      home,
      "undeclared-editable",
      { provides: ["agent@1"] },
      `
        export let initCalled = false;
        export default {
          scopes: { "agent@1": {} },
          editableFields: { "other@1:Run": ["/text"] },
          init() { initCalled = true; },
        };
      `,
    );
    const badPointerDir = await writePlugin(
      home,
      "bad-pointer",
      { provides: ["tools@1"] },
      `
        export let initCalled = false;
        export default {
          scopes: { "tools@1": {} },
          editableFields: { "tools@1:Run": ["missing-slash"] },
          init() { initCalled = true; },
        };
      `,
    );
    const badEscapeDir = await writePlugin(
      home,
      "bad-escape",
      { provides: ["tools@1"] },
      `
        export let initCalled = false;
        export default {
          scopes: { "tools@1": {} },
          editableFields: { "tools@1:Run": ["/a~2b"] },
          init() { initCalled = true; },
        };
      `,
    );

    const core = await startCore({ home });
    try {
      expect(core.plugins).toEqual([]);
      expect(core.rejected.map((r) => r.name).sort()).toEqual([
        "bad-escape",
        "bad-pointer",
        "undeclared-editable",
      ]);
      for (const dir of [undeclaredDir, badPointerDir, badEscapeDir]) {
        expect((await loadPlugin(dir)).initCalled).toBe(false);
      }
    } finally {
      await core.stop();
    }
  });
});

test("late draft mutations after edit approval cannot alter validated editableFields payload", async () => {
  await withTempHome(async (home) => {
    const providerDir = await writePlugin(
      home,
      "provider",
      { provides: ["agent@1"] },
      `
        export let emit;
        export default {
          scopes: { "agent@1": {} },
          editableFields: { "agent@1:ToolRun": ["/allowed"] },
          init(context) { emit = context.emit; },
        };
      `,
    );
    const editorDir = await writePlugin(
      home,
      "late-editor",
      { hooks: [HOOK_KEY] },
      `
        export let savedDraft;
        export let checkedData;
        export let endData;
        export default {
          hooks: {
            "${HOOK_KEY}": {
              edit(envelope) {
                savedDraft = envelope.data;
                envelope.data.allowed.text = "approved";
              },
              check(envelope) {
                // Late mutation to both listed and unlisted fields on saved draft.
                savedDraft.allowed.text = "tampered";
                savedDraft.locked.value = "tampered";
                checkedData = envelope.data;
              },
              end(info) {
                endData = info.envelope.data;
              },
            },
          },
          init() {},
        };
      `,
    );

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      const { emit }: Pick<PluginContext, "emit"> = await loadPlugin(providerDir);
      const editor = await loadPlugin(editorDir);

      let runData: unknown;
      const outcome = await emit(
        "agent@1",
        "ToolRun",
        { allowed: { text: "orig" }, locked: { value: "orig" } },
        (envelope) => {
          editor.savedDraft.locked.value = "tampered-in-run";
          runData = envelope.data;
          return envelope.data;
        },
      );

      const expected = { allowed: { text: "approved" }, locked: { value: "orig" } };
      expect(outcome.cancelled).toBe(false);
      expect(outcome.result).toEqual(expected);
      expect(editor.checkedData).toEqual(expected);
      expect(runData).toEqual(expected);
      expect(editor.endData).toEqual(expected);
      expect(editor.checkedData === runData).toBe(true);
      expect(Object.isFrozen(editor.checkedData)).toBe(true);
    } finally {
      await core.stop();
    }
  });
});
