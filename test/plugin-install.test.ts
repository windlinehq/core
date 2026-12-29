import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ensureHome, startCore } from "@windline/core";
import { writeFakeGit } from "./git-fixtures";
import { runCli } from "../src/cli";
import * as homeDirs from "../src/home";
import * as runtime from "../src/runtime";
import { parsePluginSource } from "../src/plugin-install";
import { setPluginDisabled } from "../src/plugin-state";
import { withTempHome, writePlugin } from "./plugin-fixtures";

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, stderr: "pipe", stdout: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_PARAMETERS: undefined },
  });
  if (!result.success) throw new Error(result.stderr.toString());
}

async function withInstallHome(run: (home: string, repo: string) => Promise<void>) {
  await withTempHome(async (root) => {
    const home = join(root, "home");
    await ensureHome(home);
    const repo = await writePlugin(root, "source repository", { name: "installed" }, `
      import { writeFile } from "node:fs/promises";
      await writeFile(new URL("./imported", import.meta.url), "");
      export default { init() {} };
    `);
    await run(home, repo);
  });
}

function commitFixture(repo: string) {
  git(repo, "init", "--template=");
  git(repo, "add", "--", ".");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture", "-c", "commit.gpgsign=false",
    "commit", "-m", "Add plugin fixture");
}

async function cli(home: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (line) => out.push(line), err: (line) => err.push(line) }, { home });
  return { code, out, err };
}

function installFromBin(home: string, source: string, env: NodeJS.ProcessEnv) {
  return Bun.spawnSync([
    process.execPath, join(import.meta.dir, "..", "bin", "windline.ts"), "plugin", "install", source,
  ], { env: { ...process.env, WINDLINE_HOME: home, ...env }, stderr: "pipe", stdout: "pipe" });
}

test.each(["absolute path", "file URL"])("installs a plugin from a local %s", async (form) => {
  await withInstallHome(async (home, repo) => {
    commitFixture(repo);
    const source = form === "file URL" ? pathToFileURL(repo).href : repo;
    expect(await cli(home, "plugin", "install", source)).toEqual({
      code: 0, out: ['Installed plugin "installed".'], err: [],
    });
    const plugins = join(home, "plugins");
    const installed = join(plugins, "installed");
    const dataDir = join(home, "data", "installed");
    expect(await readdir(plugins)).toEqual(["installed"]);
    expect((await lstat(join(installed, ".git"))).isDirectory()).toBe(true);
    expect((await lstat(dataDir)).isDirectory()).toBe(true);
    expect(await cli(home, "plugin", "list")).toEqual({ code: 0, out: ['"installed" ok'], err: [] });
    expect(await Bun.file(join(installed, "imported")).exists()).toBe(false);

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      expect(core.plugins.map(({ manifest, dataDir }) => [manifest.name, dataDir])).toEqual([["installed", dataDir]]);
      expect(await Bun.file(join(installed, "imported")).exists()).toBe(true);
    } finally {
      await core.stop();
    }
  });
});

test("loads a newly installed plugin in a running runtime", async () => {
  await withInstallHome(async (home, repo) => {
    commitFixture(repo);
    const action = spyOn(runtime, "requestPluginAction").mockResolvedValue(true);
    try {
      expect(await cli(home, "plugin", "install", repo)).toEqual({
        code: 0, out: ['Installed and loaded plugin "installed".'], err: [],
      });
      expect(action).toHaveBeenCalledWith(home, "load", "installed");
    } finally {
      action.mockRestore();
    }
  });
});

test("a provider conflict points to enable because reload would keep the plugin disabled", async () => {
  await withInstallHome(async (home, repo) => {
    commitFixture(repo);
    const action = spyOn(runtime, "requestPluginAction").mockImplementation(async () => {
      await setPluginDisabled(home, "installed", true);
      throw new Error("Scope allows one provider.");
    });
    try {
      const result = await cli(home, "plugin", "install", repo);
      expect(result.code).toBe(1);
      expect(result.err[0]).toContain("windline plugin enable installed");
      expect(result.err[0]).not.toContain("plugin reload");
    } finally {
      action.mockRestore();
    }
  });
});

test("reports an installed plugin when runtime activation fails and gives recovery commands", async () => {
  await withInstallHome(async (home, repo) => {
    await writeFile(join(repo, "windline.json"), JSON.stringify({ name: "odd plugin", entry: "main.ts" }));
    commitFixture(repo);
    const action = spyOn(runtime, "requestPluginAction").mockRejectedValue(new Error("Plugin init failed."));
    try {
      const result = await cli(home, "plugin", "install", repo);
      expect(result.code).toBe(1);
      expect(result.out).toEqual(['Installed plugin "odd plugin".']);
      expect(result.err[0]).toContain('Plugin "odd plugin" was installed, but runtime activation failed: Plugin init failed.');
      expect(result.err[0]).toContain('"windline plugin reload \'odd plugin\'"');
      expect(result.err[0]).toContain('"windline runtime restart"');
      expect(await readdir(join(home, "plugins"))).toEqual(["odd plugin"]);
      expect(action).toHaveBeenCalledWith(home, "load", "odd plugin");
    } finally {
      action.mockRestore();
    }
  });
});

test.each([
  "https://github.com/owner/repo",
  "https://github.com/owner/repo.git",
  "git@github.com:owner/repo.git",
])("accepts %s", (source) => {
  expect(parsePluginSource(source)).toBe(source);
});

test("clones without templates or inherited Git configuration", async () => {
  await withInstallHome(async (home, repo) => {
    commitFixture(repo);
    const template = join(repo, "template");
    await mkdir(join(template, "hooks"), { recursive: true });
    const hook = join(template, "hooks", "post-checkout");
    await writeFile(hook, "#!/bin/sh\ntouch hook-ran\n", { mode: 0o755 });
    const manifest = join(repo, "windline.json");
    const result = installFromBin(home, repo, {
      GIT_ALLOW_PROTOCOL: "file:ext",
      GIT_CONFIG_GLOBAL: manifest,
      GIT_CONFIG_NOSYSTEM: "0",
      GIT_CONFIG_SYSTEM: manifest,
      GIT_CONFIG_COUNT: "invalid",
      GIT_CONFIG_PARAMETERS: "invalid",
      GIT_TEMPLATE_DIR: template,
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe('Installed plugin "installed".');
    const installed = join(home, "plugins", "installed");
    expect(await Bun.file(join(installed, "hook-ran")).exists()).toBe(false);
    expect(await Bun.file(join(installed, ".git", "hooks", "post-checkout")).exists()).toBe(false);
  });
});

test("overrides inherited Git and SSH prompts during clone", async () => {
  await withInstallHome(async (home, repo) => {
    const bin = join(home, "core");
    await writeFakeGit(bin, `
      const env = process.env;
      report([env.GIT_TERMINAL_PROMPT, env.GIT_ASKPASS, env.SSH_ASKPASS, env.SSH_ASKPASS_REQUIRE,
        env.GIT_SSH_COMMAND, ""].join("|"));
      process.exit(1);
    `);
    const result = installFromBin(home, repo, {
      PATH: bin,
      GIT_TERMINAL_PROMPT: "1",
      GIT_ASKPASS: "prompt",
      SSH_ASKPASS: "prompt",
      SSH_ASKPASS_REQUIRE: "force",
      GIT_SSH_COMMAND: "ssh -o BatchMode=no",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString().trim()).toBe("Cannot clone plugin source. 0|false|false|never|ssh -o BatchMode=yes|");
  });
});

test("narrows Git's inherited protocol list", async () => {
  await withInstallHome(async (home, repo) => {
    const bin = join(home, "core");
    await writeFakeGit(bin, `
      report(process.env.GIT_ALLOW_PROTOCOL);
      process.exit(1);
    `);
    const result = installFromBin(home, repo, { PATH: bin, GIT_ALLOW_PROTOCOL: "file:https:ext:http" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString().trim()).toBe("Cannot clone plugin source. file:https");
    expect(await readdir(join(home, "plugins"))).toEqual([]);
  });
});

test.each(["directory", "empty directory", "file", "dangling symlink"])("leaves an existing plugin %s alone", async (kind) => {
  await withInstallHome(async (home, repo) => {
    const plugins = join(home, "plugins");
    const destination = join(plugins, "installed");
    if (kind === "directory") await writePlugin(home, "installed", {}, "// Existing plugin");
    if (kind === "empty directory") await mkdir(destination);
    if (kind === "file") await writeFile(destination, "existing file");
    if (kind === "dangling symlink") await symlink("missing", destination);
    commitFixture(repo);

    expect(await cli(home, "plugin", "install", repo)).toEqual({
      code: 1, out: [], err: ['Plugin path for "installed" already exists.'],
    });
    expect(await readdir(plugins)).toEqual(["installed"]);
    expect(await readdir(join(home, "data"))).toEqual([]);
    if (kind === "directory") expect(await readFile(join(destination, "main.ts"), "utf8")).toBe("// Existing plugin");
    if (kind === "empty directory") expect(await readdir(destination)).toEqual([]);
    if (kind === "file") expect(await readFile(destination, "utf8")).toBe("existing file");
    if (kind === "dangling symlink") expect(await readlink(destination)).toBe("missing");
  });
});

test("keeps competing files added before plugin publication", async () => {
  await withInstallHome(async (home, repo) => {
    commitFixture(repo);
    const plugins = join(home, "plugins");
    const marker = join(plugins, "installed", "marker");
    const rename = fs.rename;
    const publish = spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
      // A competing creator must not be able to claim the path and then lose it.
      if (process.platform === "win32") await mkdir(to);
      else await expect(mkdir(to)).rejects.toMatchObject({ code: "EEXIST" });
      await writeFile(marker, "keep");
      await rename(from, to);
    });
    try {
      expect(await cli(home, "plugin", "install", repo)).toEqual({
        code: 1, out: [], err: ['Plugin path for "installed" already exists.'],
      });
      expect(publish).toHaveBeenCalledTimes(1);
      expect(await readFile(marker, "utf8")).toBe("keep");
      expect(await readdir(plugins)).toEqual(["installed"]);
      expect(await readdir(join(home, "data"))).toEqual([]);
    } finally {
      publish.mockRestore();
    }
  });
});

test("publishes one checkout when two installs use the same manifest name", async () => {
  await withInstallHome(async (home, repo) => {
    commitFixture(repo);
    const results = await Promise.all([cli(home, "plugin", "install", repo), cli(home, "plugin", "install", repo)]);
    expect(results.map(({ code }) => code).sort()).toEqual([0, 1]);
    expect(results.flatMap(({ err }) => err)).toEqual(['Plugin path for "installed" already exists.']);
    expect(await readdir(join(home, "plugins"))).toEqual(["installed"]);
    expect(await readdir(join(home, "data"))).toEqual(["installed"]);
  });
});

test.each([
  ["missing manifest", undefined, "Manifest file is missing."],
  ["invalid manifest", '{"name":"installed","entry":"missing.ts"}', "Entry file is missing."],
  ["invalid plugin name", '{"name":"../outside","entry":"main.ts"}', "Invalid plugin name"],
  ["reserved staging name", '{"name":".install-hidden","entry":"main.ts"}', "starts with the reserved prefix"],
])("removes staging after a failure caused by the %s", async (_kind, contents, reason) => {
  await withInstallHome(async (home, repo) => {
    const manifest = join(repo, "windline.json");
    if (contents === undefined) await rm(manifest);
    else await writeFile(manifest, contents);
    commitFixture(repo);

    const result = await cli(home, "plugin", "install", repo);
    expect(result.code).toBe(1);
    expect(result.out).toEqual([]);
    expect(result.err[0]).toContain(reason);
    expect(await readdir(join(home, "plugins"))).toEqual([]);
    expect(await readdir(join(home, "data"))).toEqual([]);
  });
});

test("reports clone failure and removes staging", async () => {
  await withInstallHome(async (home, repo) => {
    const result = await cli(home, "plugin", "install", repo);
    expect(result.code).toBe(1);
    expect(result.err[0]).toContain("Cannot clone plugin source.");
    expect(await readdir(join(home, "plugins"))).toEqual([]);
  });
});

test("removes staging when Git is missing from PATH", async () => {
  await withInstallHome(async (home, repo) => {
    const result = installFromBin(home, repo, { PATH: join(home, "core") });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Cannot clone plugin source.");
    expect(await readdir(join(home, "plugins"))).toEqual([]);
  });
});

test.each(["rename", "data directory creation"] as const)("cleans up after %s fails", async (operation) => {
  await withInstallHome(async (home, repo) => {
    commitFixture(repo);
    const failure = operation === "rename" ? spyOn(fs, "rename") : spyOn(homeDirs, "ensurePluginDataDir");
    failure.mockRejectedValueOnce(new Error("Filesystem error."));
    try {
      const result = await cli(home, "plugin", "install", repo);
      expect(failure).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        code: 1, out: [], err: [operation === "rename" ? "Filesystem error." :
          "Cannot create the plugin data directory. Filesystem error."],
      });
    } finally {
      failure.mockRestore();
    }
    expect(await readdir(join(home, "plugins"))).toEqual([]);
    expect(await readdir(join(home, "data"))).toEqual([]);
  });
});

test("escapes controls in Git diagnostics", async () => {
  await withInstallHome(async (home, repo) => {
    const bin = join(home, "core");
    await writeFakeGit(bin, `
      report("first\\x1b[0m\\nsecond\\n");
      process.exit(1);
    `);
    const result = installFromBin(home, repo, { PATH: bin });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toBe("Cannot clone plugin source. first\\u{1b}[0m\\u{a}second\n");
    expect(await readdir(join(home, "plugins"))).toEqual([]);
  });
});

test("escapes controls in installed plugin names", async () => {
  await withInstallHome(async (home, repo) => {
    const name = "installed\u009b\u202e";
    const quoted = '"installed\\u{9b}\\u{202e}"';
    await writeFile(join(repo, "windline.json"), JSON.stringify({ name, entry: "main.ts" }));
    commitFixture(repo);
    expect(await cli(home, "plugin", "install", repo)).toEqual({
      code: 0, out: [`Installed plugin ${quoted}.`], err: [],
    });
    expect(await cli(home, "plugin", "list")).toEqual({ code: 0, out: [`${quoted} ok`], err: [] });
  });
});

test("keeps plugin data inside the home", async () => {
  await withInstallHome(async (home, repo) => {
    const data = join(home, "data");
    await rm(data, { recursive: true });
    const outside = join(repo, "outside");
    await mkdir(outside);
    await symlink(outside, data, "dir");
    commitFixture(repo);

    const result = await cli(home, "plugin", "install", repo);
    expect(result.code).toBe(1);
    expect(result.err).toEqual([`Expected ${JSON.stringify(data)} to be a directory.`]);
    expect(await readdir(join(home, "plugins"))).toEqual([]);
    expect(await readdir(outside)).toEqual([]);
  });
});

test("rejects unsupported sources", () => {
  for (const source of [
    "some-plugin", "@scope/name", "npm:example", "windline-foo", "./repo",
    "https://127.0.0.1/owner/repo", "https://github.com@127.0.0.1/owner/repo",
    "https://@github.com/owner/repo", "https://github.com/owner/../repo", "https://github.com/owner/repo?ref=main",
    "https://github.com/owner/%72epo", "https://g\u0456thub.com/owner/repo", "https://github.com/owner/repo\n",
    "http://github.com/owner/repo", "git://github.com/owner/repo", "ssh://127.0.0.1/owner/repo", "ext::source",
    "git@github.com:owner/repo", "127.0.0.1:owner/repo.git", "--upload-pack=example", "-example",
    "file://%", "file://127.0.0.1/repo", "file:///%00repo", "file:///repo%0a", "file:///repo\t",
  ]) {
    expect(() => parsePluginSource(source)).toThrow("Plugins install from GitHub URLs and are not on npm.");
  }
});

test("requires an existing home for plugin install", async () => {
  await withTempHome(async (root) => {
    const missing = join(root, "missing");
    const result = await cli(missing, "plugin", "install", join(root, "source"));
    expect(result.code).toBe(1);
    expect(result.err[0]).toContain("Windline home does not exist");
    const invalid = await cli(missing, "plugin", "install", "npm:example");
    expect(invalid.err[0]).toContain("Plugins install from GitHub URLs and are not on npm.");
    expect(await readdir(root)).toEqual([]);
  });
});

test("skips staging folders in plugin list and at core startup", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    await writePlugin(home, ".install-abandoned");
    await writePlugin(home, ".example");

    expect(await cli(home, "plugin", "list")).toEqual({ code: 0, out: ['".example" ok'], err: [] });
    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual([".example"]);
    } finally {
      await core.stop();
    }
  });
});

test("installer help and invalid choices work without a home or terminal", async () => {
  await withTempHome(async (root) => {
    const home = join(root, "missing");
    const help = await cli(home, "plugin", "install", "--help");
    expect(help.code).toBe(0);
    expect(help.out[0]).toContain("--local <dir> (--copy | --symlink)");
    for (const args of [
      [], ["--git"], ["--local", "."], ["--copy"], ["--symlink", "--copy", "."],
      ["--local", ".", "--git", "git@host:path"], ["--git", "git@host:path", "--copy"],
      ["--local", "  ", "--symlink"], ["--unknown"], ["first", "second"],
    ]) {
      const result = await cli(home, "plugin", "install", ...args);
      expect(result.code).toBe(2);
      expect(result.err.at(-1)).toBe(help.out[0]);
    }
    expect(await readdir(root)).toEqual([]);
  });
});

test("explicit Git sources accept other hosts and reject helpers, credentials and malformed paths", () => {
  for (const url of ["https://git.example.org/team/plugins/example.git", "git@code.local:repo",
    "ssh://git@code.local:2222/team/repo.git"]) {
    expect(parsePluginSource(url, true)).toBe(url);
  }
  for (const url of ["ext::command", "--upload-pack=command", "http://host/repo", "git://host/repo",
    "https://user:password@host/repo", "ssh://git:password@host/path", "https://host/../repo",
    "https://host/repo?token=secret", "git@host:repo\n"]) {
    expect(() => parsePluginSource(url, true)).toThrow();
  }
});

test("a development dependency on Core does not require a link during production install", async () => {
  await withInstallHome(async (home, repo) => {
    await writeFile(join(repo, "package.json"), JSON.stringify({
      name: "fixture",
      devDependencies: { "@windline/core": "link:../core" },
    }));
    const links = spyOn(fs, "symlink").mockRejectedValue(new Error("Cannot create links"));
    try {
      const result = await cli(home, "plugin", "install", "--local", repo, "--copy");
      expect(result).toEqual({ code: 0, out: ['Installed plugin "installed".'], err: [] });
      expect(links).not.toHaveBeenCalled();
    } finally {
      links.mockRestore();
    }
    expect(await readdir(join(home, "plugins"))).toEqual(["installed"]);
  });
});

test("copy preserves legacy SDK links, excludes local dependencies and skips lifecycle scripts", async () => {
  await withInstallHome(async (home, repo) => {
    await fs.appendFile(join(repo, "main.ts"), `
      import { scopes } from "@windline/sdk";
      if (!scopes.length) throw new Error("Missing SDK scopes");
    `);
    await mkdir(join(repo, ".git"));
    await mkdir(join(repo, "nested", "node_modules"), { recursive: true });
    await writeFile(join(repo, "nested", "node_modules", "stale"), "");
    await writeFile(join(repo, "nested", ".git"), "gitdir: /elsewhere");
    await writeFile(join(repo, "package.json"), JSON.stringify({
      name: "fixture",
      dependencies: { "@windline/sdk": "link:../core/packages/sdk" },
      devDependencies: { "@windline/core": "link:../core" },
      scripts: { postinstall: "touch script-ran" },
    }));
    const result = await cli("unused", "plugin", "install", "--home", home, "--local", repo, "--copy");
    expect(result).toEqual({ code: 0, out: ['Installed plugin "installed".'], err: [] });
    const dest = join(home, "plugins", "installed");
    expect((await lstat(dest)).isDirectory()).toBe(true);
    expect(await readdir(join(dest, "nested"))).toEqual([]);
    for (const name of [".git", "script-ran", "imported"]) expect(await readdir(dest)).not.toContain(name);
    expect(await fs.realpath(join(dest, "node_modules", "@windline", "sdk")))
      .toBe(await fs.realpath(join(import.meta.dir, "..", "packages", "sdk")));
    // Import the SDK from the final plugin path after staging has been removed.
    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      expect(core.plugins.map(plugin => plugin.manifest.name)).toEqual(["installed"]);
    } finally {
      await core.stop();
    }
    await writeFile(join(repo, "main.ts"), "// changed after install");
    expect(await readFile(join(dest, "main.ts"), "utf8")).toContain("export default");
    expect(await readdir(repo)).not.toContain("node_modules");
    expect(await cli(home, "plugin", "install", "--symlink", repo)).toMatchObject({ code: 1 });
    expect((await lstat(dest)).isDirectory()).toBe(true);
  });
});

test("symlink uses live code, resolves commands and schemas and keeps plugin data in the home", async () => {
  await withInstallHome(async (home, repo) => {
    await writeFile(join(repo, "package.json"), "invalid, never installed");
    await writeFile(join(repo, "windline.json"), JSON.stringify({
      name: "installed", shortname: "shortcut", entry: "main.ts", config: { type: "object" },
    }));
    expect((await cli(home, "plugin", "install", "--local", repo, "--symlink")).code).toBe(0);
    const dest = join(home, "plugins", "installed");
    expect((await lstat(dest)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(dest)).toBe(await fs.realpath(repo));
    expect(await readdir(repo)).not.toContain("imported");
    expect((await cli(home, "plugin", "list")).out).toEqual(['"installed" ok']);
    expect((await cli(home, "schema", "installed")).code).toBe(0);
    expect((await cli(home, "config", "validate")).code).toBe(0);
    await writeFile(join(repo, "main.ts"), `
      import { writeFile } from "node:fs/promises";
      export default {
        async init(ctx) { await writeFile(ctx.dataDir + "/marker", "ok"); },
        run() { return 7; }
      };`);
    expect((await cli(home, "plugin", "shortcut")).code).toBe(7);
    expect(await readFile(join(home, "data", "installed", "marker"), "utf8")).toBe("ok");
    expect(await readdir(repo)).not.toContain("marker");
    await rm(repo, { recursive: true });
    expect((await cli(home, "plugin", "list")).out).toEqual([]);
  });
});

test.each(["--copy", "--symlink"])("%s rejects entries outside their folder and folders inside data", async flag => {
  await withInstallHome(async (home, repo) => {
    await rm(join(repo, "main.ts"));
    const outside = join(home, "outside.ts");
    await writeFile(outside, "");
    await symlink(outside, join(repo, "main.ts"));
    expect((await cli(home, "plugin", "install", flag, repo)).err[0]).toContain("stay inside");
    const data = join(home, "data", "installed");
    await mkdir(data);
    expect((await cli(home, "plugin", "install", flag, data)).err[0]).toContain("outside Windline data");
    expect(await readdir(join(home, "plugins"))).toEqual([]);
  });
});

test.each(["--git", "--copy"])("%s rolls back failed dependency installs", async flag => {
  await withInstallHome(async (home, repo) => {
    await writeFile(join(repo, "package.json"), JSON.stringify({
      name: "fixture", dependencies: { missing: "link:./absent" },
    }));
    if (flag === "--git") commitFixture(repo);
    const result = await cli(home, "plugin", "install", flag, repo);
    expect(result.code).toBe(1);
    expect(result.err[0]).toContain("Cannot install plugin dependencies");
    expect(await readdir(join(home, "plugins"))).toEqual([]);
    expect(await readdir(join(home, "data"))).toEqual([]);
    expect(await readdir(repo)).not.toContain("node_modules");
  });
});

test("failed symlink publication removes only the link", async () => {
  await withInstallHome(async (home, repo) => {
    const failure = spyOn(homeDirs, "ensurePluginDataDir").mockRejectedValueOnce(new Error("read only"));
    try {
      const result = await cli(home, "plugin", "install", "--symlink", repo);
      expect(result.err[0]).toContain("read only");
      expect(await readdir(join(home, "plugins"))).toEqual([]);
      expect(await readdir(repo)).toContain("main.ts");
    } finally {
      failure.mockRestore();
    }
  });
});
