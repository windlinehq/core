import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CliDocSpec, CliPrompts } from "@windline/sdk";
import { runCli } from "../src/cli";
import { PromptCancelled, type Prompts } from "../src/cli-prompts";
import { startCore } from "../src/core";
import { ensureHome } from "../src/home";
import {
  browsePluginMenu,
  createPluginCliHost,
  formatCliBadge,
  formatCliEmptyHint,
  formatCliKeyValues,
  formatCliTable,
  parsePluginHelpTopic,
  readCliStdinText,
  renderPluginHelp,
} from "../src/plugin-cli";
import { createUi } from "../src/ui";
import { withTempHome, writePlugin } from "./plugin-fixtures";

const doc: CliDocSpec = {
  title: "Windline Demo",
  command: "windline plugin demo",
  sections: [
    {
      title: "Manage",
      commands: [
        { name: "status", hint: "Show plugin status", args: "[--json]" },
        {
          name: "item",
          hint: "Manage demo items",
          actions: [
            { name: "list", hint: "List saved items", args: "[--json]" },
            { name: "delete", hint: "Remove an item", args: "<id>" },
          ],
          tip: "Try windline plugin demo item list",
        },
      ],
    },
  ],
};

function plainUi() {
  return createUi({ env: { TERM: "xterm", NO_COLOR: "1" } });
}

function makeStdin(chunks: string[], isTTY = false): AsyncIterable<Uint8Array> & { isTTY: boolean } {
  const encoder = new TextEncoder();
  return {
    isTTY,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield encoder.encode(chunk);
    },
  };
}

test("parsePluginHelpTopic handles help subcommands, -h, --help and -- separator", () => {
  expect(parsePluginHelpTopic(["--help"], doc)).toEqual([]);
  expect(parsePluginHelpTopic(["-h"], doc)).toEqual([]);
  expect(parsePluginHelpTopic(["help"], doc)).toEqual([]);
  expect(parsePluginHelpTopic(["help", "item"], doc)).toEqual(["item"]);
  expect(parsePluginHelpTopic(["help", "item", "delete"], doc)).toEqual(["item", "delete"]);
  expect(parsePluginHelpTopic(["item", "--help"], doc)).toEqual(["item"]);
  expect(parsePluginHelpTopic(["item", "delete", "-h"], doc)).toEqual(["item", "delete"]);
  expect(parsePluginHelpTopic(["item", "delete", "--", "--help"], doc)).toBeUndefined();
  expect(parsePluginHelpTopic(["status"], doc)).toBeUndefined();
});

test("renderPluginHelp matches Core's top-level, command and per-action format", () => {
  const ui = plainUi();
  const top = renderPluginHelp(ui, doc)!;
  expect(top).toBe([
    "Windline Demo  windline plugin demo <command> [options]",
    "",
    "Manage",
    "  status       Show plugin status",
    "  item         Manage demo items",
    "",
    "Run windline plugin demo for the menu or windline plugin demo <command> --help for details.",
  ].join("\n"));

  const group = renderPluginHelp(ui, doc, ["item"])!;
  expect(group).toBe([
    "windline plugin demo item  Manage demo items",
    "",
    "  windline plugin demo item list [--json]",
    "    List saved items",
    "  windline plugin demo item delete <id>",
    "    Remove an item",
    "",
    "Try windline plugin demo item list",
  ].join("\n"));

  // Per-action help uses the command header and omits the group-level tip, matching Core.
  const action = renderPluginHelp(ui, doc, ["item", "delete"])!;
  expect(action).toBe([
    "windline plugin demo item  Manage demo items",
    "",
    "  windline plugin demo item delete <id>",
    "    Remove an item",
  ].join("\n"));

  expect(renderPluginHelp(ui, doc, ["unknown"])).toBeUndefined();
});

test("browsePluginMenu supports group selection, going back, and exiting", async () => {
  const answers = ["item", "__back__", "item", "list"];
  const prompts: CliPrompts = {
    async select(_message, options) {
      const next = answers.shift()!;
      expect(options.map((option) => String(option.value))).toContain(next);
      return next as never;
    },
    async multiselect() { return []; },
    async text() { return ""; },
    async password() { return ""; },
    async confirm() { return false; },
  };
  expect(await browsePluginMenu(doc, prompts)).toEqual(["item", "list"]);

  const exitPrompts: CliPrompts = { ...prompts, async select() { return "__exit__" as never; } };
  expect(await browsePluginMenu(doc, exitPrompts)).toBeUndefined();
});

test("readCliStdinText enforces maxBytes strictly after stripping a trailing newline", async () => {
  expect(await readCliStdinText({ maxBytes: 10, stdin: makeStdin(["1234567890\n"]) })).toBe("1234567890");
  expect(await readCliStdinText({ maxBytes: 10, stdin: makeStdin(["1234567890\r\n"]) })).toBe("1234567890");
  expect(await readCliStdinText({ maxBytes: 10, stdin: makeStdin(["12345", "67890"]) })).toBe("1234567890");

  await expect(readCliStdinText({ maxBytes: 10, stdin: makeStdin(["12345678901"]) })).rejects.toThrow("maximum allowed size");
  await expect(readCliStdinText({ maxBytes: 10, stdin: makeStdin(["123456789012"]) })).rejects.toThrow("maximum allowed size");
  await expect(readCliStdinText({ maxBytes: 10, stdin: makeStdin(["1234567890123"]) })).rejects.toThrow("maximum allowed size");
  await expect(readCliStdinText({ maxBytes: 10, stdin: makeStdin(["\n"]) })).rejects.toThrow("No value received");
  await expect(readCliStdinText({ maxBytes: 10, stdin: makeStdin(["abc"], true) })).rejects.toThrow("Redirect");
  await expect(readCliStdinText({ maxBytes: 20, singleLine: true, stdin: makeStdin(["a\nb\n"]) })).rejects.toThrow("single line");
});

test("formatting and error helpers escape terminal control characters and respect NO_COLOR", () => {
  const ui = plainUi();
  expect(formatCliBadge(ui, "Error\x1b[31m", "danger")).toBe("Error\\u{1b}[31m");
  expect(formatCliKeyValues(ui, [["Status", "ready"], ["Count", "2"]])).toBe("Status  ready\nCount   2");
  expect(formatCliTable(ui, ["ID", "Name"], [["1", "alpha"], ["200", "beta"]])).toBe(
    "ID   Name\n1    alpha\n200  beta",
  );
  expect(formatCliEmptyHint(ui, "No items.", "windline plugin demo item list")).toBe(
    "No items. Try windline plugin demo item list.",
  );

  const out: string[] = [];
  const err: string[] = [];
  const host = createPluginCliHost({
    interactive: false,
    ui,
    io: { out: (line) => out.push(line), err: (line) => err.push(line) },
  });
  expect(Object.isFrozen(host)).toBe(true);
  expect(host.printError(new PromptCancelled("Cancelled."))).toBe(130);
  expect(err).toEqual(["Cancelled."]);
  err.length = 0;
  expect(host.printError(new Error("failed token-xyz"), { redact: ["token-xyz"] })).toBe(1);
  expect(err).toEqual(["failed [redacted]"]);
  err.length = 0;
  expect(host.printUsageError("Bad input.", doc, ["item"])).toBe(2);
  expect(err[0]).toBe("Bad input.");
  expect(err[1]).toContain("windline plugin demo item  Manage demo items");
});

test("Core passes a frozen PluginCliHost to plugin run and handles prompt cancellation with exit 130", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    await writePlugin(home, "demo", { shortname: "d", config: { type: "object" } }, `
      let described = false;
      export default {
        init() {},
        config: { describe() { described = true; return {}; } },
        async run({ args, cli }) {
          if (described) throw new Error("Plugin commands must not load settings previews.");
          if (!cli || !Object.isFrozen(cli)) return 99;
          if (args[0] === "cancel") {
            await cli.prompts.select("Pick one", [{ value: "a" }]);
            return 0;
          }
          if (cli.interactive && args.length === 0) {
            const picked = await cli.prompts.select("Action", [{ value: "status" }]);
            cli.io.out("picked:" + picked);
            return 0;
          }
          cli.io.out("plain:" + cli.interactive + ":" + args.join(","));
          return 0;
        },
      };
    `);

    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
    const ui = plainUi();

    expect(await runCli(["plugin", "d", "check"], io, { home, interactive: false, ui })).toBe(0);
    expect(out).toEqual(["plain:false:check"]);

    out.length = 0;
    const prompts: CliPrompts = {
      async select() { return "status" as never; },
      async multiselect() { return []; },
      async text() { return ""; },
      async password() { return ""; },
      async confirm() { return false; },
    };
    expect(await runCli(["plugin", "d"], io, { home, interactive: true, ui, pluginPrompts: prompts })).toBe(0);
    expect(out).toEqual(["picked:status"]);

    err.length = 0;
    const cancellingPrompts: CliPrompts = {
      ...prompts,
      async select() { throw new PromptCancelled("Cancelled."); },
    };
    expect(await runCli(["plugin", "d", "cancel"], io, { home, interactive: true, ui, pluginPrompts: cancellingPrompts })).toBe(130);
    expect(err).toEqual(["Cancelled."]);
  });
});

test("Core renders a read-only overview on --help or interactive bare run for plugins without a run entrypoint", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    await writePlugin(home, "config-only", {
      shortname: "cfg",
      displayName: "Config Only",
      provides: ["tools@1"],
      config: {
        type: "object",
        description: "Example config-only plugin.",
        properties: {
          timeoutMs: { type: "integer", title: "Timeout in ms" },
        },
      },
    }, `
      export default {
        init() {},
        scopes: { "tools@1": { listTools() { return []; } } },
        config: {
          describe() {
            return {
              displays: [{ title: "Connection", text: "Offline", tone: "warning" }],
              actions: [{ id: "reconnect", title: "Reconnect", description: "Reconnect to the backend" }],
            };
          },
        },
      };
    `);

    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
    const ui = plainUi();

    expect(await runCli(["plugin", "cfg", "--help"], io, { home, interactive: false, ui })).toBe(0);
    expect(out[0]).toContain("Config Only  config-only (shortname: cfg)");
    expect(out[0]).toContain("Provides: tools@1");
    expect(out[0]).toContain("Connection");
    expect(out[0]).toContain("Offline");
    expect(out[0]).toContain("timeoutMs");
    expect(out[0]).toContain("Reconnect");
    expect(out[0]).toContain("windline config show config-only");
    expect(out[0]).toContain("windline schema config-only");
    expect(existsSync(join(home, "data", "root-cli.token"))).toBe(false);

    out.length = 0;
    expect(await runCli(["plugin", "cfg"], io, { home, interactive: true, ui })).toBe(0);
    expect(out[0]).toContain("Config Only  config-only (shortname: cfg)");
    expect(existsSync(join(home, "data", "root-cli.token"))).toBe(false);

    err.length = 0;
    expect(await runCli(["plugin", "run", "config-only"], io, { home, interactive: false, ui })).toBe(1);
    expect(err[0]).toContain('Plugin "config-only" does not define a run command.');
    expect(existsSync(join(home, "data", "root-cli.token"))).toBe(false);
  });
});

test("Core sets context.cliInvocation only for CLI plugin dispatches (direct, menu-completed, overview) and omits it for programmatic starts", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    await writePlugin(home, "target", { shortname: "t" }, `
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      let seenInit;
      let hasProp = false;
      export default {
        init(ctx) {
          seenInit = ctx.cliInvocation;
          hasProp = "cliInvocation" in ctx;
          writeFileSync(join(ctx.dataDir, "init.json"), JSON.stringify({ cliInvocation: seenInit, hasProp }));
        },
        run({ context, cli }) {
          cli?.io.out(JSON.stringify({ init: seenInit, run: context.cliInvocation, hasProp }));
          return 0;
        },
      };
    `);
    await writePlugin(home, "sibling", { shortname: "s" }, `
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      export default {
        init(ctx) {
          writeFileSync(join(ctx.dataDir, "init.json"), JSON.stringify({
            cliInvocation: ctx.cliInvocation,
            hasProp: "cliInvocation" in ctx,
          }));
        },
      };
    `);

    const readMarker = async (plugin: string) =>
      JSON.parse(await readFile(join(home, "data", plugin, "init.json"), "utf8")) as {
        cliInvocation?: boolean;
        hasProp: boolean;
      };

    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
    const ui = plainUi();

    // 1. Direct plugin command
    expect(await runCli(["plugin", "t", "check"], io, { home, interactive: false, ui })).toBe(0);
    expect(JSON.parse(out.at(-1)!)).toEqual({ init: true, run: true, hasProp: true });
    expect(await readMarker("target")).toEqual({ cliInvocation: true, hasProp: true });
    expect(await readMarker("sibling")).toEqual({ cliInvocation: true, hasProp: true });

    // 2. Interactive menu-completed plugin command (empty initial args, simulating menu launch)
    out.length = 0;
    const menuAnswers = ["plugin", "run", "target"];
    const menuPrompts: Prompts = {
      async select(_message, options) {
        const next = menuAnswers.shift()!;
        expect(options.map((option) => String(option.value))).toContain(next);
        return next;
      },
      async text() { return ""; },
      async confirm() { return false; },
    };
    expect(await runCli([], io, { home, interactive: true, ui, prompts: menuPrompts })).toBe(0);
    expect(menuAnswers).toEqual([]);
    expect(JSON.parse(out.at(-1)!)).toEqual({ init: true, run: true, hasProp: true });
    expect(await readMarker("sibling")).toEqual({ cliInvocation: true, hasProp: true });

    // 3. Read-only overview for plugin without run entrypoint
    out.length = 0;
    expect(await runCli(["plugin", "s", "--help"], io, { home, interactive: false, ui })).toBe(0);
    expect(await readMarker("target")).toEqual({ cliInvocation: true, hasProp: true });
    expect(await readMarker("sibling")).toEqual({ cliInvocation: true, hasProp: true });

    // 4. Programmatic startCore leaves cliInvocation unset
    const programmatic = await startCore({ home, log() {} });
    try {
      expect(await readMarker("target")).toEqual({ hasProp: false });
      expect(await readMarker("sibling")).toEqual({ hasProp: false });
    } finally {
      await programmatic.stop();
    }

    // 5. Explicit cliInvocation: false also leaves cliInvocation unset
    const explicitFalse = await startCore({ home, log() {}, cliInvocation: false });
    try {
      expect(await readMarker("target")).toEqual({ hasProp: false });
      expect(await readMarker("sibling")).toEqual({ hasProp: false });
    } finally {
      await explicitFalse.stop();
    }
  });
});
