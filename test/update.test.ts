import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { writeFakeGit } from "./git-fixtures";
import { runCli } from "../src/cli";
import { withTempHome, writePlugin } from "./plugin-fixtures";

function git(dir: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (!result.success) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

async function update(home: string) {
  const out: string[] = [];
  const code = await runCli(["update"], { out: line => out.push(line), err: line => out.push(line) }, { home });
  return { code, output: Bun.stripANSI(out.join("\n")).replace(/ +/g, " ") };
}

test("update fast-forwards Core and visible plugins, keeps stashes and continues after divergence", async () => {
  await withTempHome(async (home) => {
    const upstream = join(home, "upstream");
    mkdirSync(upstream);
    git(upstream, "init", "-b", "main", "--template=");
    writeFileSync(join(upstream, "windline.json"), "{}");
    git(upstream, "add", ".");
    git(upstream, "commit", "-m", "initial");
    function checkout(name: string) {
      const dir = join(home, name);
      git(home, "clone", "--template=", "--", upstream, dir);
      return dir;
    }
    const core = checkout("core");
    const diverged = checkout("plugins/blocked");
    const plugin = checkout("plugins/healthy");
    const local = checkout("plugins/local");
    const noUpstream = checkout("plugins/no-upstream");
    const staging = checkout("plugins/.install-abc");
    git(local, "remote", "remove", "origin");
    git(noUpstream, "switch", "-c", "work");
    await writePlugin(home, "copy");
    const draft = join(core, "draft.txt");
    writeFileSync(draft, "untracked draft");
    writeFileSync(join(core, "windline.json"), "staged");
    git(core, "add", "windline.json");
    writeFileSync(join(diverged, "windline.json"), "local commit");
    git(diverged, "commit", "-am", "diverge");
    const previous = git(diverged, "rev-parse", "HEAD");
    writeFileSync(join(diverged, "windline.json"), "local edit");
    writeFileSync(join(upstream, "windline.json"), "upstream");
    git(upstream, "commit", "-am", "advance");
    const head = git(upstream, "rev-parse", "HEAD");

    const { code, output } = await update(home);
    expect(code).toBe(1);
    expect(output).toContain("blocked • Failed • Cannot fast-forward (1 ahead, 1 behind)");
    expect(output).toContain("healthy • Finished");
    expect(output).toContain("copy • Skipped • No Git checkout");
    expect(output).toContain("local • Skipped • No Git remote");
    expect(output).toContain("no-upstream • Skipped • The current branch has no upstream");
    expect(output).not.toContain(".install-");
    expect(git(core, "rev-parse", "HEAD")).toBe(head);
    expect(git(plugin, "rev-parse", "HEAD")).toBe(head);
    expect(git(diverged, "rev-parse", "HEAD")).toBe(previous);
    expect(git(staging, "rev-parse", "HEAD")).not.toBe(head);
    expect(existsSync(draft)).toBe(false);
    for (const dir of [core, diverged]) {
      const stash = git(dir, "rev-parse", "refs/stash");
      expect(output).toContain(`Stashed in ${dir}: stash@{0} (${stash})`);
    }
    expect(git(core, "show", "stash^3:draft.txt")).toBe("untracked draft");
    expect(git(core, "show", "stash^2:windline.json")).toBe("staged");
    expect(git(diverged, "show", "stash:windline.json")).toBe("local edit");
    git(diverged, "remote", "remove", "origin");
    const again = await update(home);
    expect(again.code).toBe(0);
    expect(again.output).toContain("core • Finished • Already up to date");
  });
}, process.platform === "win32" ? 60_000 : 15_000);

test("update does not pull a parent repository, follow directory links or touch non-plugin folders", async () => {
  await withTempHome(async (home) => {
    git(home, "init", "--template=");
    mkdirSync(join(home, "core"));
    await writePlugin(home, "local");
    const other = join(home, "plugins", "other");
    mkdirSync(other);
    git(other, "init", "--template=");
    if (process.platform !== "win32") symlinkSync(join(home, "plugins", "local"), join(home, "plugins", "linked"));
    const { code, output } = await update(home);
    expect(code).toBe(1);
    expect(output).toContain("core • Failed");
    expect(output).toContain("local • Skipped • No Git checkout");
    expect(output).not.toContain("other");
    expect(output).not.toContain("linked");
    expect(readFileSync(join(home, "plugins", "local", "windline.json"), "utf8")).toContain("local");
  });
});

test("interactive update shows concurrent progress and cancels active pulls", async () => {
  await withTempHome(async home => {
    const upstream = join(home, "upstream");
    mkdirSync(upstream);
    git(upstream, "init", "-b", "main", "--template=");
    writeFileSync(join(upstream, "windline.json"), "{}");
    git(upstream, "add", ".");
    git(upstream, "commit", "-m", "initial");
    for (const name of ["core", "plugins/other"]) git(home, "clone", "--template=", upstream, name);
    const bin = join(home, "bin");
    mkdirSync(bin);
    await writeFakeGit(bin, `
      if (process.argv.includes("pull")) {
        report("Receiving objects: 42% (42/100)\\r");
        await Bun.sleep(30000);
      }
    `);

    const env = {
      ...process.env, WINDLINE_HOME: home, TERM: "xterm-256color", NO_COLOR: "",
      PATH: bin + delimiter + process.env.PATH,
    };
    // Exercise only the fixture repositories, even when running tests from an installed CLI.
    const cli = pathToFileURL(join(import.meta.dir, "../src/cli.ts")).href;
    const entry = `import { runCli } from ${JSON.stringify(cli)};`;
    if (process.platform === "win32") {
      // Bun's Unix PTY and kill(SIGINT) aren't available here. Deliver the
      // interrupt inside the CLI process once both pull processes show progress.
      const ui = pathToFileURL(join(import.meta.dir, "../src/ui.ts")).href;
      const result = Bun.spawnSync([process.execPath, "-e", `
        ${entry}
        import { createUi } from ${JSON.stringify(ui)};
        const ui = createUi();
        ui.animate = true;
        ui.stderr = { write(frame) {
          const text = Bun.stripANSI(frame);
          if (/core .*Pulling .*Receiving objects 42%/.test(text) &&
              /other .*Pulling .*Receiving objects 42%/.test(text)) process.emit("SIGINT");
        }};
        process.exitCode = await runCli(["update"], { out: console.log, err: console.error }, { ui });
      `], { env, timeout: 10000 });
      expect(result.exitCode, result.stderr.toString()).toBe(130);
      expect(result.stdout.toString()).toMatch(/core .*Cancelled/);
      expect(result.stdout.toString()).toMatch(/other .*Cancelled/);
      return;
    }

    let screen = "";
    const script = `${entry}
      process.exitCode = await runCli(["update"], { out: console.log, err: console.error });`;
    const child = Bun.spawn([process.execPath, "-e", script], {
      env,
      terminal: {
        cols: 100, rows: 24,
        data(_terminal, data) { screen += Buffer.from(data).toString(); },
      },
    });
    try {
      const deadline = Date.now() + 4_000;
      const bothPulling = () => ["core", "other"].every(name =>
        new RegExp(name + " .*Pulling .*Receiving objects 42%").test(Bun.stripANSI(screen)));
      while (!bothPulling() && Date.now() < deadline) await Bun.sleep(25);
      expect(bothPulling()).toBe(true);
      child.kill("SIGINT");
      expect(await child.exited).toBe(130);
      expect(Bun.stripANSI(screen)).toMatch(/core .*Cancelled/);
      expect(Bun.stripANSI(screen)).toMatch(/other .*Cancelled/);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGINT");
      await child.exited;
      child.terminal?.close();
    }
  });
}, 15_000);

test("update refreshes the invoking CLI once, including when another home supplies the plugins", async () => {
  await withTempHome(async home => {
    const origin = join(home, "origin");
    const core = join(home, "core");
    const other = join(home, "other home");
    for (const dir of [join(origin, "bin"), join(home, "plugins"), join(other, "plugins"), join(other, "core")]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(home, "config.toml"), "");
    cpSync(join(import.meta.dir, "../src"), join(origin, "src"), { recursive: true });
    writeFileSync(join(origin, ".gitignore"), "dist/\nnode_modules/\n");
    writeFileSync(join(origin, "package.json"), JSON.stringify({
      name: "@windline/core", scripts: { "build:sdk": "bun build-sdk.ts" },
    }));
    writeFileSync(join(origin, "build-sdk.ts"), `
      if (process.env.FAIL_BUILD) process.exit(1);
      await Bun.write("dist/sdk", "ready");
    `);
    const entry = join(origin, "bin/windline.ts");
    writeFileSync(entry, `
      import { updateRepositories } from "../src/update";
      if (process.argv[2] === "--help") {
        console.log("old CLI");
      } else {
        const pc = new Proxy({}, { get: () => text => text });
        process.exitCode = await updateRepositories(process.env.WINDLINE_HOME, { pc }, console.log);
      }
    `);
    git(origin, "init", "-b", "main", "--template=");
    git(origin, "add", ".");
    git(origin, "commit", "-m", "old CLI");
    git(home, "clone", "--template=", origin, core);
    writeFileSync(entry, readFileSync(entry, "utf8").replace('console.log("old CLI");',
      'console.log("new CLI", await Bun.file(new URL("../dist/sdk", import.meta.url)).text());'));
    git(origin, "commit", "-am", "new CLI");
    function invoke(selected: string, arg: string, fail = false) {
      return Bun.spawnSync([process.execPath, join(core, "bin/windline.ts"), arg], {
        cwd: home, env: { ...process.env, WINDLINE_HOME: selected, FAIL_BUILD: fail ? "1" : undefined },
      });
    }
    expect(invoke(other, "--help").stdout.toString()).toContain("old CLI");
    const failed = invoke(other, "update", true);
    expect(failed.exitCode).toBe(1);
    expect(failed.stdout.toString()).toContain("Building the SDK failed");
    expect(git(core, "rev-parse", "HEAD")).toBe(git(origin, "rev-parse", "HEAD"));
    const retried = invoke(other, "update");
    expect(retried.exitCode, retried.stdout.toString()).toBe(0);
    expect(retried.stdout.toString()).toContain("CLI refreshed");
    expect(invoke(other, "--help").stdout.toString()).toContain("new CLI ready");
    const same = invoke(home, "update");
    expect(same.exitCode, same.stdout.toString()).toBe(0);
    expect(same.stdout.toString().trim().split("\n")).toHaveLength(1);
    expect(git(core, "status", "--porcelain")).toBe("");
  });
}, 15_000);
