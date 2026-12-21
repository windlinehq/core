import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { withFakeGit } from "./git-fixtures";
import { join } from "node:path";
import { ensureHome } from "@windline/core";
import { runCli } from "../src/cli";
import { CloneStalledError, runClone } from "../src/git-clone";
import type { GitProgressPhase } from "../src/git-progress";
import { installPlugin } from "../src/plugin-install";
import { withTempHome, writePlugin } from "./plugin-fixtures";

const stallMs = 700;
const stalledMessage = 'Clone stalled in "Receiving objects" at 42% (1.2 MiB received): no progress for 0.7s. ' +
  "Check the network connection and the plugin source, then try again.";
const childScript = `
  const child = Bun.spawn([bun, "-e", "await Bun.sleep(10000)"], { stderr: "inherit" });
  writeFileSync(marker("child.pid"), String(child.pid));
`;
const stalledGit = `
  ${childScript}
  report("remote: Counting objects: 100% (100/100), done.\\n");
  report("Receiving objects: 20% (20/100), 600 KiB | 800 KiB/s\\r");
  for (let rate = 100; rate < 200; rate++) {
    report("Receiving objects: 42% (42/100), 1.20 MiB | " + rate + " KiB/s\\r");
    report("Receiving objects: " + rate % 100 + "%\\r");
    await Bun.sleep(100);
  }
  process.exit(1);
`;

async function expectChildExited(bin: string) {
  const pid = Number(await readFile(join(bin, "child.pid"), "utf8"));
  expect(pid).toBeGreaterThan(0);
  let exited = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      process.kill(pid, 0);
      await Bun.sleep(25);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      exited = true;
      break;
    }
  }
  expect(exited).toBe(true);
}

async function createSource(root: string) {
  const repo = await writePlugin(join(root, "fixtures"), "source", { name: "installed" });
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_PARAMETERS: undefined,
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture",
  };
  function git(...args: string[]) {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, env, stderr: "pipe" });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  git("init", "--template=");
  git("add", "--", ".");
  const tree = git("write-tree");
  git("update-ref", "HEAD", git("commit-tree", tree, "-m", "Add plugin fixture"));
  return repo;
}

test("stalls on rate updates alone and removes the clone and staging checkout", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    await withFakeGit(home, stalledGit, async (bin) => {
      const rates = new Set<number>();
      const error = await installPlugin(home, join(home, "source"), {
        stallMs,
        onProgress(event) {
          if (event.done === 42 && event.bytesPerSecond !== undefined) rates.add(event.bytesPerSecond);
        },
      }).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(CloneStalledError);
      expect(error).toMatchObject({
        phase: "Receiving objects", percent: 42, bytes: Math.round(1.20 * 1024 ** 2), stallMs,
        message: stalledMessage,
      });
      expect(rates.size).toBeGreaterThan(1);
      await expectChildExited(bin);
      expect(await readdir(join(home, "plugins"))).toEqual([]);
    });
  });
}, 15_000);

test("reports a stalled install through the CLI", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    await withFakeGit(home, stalledGit, async (bin) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(["plugin", "install", join(home, "source")], {
        out: (line) => out.push(line), err: (line) => err.push(line),
      }, { home, stallMs });
      expect({ code, out, err }).toEqual({ code: 1, out: [], err: [stalledMessage] });
      await expectChildExited(bin);
      expect(await readdir(join(home, "plugins"))).toEqual([]);
    });
  });
}, 15_000);

test("stalls in Connecting before Git prints progress", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    await withFakeGit(home, 'process.on("SIGTERM", () => {}); await Bun.sleep(10000);', async () => {
      const error = await installPlugin(home, join(home, "source"), { stallMs }).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(CloneStalledError);
      expect(error).toMatchObject({ phase: "Connecting", percent: undefined, bytes: undefined, stallMs });
      expect((error as Error).message).toContain('Clone stalled in "Connecting": no progress for 0.7s.');
      expect(await readdir(join(home, "plugins"))).toEqual([]);
    });
  });
}, 15_000);

test("lets a clone run past three stall windows while bytes or counts increase", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    const repo = await createSource(home);
    const window = 800;
    await withFakeGit(home, `
      for (let step = 1; step <= 10; step++) {
        await Bun.sleep(260);
        const count = step <= 5 ? 1 : step;
        report("Receiving objects: " + count + "% (" + count + "/100), " + Math.min(step, 5) + " KiB | 200 KiB/s\\r");
      }
    `, async () => {
      const started = performance.now();
      expect(await installPlugin(home, repo, { stallMs: window })).toBe("installed");
      expect(performance.now() - started).toBeGreaterThan(3 * window);
      expect(await readdir(join(home, "plugins"))).toEqual(["installed"]);
    });
  });
}, 15_000);

test("reports phases in order for a local Git clone", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    const repo = await createSource(home);
    const phases = new Set<GitProgressPhase>();
    await withFakeGit(home, 'process.env.GIT_PROGRESS_DELAY = "0";', async () => {
      expect(await installPlugin(home, repo, {
        onProgress: ({ phase }) => phases.add(phase),
      })).toBe("installed");
    });
    expect([...phases].slice(0, 4)).toEqual([
      "Enumerating objects", "Counting objects", "Compressing objects", "Receiving objects",
    ]);
  });
});

test("aborts a running clone before removing its staging directory", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    await withFakeGit(home, stalledGit, async (bin) => {
      const controller = new AbortController();
      const reason = new Error("Install canceled.");
      const error = await installPlugin(home, join(home, "source"), {
        signal: controller.signal,
        onProgress: () => controller.abort(reason),
      }).catch((failure: unknown) => failure);
      expect(error).toBe(reason);
      await expectChildExited(bin);
      expect(await readdir(join(home, "plugins"))).toEqual([]);
    });
  });
}, 15_000);

test("does not start Git when the signal was already aborted", async () => {
  await withTempHome(async (home) => {
    const controller = new AbortController();
    const reason = new Error("Install canceled.");
    controller.abort(reason);
    await withFakeGit(home, `writeFileSync(marker("started"), "");`, async (bin) => {
      const error = await runClone("source", "staging", { signal: controller.signal })
        .catch((failure: unknown) => failure);
      expect(error).toBe(reason);
      expect(await readdir(bin)).not.toContain("started");
    });
  });
});

test("cleans up a child that keeps stderr open after Git exits", async () => {
  await withTempHome(async (home) => {
    await withFakeGit(home, `${childScript} child.unref(); process.exit(0);`, async (bin) => {
      await runClone("source", "staging", { stallMs: 1_000 });
      await expectChildExited(bin);
    });
  });
}, 15_000);

test("treats a lower counter as a restarted progress phase", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    const repo = await createSource(home);
    await withFakeGit(home, `
      report("Receiving objects: 80% (80/100), 10 KiB | 100 KiB/s\\r");
      await Bun.sleep(1500);
      report("Receiving objects: 1% (1/100), 1 KiB | 100 KiB/s\\r");
      await Bun.sleep(1200);
    `, async () => {
      expect(await installPlugin(home, repo, { stallMs: 2_000 })).toBe("installed");
    });
  });
}, 15_000);
