import { expect, test } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { delimiter, join } from "node:path";
import { Writable } from "node:stream";
import { ensureHome } from "@windline/core";
import { runCli } from "../src/cli";
import { withProgress } from "../src/spinner";
import { createUi } from "../src/ui";
import type { Ui } from "../src/ui";
import { withTempHome, writePlugin } from "./plugin-fixtures";

const schema = { properties: { label: { type: "string" } } };
const schemaJson = JSON.stringify(schema, null, 2);
const usage = [
  "Usage",
  "  windline home",
  "  windline update",
  "  windline runtime [start|stop|restart]",
  "  windline service <install|uninstall|start|stop|restart>",
  "  windline service logs [--watch]",
  "  windline user create <id>",
  "  windline user list",
  "  windline user info <id>",
  "  windline user delete <id>",
  "  windline user revoke <id> <provider> [external-id]",
  "  windline permission grant <user-id> <node> [node...]",
  "  windline permission <revoke|deny|undeny> <user-id> <node> [node...]",
  "  windline permission list <user-id>",
  "  windline permission check <user-id> <node>",
  "  windline group <create|info|delete> <group-id>",
  "  windline group list",
  "  windline group <add|remove> <group-id> <user-id>",
  "  windline group <grant|revoke|deny|undeny> <group-id> <node> [node...]",
  "  windline principal attach <principal> <user-id>",
  "  windline principal <resolve|detach> <principal>",
  "  windline config path",
  "  windline config show [plugin]",
  "  windline config validate",
  "  windline config set <plugin> <key> <value>",
  "  windline config unset <plugin> <key>",
  "  windline plugin list",
  "  windline plugin install",
  "  windline plugin install --git <remote>",
  "  windline plugin install --local <dir> (--copy | --symlink)",
  "  windline plugin install <source>",
  "  windline plugin run <plugin> [args...]",
  "  windline plugin <plugin> [args...]",
  "  windline schema [plugin]",
  "  windline --help",
].join("\n");

function captureStream(isTTY: boolean) {
  let text = "";
  const stream = Object.assign(new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      text += chunk.toString();
      done();
    },
  }), { isTTY });
  return { stream, text: () => text };
}

function makeUi(styled: boolean) {
  const stdout = captureStream(styled);
  const stderr = captureStream(styled);
  return {
    ui: createUi({
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: { TERM: "xterm-256color", NO_COLOR: "" },
    }),
    stdout,
    stderr,
  };
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

async function invoke(args: string[], home: string, ui: Ui) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  }, { home, ui });
  return { code, out, err };
}

async function createRepo(root: string, name = "source"): Promise<string> {
  const repo = join(root, name);
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, "windline.json"), JSON.stringify({ name: "installed", entry: "main.ts" }));
  await writeFile(join(repo, "main.ts"), "export default { init() {} };\n");
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_PARAMETERS: undefined,
    GIT_AUTHOR_NAME: "n",
    GIT_AUTHOR_EMAIL: "n",
    GIT_COMMITTER_NAME: "n",
    GIT_COMMITTER_EMAIL: "n",
  };
  function git(...args: string[]) {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, env, stderr: "pipe" });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  git("init", "--template=");
  git("add", "--", ".");
  const tree = git("write-tree");
  git("-c", "user.name=n", "-c", "user.email=n", "update-ref", "HEAD",
    git("-c", "user.name=n", "-c", "user.email=n", "commit-tree", tree, "-m", "fixture"));
  return repo;
}

async function withFakeGit(root: string, script: string, run: () => Promise<void>) {
  const git = Bun.which("git");
  if (!git) throw new Error("Git is required for the UI tests.");
  const previous = process.env.PATH;
  const bin = join(root, "bin");
  await mkdir(bin);
  const quotedGit = "'" + git.replaceAll("'", "'\\''") + "'";
  await writeFile(join(bin, "git"), `#!/bin/sh\n${script}\nexec ${quotedGit} "$@"\n`, { mode: 0o755 });
  process.env.PATH = previous === undefined ? bin : bin + delimiter + previous;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
}

async function prepareHome(home: string) {
  await ensureHome(home);
  await writePlugin(home, "ready", { config: schema }, `
    export default {
      init() {},
      run({ args }) { return args[0] === "--help" && args[1] === "two words" ? 5 : 0; },
    };
  `);
  await writePlugin(home, "invalid", { name: "other" });
  await writeFile(join(home, "config.toml"), '[ready]\nlabel = "fixture"\n');
}

test("all commands keep today's text with an injected non-TTY UI", async () => {
  await withTempHome(async (home) => {
    await prepareHome(home);
    const repo = await createRepo(home);
    const { ui } = makeUi(false);
    expect(ui.color).toBe(false);
    expect(ui.animate).toBe(false);

    const checks: [string[], number, string[], string[]][] = [
      [["--help"], 0, [usage], []],
      [["home"], 0, [home], []],
      [["config", "path"], 0, [join(home, "config.toml")], []],
      [["config", "show"], 0, ['[ready]\nlabel = "fixture"\n'], []],
      [["config", "show", "ready"], 0, [JSON.stringify({ label: "fixture" }, null, 2)], []],
      [["config", "validate"], 0, ["ok."], []],
      [["plugin", "list"], 0, [
        '"invalid" rejected. Plugin folder "invalid", field "name". Must match the plugin folder name.',
        '"ready" ok',
      ], []],
      [["schema"], 0, [JSON.stringify({ ready: schema }, null, 2)], []],
      [["schema", "ready"], 0, [schemaJson], []],
      [["config", "set", "ready", "enabled", "true"], 0, [], []],
      [["config", "unset", "ready", "enabled"], 0, [], []],
      [["plugin", "install", repo], 0, ['Installed plugin "installed".'], []],
      [["plugin", "ready", "--help", "two words"], 5, [], [
        'Plugin "invalid" rejected. Plugin folder "invalid", field "name". Must match the plugin folder name.',
      ]],
      [["config", "show", "missing"], 1, [], ['No config table for plugin "missing".']],
      [["schema", "missing"], 1, [], ['Unknown plugin "missing".']],
      [["unknown"], 2, [], [usage]],
    ];

    await withFakeGit(home, "sleep 0.3", async () => {
      for (const [args, code, out, err] of checks) {
        const result = await invoke(args, home, ui);
        expect(result).toEqual({ code, out, err });
        expect(JSON.stringify(result)).not.toContain("\u001b");
      }
    });
  });
});

test("NO_COLOR with TTY streams selects plain output", () => {
  const stdout = captureStream(true);
  const stderr = captureStream(true);
  const ui = createUi({ stdout: stdout.stream, stderr: stderr.stream, env: { TERM: "xterm", NO_COLOR: "1" } });
  expect({ color: ui.color, animate: ui.animate, bold: ui.pc.bold("word") }).toEqual({
    color: false, animate: false, bold: "word",
  });
});

test("clears the delayed spinner when work throws immediately", async () => {
  const { ui, stderr } = makeUi(true);
  const listeners = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  await expect(withProgress(ui, "Installing", () => {
    throw new Error("work failed");
  }, 10_000)).rejects.toThrow("work failed");
  expect(stderr.text()).toBe("");
  expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(listeners);
});

test("styled plugin list, help, and errors retain their plain text", async () => {
  await withTempHome(async (home) => {
    await prepareHome(home);
    await mkdir(join(home, "plugins", "evil\u202e"));
    const plain = makeUi(false).ui;
    const styled = makeUi(true).ui;

    for (const args of [["--help"], ["plugin", "list"], ["schema", "missing"], ["unknown"]]) {
      const plainResult = await invoke(args, home, plain);
      const styledResult = await invoke(args, home, styled);
      expect(styledResult.code).toBe(plainResult.code);
      expect(styledResult.out.map(stripAnsi)).toEqual(plainResult.out);
      expect(styledResult.err.map(stripAnsi)).toEqual(plainResult.err);
      expect([...styledResult.out, ...styledResult.err].join("\n")).toContain("\u001b[");
    }

    const list = await invoke(["plugin", "list"], home, styled);
    expect(list.out.join("\n")).toContain("\u001b[32mok");
    expect(list.out.join("\n")).toContain("\u001b[31mrejected.");
    expect(list.out.join("\n")).toContain('"evil\\u{202e}"');
    const failure = await invoke(["schema", "missing"], home, styled);
    expect(failure.err[0]).toContain("\u001b[31m");
    const validation = await invoke(["config", "validate"], home, styled);
    expect(validation.out[0]).toContain("\u001b[32mok.");
  });
});

test("raw config and schema output stays byte-identical in styled mode", async () => {
  await withTempHome(async (home) => {
    await prepareHome(home);
    const plain = makeUi(false).ui;
    const styled = makeUi(true).ui;

    for (const args of [
      ["home"], ["config", "path"], ["config", "show"], ["config", "show", "ready"],
      ["schema"], ["schema", "ready"],
    ]) {
      const plainResult = await invoke(args, home, plain);
      const styledResult = await invoke(args, home, styled);
      expect(styledResult).toEqual(plainResult);
      expect(JSON.stringify(styledResult)).not.toContain("\u001b");
    }
  });
});

test("styled install updates a long safe label and prints a green success line", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    const repo = await createRepo(home, "x".repeat(170) + "\u202e");
    const { ui, stderr } = makeUi(true);
    const out: string[] = [];
    const err: string[] = [];

    await withFakeGit(home, `
      printf 'Receiving objects: 25%% (25/100), 1.00 MiB | 800 KiB/s\\r' >&2
      sleep 0.2
      printf 'Receiving objects: 50%% (50/100), 2.00 MiB | 800 KiB/s\\r' >&2
      sleep 0.4
    `, async () => {
      const code = await runCli(["plugin", "install", repo], {
        out: (line) => out.push(line), err: (line) => err.push(line),
      }, { home, ui, spinnerDelayMs: 5 });
      expect(code).toBe(0);
    });

    expect(err).toEqual([]);
    expect(out).toHaveLength(1);
    expect(stripAnsi(out[0])).toBe('Installed plugin "installed".');
    expect(out[0]).toContain("\u001b[");
    expect(stderr.text()).toMatch(/[◐◓◑◒]/u);
    expect(stripAnsi(stderr.text()).replace(/\s+/g, " "))
      .toContain("Receiving objects 50% (2 MiB at 800 KiB/s)");
    expect(stderr.text()).toContain("\\u{202e}");
    expect(stderr.text()).not.toContain("\u202e");
  });
}, 15_000);

test("styled clone errors escape Git controls after clearing the spinner", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    const repo = await createRepo(home);
    const { ui, stderr } = makeUi(true);
    const out: string[] = [];
    const err: string[] = [];

    await withFakeGit(home, `
      printf 'Receiving objects: 25%% (1/4), 1.00 MiB | 800 KiB/s\\r' >&2
      sleep 0.4
      printf 'fatal: bad \\033[2J injection\\n' >&2
      exit 1
    `, async () => {
      const code = await runCli(["plugin", "install", repo], {
        out: (line) => out.push(line), err: (line) => err.push(line),
      }, { home, ui, spinnerDelayMs: 5 });
      expect(code).toBe(1);
    });

    expect(out).toEqual([]);
    expect(stripAnsi(err[0])).toContain("fatal: bad \\u{1b}[2J injection");
    expect(stderr.text()).toMatch(/\u001b\[\?25h/u);
    expect(stderr.text()).not.toContain("\u001b[2J");
  });
}, 15_000);

test("styled stalled install reports its phase and clears the spinner", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    const repo = await createRepo(home);
    const { ui, stderr } = makeUi(true);
    const out: string[] = [];
    const err: string[] = [];

    await withFakeGit(home, `
      trap 'exit 1' TERM
      printf 'Receiving objects: 42%% (42/100), 1.20 MiB | 800 KiB/s\\r' >&2
      sleep 10
    `, async () => {
      const code = await runCli(["plugin", "install", repo], {
        out: (line) => out.push(line), err: (line) => err.push(line),
      }, { home, ui, stallMs: 450, spinnerDelayMs: 5 });
      expect(code).toBe(1);
    });

    expect(out).toEqual([]);
    expect(stripAnsi(err[0])).toContain('Clone stalled in "Receiving objects" at 42% (1.2 MiB received)');
    expect(stderr.text()).toMatch(/[◐◓◑◒]/u);
    expect(stderr.text()).toMatch(/\u001b\[[0-9;]*J/u);
    expect(await readdir(join(home, "plugins"))).toEqual([]);
  });
}, 15_000);
