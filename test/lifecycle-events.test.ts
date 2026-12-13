import { expect, test } from "bun:test";
import { startCore } from "@windline/core";
import type { EventEnvelope, PluginContext, PluginLifecycleEvent, PluginManifest } from "@windline/sdk";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

const lifecycleHooks = ["core:PluginKIA", "core:PluginMIA", "core:PluginUnloaded"];
type LifecycleEnvelope = EventEnvelope<PluginLifecycleEvent, "core">;

async function writeLifecyclePlugin(home: string, name: string, fields: Partial<PluginManifest> = {}) {
  const hooks = fields.hooks ?? [];
  return writePlugin(home, name, fields, `
    export let context;
    export let unloaded = 0;
    export const checks = [];
    export const ends = [];
    export let onEnd;
    export function setOnEnd(fn) { onEnd = fn; }
    export default {
      init(value) { context = value; },
      unload() { unloaded++; },
      scopes: {
        ${(fields.provides ?? []).map((ref) => `
          "${ref}": {
            read(call) { return call.caller; },
            hang(call, release) { return release; },
          },
        `).join("")}
      },
      hooks: {
        ${hooks.map((key) => `
          "${key}": {
            check(envelope) { checks.push(envelope); },
            end({ envelope }) { ends.push(envelope); onEnd?.(envelope); },
          },
        `).join("")}
      },
    };
  `);
}

function coreEvent(event: string, data: PluginLifecycleEvent): LifecycleEnvelope {
  return { scope: "core", emitter: "core", event, data };
}

test("manifests accept lifecycle hooks and reject an unknown core hook", async () => {
  await withTempHome(async (home) => {
    await writeLifecyclePlugin(home, "observer", { hooks: lifecycleHooks });
    await writeLifecyclePlugin(home, "unknown-hook", { hooks: ["core:Unknown"] });
    const core = await startCore({ home, log() {} });
    try {
      expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["observer"]);
      expect(core.plugins[0].manifest.hooks).toEqual(lifecycleHooks);
      expect(core.rejected).toEqual([
        { name: "unknown-hook", reason: expect.stringContaining('Invalid hook key "core:Unknown"') },
      ]);
    } finally {
      await core.stop();
    }
  });
});

test("KIA delivers deep-frozen core envelopes to check and end hooks and excludes the crashed plugin", async () => {
  await withTempHome(async (home) => {
    const hooks = ["core:PluginKIA"];
    const failed = await writeLifecyclePlugin(home, "failed", { provides: ["tools@1", "agent@1"], hooks });
    const observer = await writeLifecyclePlugin(home, "observer", { hooks });
    await writeLifecyclePlugin(home, "other-tools", { provides: ["tools@1"] });

    const core = await startCore({ home, log() {} });
    try {
      expect(core.rejected).toEqual([]);
      await core.crash("failed", new Error("Provider crashed."));
      const { checks, ends }: { checks: LifecycleEnvelope[]; ends: LifecycleEnvelope[] } = await loadPlugin(observer);
      const expected = coreEvent("PluginKIA", {
        plugin: "failed", scopes: ["tools@1", "agent@1"], severity: "fatal", reason: "Provider crashed.",
      });
      expect(checks).toEqual([expected]);
      expect(ends).toEqual([expected]);
      for (const envelope of [...checks, ...ends]) {
        expect(Object.isFrozen(envelope)).toBe(true);
        expect(Object.isFrozen(envelope.data)).toBe(true);
        expect(Object.isFrozen(envelope.data.scopes)).toBe(true);
      }
      const crashed = await loadPlugin(failed);
      expect(crashed.checks).toEqual([]);
      expect(crashed.ends).toEqual([]);
      expect(core.providers("tools@1")).toEqual(["other-tools"]);
    } finally {
      await core.stop();
    }
  });
});

test("KIA severity reflects provider coverage at each crash", async () => {
  await withTempHome(async (home) => {
    const observer = await writeLifecyclePlugin(home, "observer", { hooks: ["core:PluginKIA"] });
    await writeLifecyclePlugin(home, "first-tools", { provides: ["tools@1"] });
    await writeLifecyclePlugin(home, "last-tools", { provides: ["tools@1"] });
    await writeLifecyclePlugin(home, "worker");

    const core = await startCore({ home, log() {} });
    try {
      await core.crash("first-tools", "First crash.");
      await core.crash("last-tools", "Last crash.");
      await core.crash("worker", "Worker crash.");
      expect((await loadPlugin(observer)).ends).toEqual([
        coreEvent("PluginKIA", { plugin: "first-tools", scopes: ["tools@1"], severity: "minor", reason: "First crash." }),
        coreEvent("PluginKIA", { plugin: "last-tools", scopes: ["tools@1"], severity: "fatal", reason: "Last crash." }),
        coreEvent("PluginKIA", { plugin: "worker", scopes: [], severity: "minor", reason: "Worker crash." }),
      ]);
    } finally {
      await core.stop();
    }
  });
});

test("KIA is emitted for transitive dependents that lose required scopes", async () => {
  await withTempHome(async (home) => {
    const observer = await writeLifecyclePlugin(home, "observer", { hooks: ["core:PluginKIA"] });
    await writeLifecyclePlugin(home, "agent", { provides: ["agent@1"] });
    await writeLifecyclePlugin(home, "bridge", { provides: ["bridge@1"], require: ["agent@1"] });
    await writeLifecyclePlugin(home, "leaf", { require: ["bridge@1"] });

    const core = await startCore({ home, log() {} });
    try {
      expect(core.rejected).toEqual([]);
      await core.crash("agent", "Agent crashed.");
      expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["observer"]);
      expect((await loadPlugin(observer)).ends).toEqual([
        coreEvent("PluginKIA", { plugin: "agent", scopes: ["agent@1"], severity: "fatal", reason: "Agent crashed." }),
        coreEvent("PluginKIA", {
          plugin: "bridge", scopes: ["bridge@1"], severity: "fatal",
          reason: 'Lost required scope "agent@1" after plugin "agent" crashed.',
        }),
        coreEvent("PluginKIA", {
          plugin: "leaf", scopes: [], severity: "minor",
          reason: 'Lost required scope "bridge@1" after plugin "bridge" crashed.',
        }),
      ]);
    } finally {
      await core.stop();
    }
  });
});

test("explicit MIA reports fatal and minor severity and rejects unknown plugins", async () => {
  await withTempHome(async (home) => {
    const observer = await writeLifecyclePlugin(home, "observer", { hooks: ["core:PluginMIA"] });
    await writeLifecyclePlugin(home, "agent", { provides: ["agent@1"] });
    await writeLifecyclePlugin(home, "first-tools", { provides: ["tools@1"] });
    await writeLifecyclePlugin(home, "second-tools", { provides: ["tools@1"] });

    const core = await startCore({ home, log() {} });
    try {
      await core.mia("agent", new Error("Agent unresponsive."));
      await core.mia("first-tools", "Tools unresponsive.");
      await expect(core.mia("missing", "Unknown plugin.")).rejects.toThrow('No started plugin named "missing".');
      expect((await loadPlugin(observer)).ends).toEqual([
        coreEvent("PluginMIA", { plugin: "agent", scopes: ["agent@1"], severity: "fatal", reason: "Agent unresponsive." }),
        coreEvent("PluginMIA", { plugin: "first-tools", scopes: ["tools@1"], severity: "minor", reason: "Tools unresponsive." }),
      ]);
      expect(core.providers("agent@1")).toEqual(["agent"]);
      expect(core.providers("tools@1")).toEqual(["first-tools", "second-tools"]);
    } finally {
      await core.stop();
    }
  });
});

test("a timed out scope call emits MIA for the provider", async () => {
  await withTempHome(async (home) => {
    const observer = await writeLifecyclePlugin(home, "observer", { hooks: ["core:PluginMIA"], require: ["agent@1"] });
    await writeLifecyclePlugin(home, "slow-agent", { provides: ["agent@1"] });

    const core = await startCore({ home, scopeCallTimeoutMs: 50, log() {} });
    const release = Promise.withResolvers<void>();
    try {
      const plugin = await loadPlugin(observer);
      const context: PluginContext = plugin.context;
      const received = Promise.withResolvers<LifecycleEnvelope>();
      plugin.setOnEnd(received.resolve);
      await expect(context.scopes.call("agent@1", "slow-agent", "hang", release.promise))
        .rejects.toThrow('Scope call "agent@1.hang" on provider "slow-agent" timed out after 50ms.');
      await expect(received.promise).resolves.toEqual(coreEvent("PluginMIA", {
        plugin: "slow-agent", scopes: ["agent@1"], severity: "fatal",
        reason: 'Scope call "agent@1.hang" timed out after 50ms.',
      }));
      expect(plugin.ends).toHaveLength(1);
    } finally {
      release.resolve();
      await core.stop();
    }
  });
});

test("explicit unload runs cleanup and emits minor and fatal events while survivors keep running", async () => {
  await withTempHome(async (home) => {
    const observer = await writeLifecyclePlugin(home, "observer", { hooks: ["core:PluginUnloaded"], want: ["tools@1"] });
    const first = await writeLifecyclePlugin(home, "first-tools", { provides: ["tools@1"] });
    const last = await writeLifecyclePlugin(home, "last-tools", { provides: ["tools@1"] });

    const core = await startCore({ home, log() {} });
    try {
      const plugin = await loadPlugin(observer);
      const context: PluginContext = plugin.context;
      const firstPlugin = await loadPlugin(first);
      const lastPlugin = await loadPlugin(last);
      const cleanupAtDelivery: number[] = [];
      plugin.setOnEnd((envelope: LifecycleEnvelope) => {
        cleanupAtDelivery.push(envelope.data.plugin === "first-tools" ? firstPlugin.unloaded : lastPlugin.unloaded);
      });

      await core.unload("first-tools", "Retired first provider.");
      expect(context.scopes.providers("tools@1")).toEqual(["last-tools"]);
      expect(await context.scopes.call("tools@1", "last-tools", "read")).toBe("plugin:observer");
      await core.unload("last-tools", "Retired last provider.");
      expect(context.scopes.providers("tools@1")).toEqual([]);
      expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["observer"]);
      expect(core.unloadErrors).toEqual([]);
      expect(core.crashed).toEqual([]);
      expect(cleanupAtDelivery).toEqual([1, 1]);
      expect(plugin.ends).toEqual([
        coreEvent("PluginUnloaded", {
          plugin: "first-tools", scopes: ["tools@1"], severity: "minor", reason: "Retired first provider.",
        }),
        coreEvent("PluginUnloaded", {
          plugin: "last-tools", scopes: ["tools@1"], severity: "fatal", reason: "Retired last provider.",
        }),
      ]);
    } finally {
      await core.stop();
    }
  });
});

test("stop delivers unload events to each hook plugin except for its own unload", async () => {
  await withTempHome(async (home) => {
    const hooks = ["core:PluginUnloaded"];
    const observer = await writeLifecyclePlugin(home, "observer", { hooks });
    const provider = await writeLifecyclePlugin(home, "provider", { provides: ["agent@1"], hooks });

    const core = await startCore({ home });
    try {
      const observerPlugin = await loadPlugin(observer);
      const providerPlugin = await loadPlugin(provider);
      await core.stop();
      expect(core.plugins).toEqual([]);
      expect(observerPlugin.unloaded).toBe(1);
      expect(providerPlugin.unloaded).toBe(1);
      const providerEvent = coreEvent("PluginUnloaded", {
        plugin: "provider", scopes: ["agent@1"], severity: "fatal", reason: "Core stopped.",
      });
      const observerEvent = coreEvent("PluginUnloaded", {
        plugin: "observer", scopes: [], severity: "minor", reason: "Core stopped.",
      });
      expect(observerPlugin.checks).toEqual([providerEvent]);
      expect(observerPlugin.ends).toEqual([providerEvent]);
      expect(providerPlugin.checks).toEqual([observerEvent]);
      expect(providerPlugin.ends).toEqual([observerEvent]);
    } finally {
      await core.stop();
    }
  });
});

test.each(["crash", "unload"] as const)("%s keeps its observers when stop begins during cleanup", async (action) => {
  await withTempHome(async (home) => {
    const event = action === "crash" ? "PluginKIA" : "PluginUnloaded";
    const observer = await writeLifecyclePlugin(home, "observer", { hooks: [`core:${event}`] });
    await writeLifecyclePlugin(home, "worker");
    const core = await startCore({ home, log() {} });
    try {
      expect(core.rejected).toEqual([]);
      const cleanup = core[action]("worker", "Retiring.");
      await Promise.all([cleanup, core.stop()]);
      const expected = coreEvent(event, { plugin: "worker", scopes: [], severity: "minor", reason: "Retiring." });
      const { checks, ends } = await loadPlugin(observer);
      expect(checks).toEqual([expected]);
      expect(ends).toEqual([expected]);
    } finally {
      await core.stop();
    }
  });
});
