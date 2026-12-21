import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { configPermissions, type ConfigHandle } from "@windline/sdk";
import { startCore } from "../src/core";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

const schema = {
  type: "object",
  properties: {
    live: { type: "string", "x-windline": { editable: true, live: true } },
    restart: { type: "string", "x-windline": { editable: true } },
    limit: { type: "integer", "x-windline": { editable: true, live: true } },
    items: { type: "array", items: { type: "string" }, "x-windline": { editable: true, live: true } },
    guilds: {
      type: "object",
      additionalProperties: {
        type: "object",
        properties: {
          channels: {
            type: "object",
            additionalProperties: {
              type: "object",
              properties: { mode: { type: "string" } },
              required: ["mode"],
              additionalProperties: false,
            },
          },
        },
        required: ["channels"],
        additionalProperties: false,
      },
      "x-windline": { editable: true, live: true },
    },
    locked: { type: "string" },
    apiKey: { type: "string", "x-windline": { editable: true } },
  },
  additionalProperties: false,
};

const initialConfig = `[demo]
live = "before"
restart = "initial"
limit = 2
items = ["a", "b"]
guilds = { "123" = { channels = {} }, "456" = { channels = {} } }
locked = "protected"
apiKey = "private"
`;

const pluginSource = `
  export let config;
  export const changes = [];
  export default {
    init(context) {
      config = context.config;
      config.onChange((next, previous) => changes.push({ next, previous }));
    },
    config: { validate(values) {
      if (values.limit > 10) throw new Error("Limit exceeds the supported range.");
    } }
  };
`;

function grantOwnConfigWrite(core: Awaited<ReturnType<typeof startCore>>): string {
  const service = core.permissions.createUser("demo-service");
  core.permissions.attachPrincipal("plugin:demo", service.id);
  core.permissions.grantUserPermission(service.id, configPermissions.write("demo"));
  return service.id;
}

test("installation paths serialize edits, preserve string IDs, and persist live and restart values", async () => {
  await withTempHome(async home => {
    await writePlugin(home, "demo", { config: schema }, pluginSource);
    const path = join(home, "config.toml");
    await writeFile(path, initialConfig);
    const core = await startCore({ home });
    let restarted: Awaited<ReturnType<typeof startCore>> | undefined;
    try {
      expect(core.rejected).toEqual([]);
      grantOwnConfigWrite(core);
      const plugin = await loadPlugin(join(home, "plugins", "demo"));
      const api: ConfigHandle = plugin.config;

      const firstChannel = ["guilds", "123", "channels", "456"] as const;
      const [first, second] = await Promise.all([
        api.set(firstChannel, { mode: "first" }, { ifAbsent: true }),
        api.set(firstChannel, { mode: "second" }, { ifAbsent: true }),
      ]);
      expect([first, second]).toEqual([true, false]);
      expect(api.getPath(firstChannel)).toEqual({ mode: "first" });
      expect(plugin.changes).toHaveLength(1);
      const otherChannel = ["guilds", "456", "channels", "123"] as const;
      expect(await api.set(otherChannel, { mode: "other guild" }, { ifAbsent: true })).toBe(true);
      expect(api.getPath(otherChannel)).toEqual({ mode: "other guild" });

      expect(await api.set(["items", 2], "c")).toBe(true);
      expect(api.getPath(["items"])).toEqual(["a", "b", "c"]);
      expect(await api.unset(["items", 1])).toBe(true);
      expect(api.getPath(["items"])).toEqual(["a", "c"]);
      expect(await api.set(["live"], "before")).toBe(false);

      const changesBeforeRestartWrite = plugin.changes.length;
      expect(await api.set(["restart"], "saved for restart")).toBe(true);
      expect(api.getPath(["restart"])).toBe("initial");
      expect(api.get().restart).toBe("initial");
      expect(await readFile(path, "utf8")).toContain('restart = "saved for restart"');
      expect(plugin.changes).toHaveLength(changesBeforeRestartWrite);

      const beforeExternalEdit = await readFile(path, "utf8");
      await writeFile(path, beforeExternalEdit
        .replace('live = "before"', 'live = "external edit"')
        .replace("limit = 2", "limit = 3"));
      expect(await api.set(["live"], "after external edit")).toBe(true);
      expect(api.getPath(["limit"])).toBe(3);
      expect(api.getPath(["restart"])).toBe("initial");
      expect(api.getPath(["live"])).toBe("after external edit");
      expect(api.get().live).toBe("after external edit");
      expect(api.get().restart).toBe("initial");
      expect(await readFile(path, "utf8")).toContain('restart = "saved for restart"');

      await core.stop();
      restarted = await startCore({ home });
      const afterRestart: ConfigHandle = (await loadPlugin(join(home, "plugins", "demo"))).config;
      expect(afterRestart.getPath(["live"])).toBe("after external edit");
      expect(afterRestart.getPath(["restart"])).toBe("saved for restart");
      expect(afterRestart.getPath(["limit"])).toBe(3);
    } finally {
      await restarted?.stop();
      await core.stop();
    }
  });
});

test("installation writes require the attached plugin principal's current write grant", async () => {
  await withTempHome(async home => {
    await writePlugin(home, "demo", { config: schema }, pluginSource);
    const core = await startCore({ home });
    try {
      const api: ConfigHandle = (await loadPlugin(join(home, "plugins", "demo"))).config;
      await expect(api.set(["live"], "denied")).rejects.toThrow(/denied|permission|grant/i);

      const service = core.permissions.createUser("demo-service");
      core.permissions.attachPrincipal("plugin:demo", service.id);
      await expect(api.set(["live"], "still denied")).rejects.toThrow(/denied|permission|grant/i);

      const grant = configPermissions.write("demo");
      core.permissions.grantUserPermission(service.id, grant);
      expect(await api.set(["live"], "allowed")).toBe(true);
      core.permissions.revokeUserPermission(service.id, grant);
      await expect(api.set(["live"], "revoked")).rejects.toThrow(/denied|permission|grant/i);
      expect(api.getPath(["live"])).toBe("allowed");
    } finally {
      await core.stop();
    }
  });
});

test("installation paths reject protected fields, invalid values, and missing unsets atomically", async () => {
  await withTempHome(async home => {
    await writePlugin(home, "demo", { config: schema }, pluginSource);
    await writeFile(join(home, "config.toml"), initialConfig);
    const core = await startCore({ home });
    try {
      grantOwnConfigWrite(core);
      const plugin = await loadPlugin(join(home, "plugins", "demo"));
      const api: ConfigHandle = plugin.config;
      const before = await readFile(join(home, "config.toml"), "utf8");

      await expect(api.set(["locked"], "changed")).rejects.toThrow();
      await expect(api.set(["apiKey"], "changed")).rejects.toThrow();
      await expect(api.set(["limit"], "not an integer")).rejects.toThrow();
      await expect(api.set(["limit"], 11)).rejects.toThrow("Limit exceeds the supported range.");
      await expect(api.unset(["missing"])).rejects.toThrow();
      expect(api.getPath(["locked"])).toBe("protected");
      expect(api.getPath(["apiKey"])).toBe("private");
      expect(api.getPath(["limit"])).toBe(2);
      expect(await readFile(join(home, "config.toml"), "utf8")).toBe(before);
    } finally {
      await core.stop();
    }
  });
});
