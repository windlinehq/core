import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { errorMessage } from "./errors";
import { formatGitProgress } from "./git-progress";
import { gitCommand, gitEnvironment, runTransfer } from "./git-transfer";
import { listPluginFolders } from "./manifest";
import type { Ui } from "./ui";
import { updateView, type UpdateRow } from "./update-view";

async function git(dir: string, ...args: string[]) {
  const child = Bun.spawn(gitCommand("-C", dir, ...args), {
    env: gitEnvironment(), stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(stderr.trim() || `git ${args[0]} failed.`);
  return stdout.replace(/\r?\n$/, "");
}

// Git, Bun and the Windows shell may use different names for one checkout.
function sameDirectory(a: string, b: string) {
  if (a === b) return true;
  const left = statSync(a, { bigint: true, throwIfNoEntry: false });
  const right = statSync(b, { bigint: true, throwIfNoEntry: false });
  return !!left && !!right && left.ino !== 0n && left.dev === right.dev && left.ino === right.ino;
}

async function prepare(row: UpdateRow, core: boolean) {
  const { dir } = row;
  // Never let Git walk up into a repository containing the Windline home.
  const entry = lstatSync(dir, { throwIfNoEntry: false });
  const metadata = entry?.isDirectory() && lstatSync(join(dir, ".git"), { throwIfNoEntry: false });
  if (!metadata || (!metadata.isDirectory() && !metadata.isFile())) {
    if (core) throw new Error("Core must be installed as a Git checkout");
    row.state = "Skipped";
    row.detail = "No Git checkout";
    return;
  }
  const root = await git(dir, "rev-parse", "--show-toplevel");
  if (!sameDirectory(realpathSync(root), realpathSync(dir))) {
    throw new Error("Unexpected Git checkout root");
  }
  return realpathSync(resolve(dir, await git(dir, "rev-parse", "--git-common-dir")));
}

async function skipReason(dir: string) {
  if (!(await git(dir, "remote"))) return "No Git remote";
  const head = await git(dir, "rev-parse", "--abbrev-ref", "HEAD");
  if (head === "HEAD") throw new Error("HEAD is detached");
  if (!(await git(dir, "for-each-ref", "--format=%(upstream)", `refs/heads/${head}`))) {
    return "The current branch has no upstream";
  }
  const operations = ["MERGE_HEAD", "rebase-apply", "rebase-merge", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer", "BISECT_START"];
  const paths = await git(dir, "rev-parse", ...operations.flatMap(name => ["--git-path", name]));
  if (paths.split(/\r?\n/).some(path => existsSync(resolve(dir, path)))) {
    throw new Error("Another Git operation is in progress");
  }
}

async function stashChanges(row: UpdateRow, signal: AbortSignal) {
  const { dir } = row;
  const dirty = () => git(dir, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none");
  if (!(await dirty())) return;
  signal.throwIfAborted();
  const message = `windline-update ${new Date().toISOString()} ${randomUUID()}`;
  try {
    await git(dir, "-c", "user.name=Windline", "-c", "user.email=windline@localhost",
      "stash", "push", "--include-untracked", "--message", message);
  } finally {
    // A stash may have been saved even if Git failed to clean the worktree.
    const list = await git(dir, "stash", "list", "--format=%H%x09%gd%x09%gs");
    const entry = list.split("\n").find(line => line.endsWith(`: ${message}`));
    const [hash, selector] = entry?.split("\t") ?? [];
    if (hash && selector) row.stash = { hash, selector };
  }
  if (await dirty()) throw new Error("Local changes remain after stashing");
}

// The installed launcher points directly into Core. A separate WINDLINE_HOME
// can select another set of plugins without moving the executable.
function installedCli(core: string) {
  const dir = resolve(import.meta.dir, "..");
  if (sameDirectory(dir, core)) return core;
  const entry = join(dir, "bin", "windline.ts");
  if (Bun.main !== entry) return;
  const launcher = Bun.which("windline");
  if (launcher && realpathSync(launcher) === entry) return dir;
  // The Windows installer can use a .cmd shim instead of a symlink.
  if (existsSync(join(dir, "../config.toml")) && existsSync(join(dir, "../plugins"))) return dir;
}

async function refreshCli(row: UpdateRow, signal: AbortSignal) {
  const steps = [
    ["Installing CLI dependencies", "install", "--frozen-lockfile"],
    ["Building the SDK", "run", "build:sdk"],
    ["Checking the CLI", "bin/windline.ts", "--help"],
  ];
  for (const [label, ...args] of steps) {
    signal.throwIfAborted();
    row.detail = label;
    const child = Bun.spawn([process.execPath, ...args], {
      cwd: row.dir, stdin: "ignore", stdout: "pipe", stderr: "pipe", signal,
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    if (code !== 0) {
      const detail = stderr.trim() || stdout.trim() || `Bun exited with status ${code}`;
      throw new Error(`${label} failed. ${detail}`);
    }
  }
}

async function updateCheckout(row: UpdateRow, signal: AbortSignal, stallMs?: number) {
  const { dir } = row;
  row.state = "Updating";
  const reason = await skipReason(dir);
  if (reason) {
    row.state = "Skipped";
    row.detail = reason;
    return;
  }
  await stashChanges(row, signal);
  const before = await git(dir, "rev-parse", "HEAD");
  row.state = "Pulling";
  try {
    await runTransfer([
      "-C", dir, "pull", "--ff-only", "--no-rebase", "--no-autostash", "--recurse-submodules=no", "--progress",
    ], {
      signal, stallMs, onProgress: event => { row.detail = formatGitProgress(event); },
    }, (event, ms) => new Error(`Pull stalled in ${event?.phase ?? "Connecting"} for ${ms / 1000}s.`));
  } catch (error) {
    if (!/not possible to fast-forward/i.test(errorMessage(error))) throw error;
    const [ahead, behind] = (await git(dir, "rev-list", "--left-right", "--count", "HEAD...@{upstream}")).split(/\s+/);
    throw new Error(`Cannot fast-forward (${ahead} ahead, ${behind} behind)`);
  }
  row.state = "Verifying";
  const after = await git(dir, "rev-parse", "HEAD");
  if (row.cli) await refreshCli(row, signal);
  row.state = "Finished";
  const change = before === after ? "Already up to date" : `${before.slice(0, 12)} → ${after.slice(0, 12)}`;
  row.detail = row.cli ? `${change} · CLI refreshed` : change;
}

export async function updateRepositories(home: string, ui: Ui, out: (line: string) => void, stallMs?: number) {
  if (!Bun.which("git")) throw new Error("Git is required to update Windline.");
  const core = join(realpathSync(home), "core");
  const cli = installedCli(core);
  const cores = new Set([core]);
  if (cli && cli !== core) {
    // Runtime-only homes may have an empty core/ created by ensureHome.
    if (!existsSync(join(core, ".git"))) cores.delete(core);
    cores.add(cli);
  }
  const plugins = (await listPluginFolders(home, { includeLinks: false })).map(name => join(home, "plugins", name));
  const rows: UpdateRow[] = [];
  const groups = new Map<string, UpdateRow[]>();
  for (const dir of [...cores, ...plugins]) {
    const row: UpdateRow = { dir, state: "Queued", cli: dir === cli };
    try {
      if (!cores.has(dir) && !lstatSync(join(dir, "windline.json"), { throwIfNoEntry: false })?.isFile()) continue;
      const common = await prepare(row, cores.has(dir));
      // Linked worktrees share refs and the stash. Update them serially.
      if (common) {
        const group = groups.get(common) ?? [];
        group.push(row);
        groups.set(common, group);
      }
    } catch (error) {
      row.state = "Failed";
      row.detail = errorMessage(error);
    }
    rows.push(row);
  }

  const controller = new AbortController();
  const interrupt = () => controller.abort(130);
  const terminate = () => controller.abort(143);
  const queue = groups.values();
  async function worker() {
    for (const group of queue) {
      for (const row of group) {
        try {
          controller.signal.throwIfAborted();
          await updateCheckout(row, controller.signal, stallMs);
        } catch (error) {
          row.state = controller.signal.aborted ? "Cancelled" : "Failed";
          row.detail = controller.signal.aborted ? undefined : errorMessage(error);
        }
      }
    }
  }
  const finish = updateView(rows, ui, out);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    await Promise.all(Array.from({ length: Math.min(4, groups.size) }, worker));
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    finish();
  }
  return controller.signal.aborted ? Number(controller.signal.reason) : rows.some(row => row.state === "Failed") ? 1 : 0;
}
