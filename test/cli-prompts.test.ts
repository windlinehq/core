import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../src/cli";
import { completeCommand, PromptCancelled, type Prompts } from "../src/cli-prompts";
import { ensureHome } from "../src/home";
import { createUi } from "../src/ui";
import { withTempHome, writePlugin } from "./plugin-fixtures";

async function invoke(home: string, args: string[], answers: (string | boolean | null)[] = [], interactive = true) {
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  const selections: string[][] = [];
  const pending = [...answers];
  function next(message: string) {
    questions.push(message);
    const value = pending.shift();
    if (value === null) throw new PromptCancelled("Cancelled.");
    if (value === undefined) throw new Error(`Unexpected prompt: ${message}`);
    return value;
  }
  const prompts: Prompts = {
    async select(message, options) {
      const values = options.map(option => option.value);
      selections.push(values);
      const answer = String(next(message));
      expect(values).toContain(answer);
      return answer;
    },
    async text(message, _placeholder, validate) {
      const answer = String(next(message));
      expect(validate?.(answer)).toBeUndefined();
      return answer;
    },
    async confirm(message) {
      return next(message) === true;
    },
  };
  const code = await runCli(args, {
    out: line => out.push(line), err: line => err.push(line),
  }, { home, interactive, prompts, ui: createUi({ env: { TERM: "xterm", NO_COLOR: "1" } }) });
  expect(pending).toHaveLength(0);
  return { code, out, err, questions, selections };
}

test("help works at every level without a home and invalid actions show nearby commands", async () => {
  await withTempHome(async root => {
    const home = join(root, "missing");
    const top = await invoke(home, ["-h"]);
    expect(top.out[0]).toContain("Plugins & configuration");
    expect(top.out[0]).toContain("windline <command> --help");
    const plugins = await invoke(home, ["plugin", "--help"]);
    expect(plugins.out[0]).toContain("windline plugin <name-or-shortname> setup");
    const group = await invoke(home, ["user", "--help"]);
    expect(group.out[0]).toContain("windline user create <id>");
    expect(group.out[0]).not.toContain("windline runtime");
    expect((await invoke(home, ["help", "user"], [], false)).out).toEqual(group.out);
    const action = await invoke(home, ["user", "revoke", "-h"]);
    expect(action.out[0]).toContain("windline user revoke <id> <provider> [external-id]");
    expect(action.out[0]).not.toContain("user list");
    const bad = await invoke(home, ["user", "typo\x1b"]);
    expect(bad.code).toBe(2);
    expect(bad.err[0]).not.toContain("\x1b");
    expect(bad.err[1]).toBe(group.out[0]);
    expect(existsSync(home)).toBe(false);
  });
});

test("browse, back, exit and cancel leave a fresh home untouched", async () => {
  await withTempHome(async home => {
    expect((await invoke(home, [], ["user", "back", "home"])).out).toEqual([home]);
    expect((await invoke(home, ["config"], ["back", "exit"])).code).toBe(0);
    expect((await invoke(home, ["user"], ["back", "update", false])).code).toBe(0);
    expect((await invoke(home, ["user", "info"], [null])).code).toBe(130);
    expect((await invoke(home, ["user", "create"], [null])).code).toBe(130);
    expect((await invoke(home, ["group", "info"])).err[0]).toContain("windline group create");
    expect(existsSync(join(home, "data"))).toBe(false);
    expect(await completeCommand(["runtime"], home)).toEqual(["runtime"]);
  });
});

test("partial admin commands offer existing IDs and retain supplied arguments", async () => {
  await withTempHome(async home => {
    expect((await invoke(home, [], ["user", "create", "alice"])).code).toBe(0);
    expect((await invoke(home, ["group"], ["create", "team"])).code).toBe(0);
    const add = await invoke(home, ["group", "add", "team"], ["alice"]);
    expect(add.questions).toEqual(["User"]);
    expect(add.out[0]).toContain('Added user "alice"');
    const grant = await invoke(home, ["permission", "grant"], ["alice", "files.* agent.read"]);
    expect(grant.selections).toEqual([["alice"]]);
    expect(grant.out[0]).toContain("files.*, agent.read");
    const check = await invoke(home, ["permission", "check", "alice"], ["files.read"]);
    expect(check.out).toEqual(["allowed"]);
    const remove = await invoke(home, ["group", "remove"], ["team", "alice"]);
    expect(remove.selections).toEqual([["team"], ["alice"]]);
    expect((await invoke(home, ["user", "delete"], ["alice", false])).out).toEqual([]);
    expect((await invoke(home, ["user", "list"])).out).toContain("alice");
    expect((await invoke(home, ["user", "delete"], ["alice", true])).out).toEqual(['Deleted user "alice".']);
  });
});

test("prompted edits pick TOML keys and never echo the new value", async () => {
  await withTempHome(async home => {
    const path = join(home, "config.toml");
    const set = await invoke(home, ["config", "set", "demo", "key"], ['"two words"']);
    expect(set.out).toEqual(["Saved demo.key."]);
    expect(await readFile(path, "utf8")).toBe('[demo]\nkey = "two words"\n');
    const unset = await invoke(home, ["config", "unset"], ["demo", "key", true]);
    expect(unset.selections).toEqual([["demo"], ["key"]]);
    expect(await readFile(path, "utf8")).toBe("[demo]\n");
    await writeFile(path, "[demo]\r\nenabled = false");
    expect((await invoke(home, ["config"], ["show"])).out).toEqual(["[demo]\r\nenabled = false"]);
  });
});

test("plugin selection skips rejected manifests and passes through plugin help flags", async () => {
  await withTempHome(async home => {
    await ensureHome(home);
    await writePlugin(home, "broken", { name: "mismatch" });
    await writePlugin(home, "ready", { shortname: "r" }, `
      export default { init() {}, run({ args }) {
        if (args.join(" ") === "setup --help") return 8;
        return args[0] === "--help" ? 7 : 5;
      } };
    `);
    const run = await invoke(home, ["plugin", "run"], ["ready"]);
    expect(run.selections).toEqual([["ready"]]);
    expect(run.code).toBe(5);
    expect((await invoke(home, ["plugin", "r", "setup", "--help"])).code).toBe(8);
    for (const args of [["plugin", "r", "--help"], ["plugin", "run", "ready", "--help"]]) {
      expect((await invoke(home, args)).code).toBe(7);
    }
  });
});

test("plugin menu offers hotplug actions and selects an installed canonical name", async () => {
  await withTempHome(async home => {
    await ensureHome(home);
    await writePlugin(home, "ready", { shortname: "r" });
    const result = await invoke(home, [], ["plugin", "disable", "ready"]);
    expect(result.code).toBe(0);
    expect(result.questions).toEqual(["Windline", "windline plugin", "Plugin"]);
    expect(result.selections).toEqual([
      ["plugin", "config", "schema", "runtime", "service", "update", "home", "user", "group", "permission", "principal", "exit"],
      ["list", "install", "run", "enable", "disable", "reload", "back"],
      ["ready"],
    ]);
    expect(result.out[0]).toContain('Plugin "ready" disabled.');
  });
});

test("complete commands and redirected calls never prompt", async () => {
  await withTempHome(async home => {
    for (const args of [[], ["service"], ["permission", "grant"], ["config", "set", "demo", "key"]]) {
      const result = await invoke(home, args, [], false);
      expect(result.code).toBe(2);
      expect(result.questions).toEqual([]);
    }
    const result = await invoke(home, ["config", "set", "demo", "enabled", "true"]);
    expect(result.code).toBe(0);
    expect(result.questions).toEqual([]);
    expect(result.out).toEqual([]);
  });
});

test("interactive config edits accept map IDs, literal fallbacks and array positions", async () => {
  await withTempHome(async home => {
    const path = join(home, "config.toml");
    const prefix = "guilds.1492224698254360616.channels";
    const channel = prefix + ".1557762158287134921";
    const set = (key: string, value: string) => invoke(home, ["config", "set", "discord"], ["", key, value]);
    await writeFile(path, '[discord]\nallowFrom = ["*"]\n');
    expect((await set(prefix + ".*.requireMention", "true")).code).toBe(0);
    expect((await set(channel + ".requireMention", "false")).code).toBe(0);
    expect((await set(channel + ".systemPrompt", '"A private instruction"')).out.join(" ")).not.toContain("private");
    expect((await set("allowFrom[1]", '"new"')).code).toBe(0);
    expect((await invoke(home, ["config", "unset", "discord"], ["", "allowFrom.0", true])).code).toBe(0);
    expect(Bun.TOML.parse(await readFile(path, "utf8"))).toEqual({
      discord: {
        allowFrom: ["new"],
        guilds: { "1492224698254360616": { channels: {
          "*": { requireMention: true },
          "1557762158287134921": { requireMention: false, systemPrompt: "A private instruction" },
        } } },
      },
    });
  });
});
