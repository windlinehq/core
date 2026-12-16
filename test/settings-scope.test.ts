import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startCore } from "@windline/core";
import { SETTINGS_EDITABLE_FIELDS, SETTINGS_EVENT_SCHEMAS } from "@windline/sdk";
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
