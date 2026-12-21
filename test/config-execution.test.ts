import { expect, test } from "bun:test";
import type { ConfigHandle } from "@windline/sdk";
import { startCore } from "../src/core";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

test("a shared worker can re-enter an earlier snapshot or the live installation independently", async () => {
  await withTempHome(async home => {
    const directory = await writePlugin(home, "worker", { config: {
      type: "object",
      properties: {
        mode: { type: "string", "x-windline": { editable: true, live: true, contextual: true } },
        label: { type: "string", "x-windline": { editable: true, live: true } },
      },
    } }, `
      export let api;
      export const observations = [];
      export default {
        init(context) {
          api = context.config;
          api.onChange(() => observations.push(api.get().mode));
        }
      };
    `);
    const core = await startCore({ home });
    try {
      const plugin = await loadPlugin(directory);
      const api: ConfigHandle = plugin.api;
      const token = core.getRootCliToken();
      const initial = await api.describe(token, "worker");
      await api.patch(token, "worker", initial.revision, { mode: "global", label: "before" });
      const live = api.capture();
      const layer = await api.createContext({ id: "worker-request" });
      await layer.patch("worker", { mode: "scoped" });
      const execute = await api.run([layer], async () => {
        const captured = api.capture();
        const current = await api.describe(token, "worker");
        expect(current.values.mode).toBe("global");
        await api.patch(token, "worker", current.revision, { mode: "updated", label: "after" });
        expect(live(() => api.get().mode)).toBe("updated");
        expect(api.get().mode).toBe("scoped");
        return captured;
      });
      await layer.patch("worker", { mode: "next" });
      expect(plugin.observations).toEqual(["global", "updated"]);
      await api.run([layer], async () => {
        const prior = await execute(async () => {
          await Promise.resolve();
          return api.get();
        });
        expect(prior).toEqual({ mode: "scoped", label: "before" });
        expect(api.get()).toEqual({ mode: "next", label: "after" });
      });
      expect(api.get()).toEqual({ mode: "updated", label: "after" });
    } finally {
      await core.stop();
    }
  });
});

test("activation validates the combined stack and rechecks persistent revisions", async () => {
  await withTempHome(async home => {
    const field = { type: "integer", "x-windline": { editable: true, live: true, contextual: true } };
    const target = await writePlugin(home, "bounds", {
      config: { type: "object", properties: { low: field, high: field } },
    }, `
      export let api;
      export default {
        init(context) { api = context.config; },
        config: { validate(values) {
          if ((values.low ?? 0) > (values.high ?? 10)) throw new Error("Conflicting bounds");
        } }
      };
    `);
    const core = await startCore({ home });
    try {
      const api: ConfigHandle = (await loadPlugin(target)).api;
      const a = await api.createContext({ id: "a", persistent: true });
      const b = await api.createContext({ id: "b" });
      const stale = (await api.getContext("a"))!;
      await a.patch("bounds", { low: 7 });
      await b.patch("bounds", { high: 5 });
      let entered = false;
      await expect(api.run([a, b], () => { entered = true; })).rejects.toThrow("Conflicting bounds");
      await expect(api.run([stale], () => { entered = true; })).rejects.toThrow(/stale/);
      await expect(stale.delete()).rejects.toThrow(/stale/);
      expect(entered).toBe(false);
      expect((await api.listContexts()).map(item => item.id)).toEqual(["a"]);
      await b.patch("bounds", { low: 4 });
      expect(await api.run([a, b], () => api.get())).toEqual({ low: 4, high: 5 });
      expect(await api.run([a], () => api.get())).toEqual({ low: 7 });
    } finally {
      await core.stop();
    }
  });
});

test("owners can discard orphaned settings after the target plugin is unloaded", async () => {
  await withTempHome(async home => {
    const owner = await writePlugin(home, "owner", {}, "export let api; export default { init(c) { api = c.config; } };");
    await writePlugin(home, "target", { config: {
      type: "object", properties: {
        mode: { type: "string", "x-windline": { editable: true, live: true, contextual: true } },
      },
    } });
    const core = await startCore({ home });
    try {
      const user = core.permissions.createUser("service");
      core.permissions.attachPrincipal("plugin:owner", user.id);
      core.permissions.grantUserPermission(user.id, "config.plugins.target.override");
      const api: ConfigHandle = (await loadPlugin(owner)).api;
      const layer = await api.createContext({ id: "project", persistent: true });
      await layer.patch("target", { mode: "custom" });
      await core.unload("target");
      await expect(api.run([layer], () => true)).rejects.toThrow(/unavailable/);
      await expect(layer.patch("target", { mode: "new" })).rejects.toThrow(/unavailable/);
      await layer.patch("target", { mode: null });
      expect((await api.getContext("project"))?.overrides).toEqual({});
      expect(await api.run([layer], () => true)).toBe(true);
    } finally {
      await core.stop();
    }
  });
});

test("plugin writes snapshot inputs, ignore context overlays and reject recursive edits", async () => {
  await withTempHome(async (home, start) => {
    const directory = await writePlugin(home, "worker", { config: {
      type: "object", properties: {
        routes: { type: "object", "x-windline": { editable: true, live: true, contextual: true } },
      },
    } }, "export let api; export default { init(c) { api = c.config; } };");
    const core = await start({ log() {} });
    const service = core.permissions.createUser("service");
    core.permissions.attachPrincipal("plugin:worker", service.id);
    core.permissions.grantUserPermission(service.id, "config.plugins.worker.write");
    core.permissions.grantUserPermission(service.id, "config.plugins.worker.override");
    const api: ConfigHandle = (await loadPlugin(directory)).api;
    let recursiveError = "";
    api.onChange(async () => {
      try { await api.set(["routes", "recursive"], true); }
      catch (error) { recursiveError = String(error); }
    });
    const layer = await api.createContext({ id: "project" });
    await layer.patch("worker", { routes: { local: true } });
    await api.run([layer], async () => {
      const path = ["routes", "dm"];
      const value = { session: "first" };
      const pending = api.set(path, value);
      path[1] = "changed";
      value.session = "second";
      expect(await pending).toBe(true);
      expect(api.getPath(["routes"])).toEqual({ local: true });
    });
    expect(recursiveError).toContain("config transaction");
    expect(api.getPath(["routes"])).toEqual({ dm: { session: "first" } });
  });
});
