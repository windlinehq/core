import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startCore } from "@windline/core";
import { SETTINGS_EDITABLE_FIELDS, SETTINGS_EVENT_SCHEMAS, settingsPermissions } from "@windline/sdk";
import type { PluginContext, SettingsResult } from "@windline/sdk";
import { withTempHome, writePlugin } from "./plugin-fixtures";

const eventKey = "settings@1:Changed";
const eventHooks = [eventKey];

function providerSource() {
  return `
    export let emit;
    export default {
      scopes: { "settings@1": {
        open(call, input) { return { caller: call.caller, delegation: input.delegation }; }
      } },
      eventSchemas: ${JSON.stringify(SETTINGS_EVENT_SCHEMAS)},
      editableFields: ${JSON.stringify(SETTINGS_EDITABLE_FIELDS)},
      init(context) { emit = context.emit; },
    };
  `;
}

test("settings@1 discovery, named calls, delegation transport, and Changed events use the SDK contract", async () => {
  await withTempHome(async (home) => {
    const primary = await writePlugin(home, "settings-a", { provides: ["settings@1"] }, providerSource());
    const secondary = await writePlugin(home, "settings-b", { provides: ["settings@1"] }, providerSource());
    const consumer = await writePlugin(home, "settings-client", { want: ["settings@1"] }, `
      export let providers;
      export let opened;
      export default {
        async init(context) {
          providers = context.scopes.providers("settings@1");
          opened = await context.scopes.call("settings@1", "settings-b", "open", { delegation: "signed-proof" });
        },
      };
    `);
    const observer = await writePlugin(home, "settings-observer", { hooks: eventHooks }, `
      export const received = [];
      export default {
        hooks: { "${eventKey}": { pre(envelope) { received.push(envelope.data); } } },
        init() {},
      };
    `);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    expect(core.providers("settings@1")).toEqual(["settings-a", "settings-b"]);
    expect(core.consumers("settings@1")).toEqual(["settings-client"]);

    const client = await import(pathToFileURL(join(consumer, "main.ts")).href);
    expect(client.providers).toEqual(["settings-a", "settings-b"]);
    expect(client.opened).toEqual({ caller: "plugin:settings-client", delegation: "signed-proof" });

    const primaryModule = await import(pathToFileURL(join(primary, "main.ts")).href);
    const secondaryModule = await import(pathToFileURL(join(secondary, "main.ts")).href);
    const hookModule = await import(pathToFileURL(join(observer, "main.ts")).href);
    const emitted = await secondaryModule.emit("settings@1", "Changed", {});
    expect(emitted).toMatchObject({ cancelled: false, result: undefined, errors: [] });
    expect(hookModule.received).toEqual([{}]);

    const rejected = await secondaryModule.emit("settings@1", "Changed", { privateValue: "hidden" });
    expect(rejected.cancelled).toBe(true);
    expect(hookModule.received).toEqual([{}]);
    expect(typeof primaryModule.emit).toBe("function");
    await core.stop();
  });
});

test("SDK settings providers keep edits isolated across named providers through Core", async () => {
  await withTempHome(async (home) => {
    const sdkUrl = pathToFileURL(join(import.meta.dir, "../packages/sdk/dist/index.js")).href;
    const providerSource = (title: string) => `
      import { createSettingsProvider, SETTINGS_EDITABLE_FIELDS, SETTINGS_EVENT_SCHEMAS } from ${JSON.stringify(sdkUrl)};
      const methodNames = ["open", "refresh", "change", "save", "discard", "action", "close"];
      let settings;
      let model = ${JSON.stringify(`${title} default`)};
      const scope = new Proxy(Object.create(null), {
        ownKeys: () => methodNames,
        getOwnPropertyDescriptor(_target, property) {
          if (!methodNames.includes(property)) return undefined;
          return { configurable: true, enumerable: true, value: (...args) => settings.scope[property](...args) };
        },
      });
      export default {
        scopes: { "settings@1": scope },
        editableFields: { ...SETTINGS_EDITABLE_FIELDS },
        eventSchemas: { ...SETTINGS_EVENT_SCHEMAS },
        init(context) {
          settings = createSettingsProvider(context, {
            title: ${JSON.stringify(title)},
            items: () => [{ kind: "input", id: "model", label: "Model", type: "text", mode: "configured", value: model }],
            commit(patch) { model = patch.model === undefined ? ${JSON.stringify(`${title} default`)} : patch.model; },
          });
        },
        unload() { settings?.dispose(); },
      };
    `;
    await writePlugin(home, "settings-a", { provides: ["settings@1"] }, providerSource("Settings A"));
    await writePlugin(home, "settings-b", { provides: ["settings@1"] }, providerSource("Settings B"));
    const consumer = await writePlugin(home, "settings-client", { want: ["settings@1"] }, `
      export let context;
      export default { init(value) { context = value; } };
    `);

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      expect(core.providers("settings@1")).toEqual(["settings-a", "settings-b"]);
      core.permissions.grantUserPermission("root", settingsPermissions.read("settings-a"));
      core.permissions.grantUserPermission("root", settingsPermissions.write("settings-a"));
      core.permissions.grantUserPermission("root", settingsPermissions.read("settings-b"));
      core.permissions.grantUserPermission("root", settingsPermissions.write("settings-b"));
      const token = core.getRootCliToken();
      const proofFor = (plugin: string, permissions: string[]) => core.tokens.signDelegation({
        token,
        plugin,
        permissions,
      }).delegation;
      const client = await import(pathToFileURL(join(consumer, "main.ts")).href) as { context: PluginContext };
      const accessA = { delegation: proofFor("settings-a", [settingsPermissions.read("settings-a"), settingsPermissions.write("settings-a")]) };
      const accessB = { delegation: proofFor("settings-b", [settingsPermissions.read("settings-b"), settingsPermissions.write("settings-b")]) };

      const openedA = await client.context.scopes.call("settings@1", "settings-a", "open", accessA) as SettingsResult;
      const openedB = await client.context.scopes.call("settings@1", "settings-b", "open", accessB) as SettingsResult;
      expect(openedA.ok && openedB.ok).toBe(true);
      if (!openedA.ok || !openedB.ok) return;
      expect(openedA.snapshot.items[0]).toMatchObject({ label: "Model", value: "Settings A default" });
      expect(openedB.snapshot.items[0]).toMatchObject({ label: "Model", value: "Settings B default" });

      const staged = await client.context.scopes.call("settings@1", "settings-a", "change", {
        ...accessA,
        sessionId: openedA.snapshot.sessionId,
        revision: openedA.snapshot.revision,
        inputId: "model",
        mode: "configured",
        op: "set",
        value: "Settings A custom",
      }) as SettingsResult;
      expect(staged.ok).toBe(true);
      if (!staged.ok) return;
      const saved = await client.context.scopes.call("settings@1", "settings-a", "save", {
        ...accessA,
        sessionId: staged.snapshot.sessionId,
        revision: staged.snapshot.revision,
      }) as SettingsResult;
      expect(saved.ok).toBe(true);
      if (!saved.ok) return;
      const refreshedB = await client.context.scopes.call("settings@1", "settings-b", "refresh", {
        ...accessB,
        sessionId: openedB.snapshot.sessionId,
      }) as SettingsResult;
      expect(refreshedB.ok).toBe(true);
      if (refreshedB.ok) expect(refreshedB.snapshot.items[0]).toMatchObject({ value: "Settings B default" });
    } finally {
      await core.stop();
    }
  });
});
