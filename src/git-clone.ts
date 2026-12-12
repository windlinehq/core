import { devNull } from "node:os";
import { errorMessage } from "./errors";
import { formatGitBytes, GitProgressParser } from "./git-progress";
import type { GitProgressEvent, GitProgressPhase } from "./git-progress";

// Time git may go without forward progress before the clone is called stalled.
export const STALL_WINDOW_MS = 120_000;
const TERMINATION_GRACE_MS = 250;

export interface CloneOptions {
  onProgress?: (event: GitProgressEvent) => void;
  stallMs?: number;
  signal?: AbortSignal;
}

export class CloneStalledError extends Error {
  readonly phase: GitProgressPhase | "Connecting";
  readonly percent: number | undefined;
  readonly bytes: number | undefined;

  constructor(progress: GitProgressEvent | undefined, readonly stallMs: number) {
    const phase = progress?.phase ?? "Connecting";
    const percent = progress?.percent === undefined ? "" : ` at ${progress.percent}%`;
    const received = progress?.bytes === undefined ? "" : ` (${formatGitBytes(progress.bytes)} received)`;
    const seconds = Number((stallMs / 1000).toFixed(3));
    super(`Clone stalled in "${phase}"${percent}${received}: no progress for ${seconds}s. ` +
      "Check the network connection and the plugin source, then try again.");
    this.name = "CloneStalledError";
    this.phase = phase;
    this.percent = progress?.percent;
    this.bytes = progress?.bytes;
  }
}

function cloneFailure(message: string): Error {
  return new Error(`Cannot clone plugin source. ${message}`);
}

function spawnClone(repo: string, staging: string) {
  const allowed = process.env.GIT_ALLOW_PROTOCOL?.split(":");
  const protocols = ["file", "https", "ssh"].filter((protocol) => allowed?.includes(protocol) ?? true);
  try {
    return Bun.spawn([
      "git", "-c", `core.hooksPath=${devNull}`, "-c", "http.followRedirects=false",
      "clone", "--no-local", "--no-recurse-submodules",
      "--template=", "--progress", "--", repo, staging,
    ], {
      env: {
        ...process.env,
        // Git translates the phase names and formats quantities using the locale.
        LC_ALL: "C",
        GIT_ALLOW_PROTOCOL: protocols.join(":"),
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_COUNT: "0",
        GIT_CONFIG_PARAMETERS: undefined,
        GIT_NO_LAZY_FETCH: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "false",
        SSH_ASKPASS: "false",
        SSH_ASKPASS_REQUIRE: "never",
        GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
      },
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
  } catch (error) {
    throw cloneFailure(errorMessage(error));
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

async function terminateClone(clone: ReturnType<typeof spawnClone>): Promise<void> {
  if (process.platform === "win32") {
    let code: number | undefined;
    try {
      code = await Bun.spawn(["taskkill.exe", "/pid", String(clone.pid), "/t", "/f"], {
        stdin: "ignore", stdout: "ignore", stderr: "ignore",
      }).exited;
    } catch {}
    if (code !== 0) clone.kill("SIGKILL");
  } else if (signalGroup(clone.pid, "SIGTERM")) {
    await Bun.sleep(TERMINATION_GRACE_MS);
    // Children may still be running after the group leader exits.
    signalGroup(clone.pid, "SIGKILL");
  }
}

export async function runClone(repo: string, staging: string, options: CloneOptions = {}): Promise<void> {
  const { onProgress, signal, stallMs = STALL_WINDOW_MS } = options;
  signal?.throwIfAborted();
  const clone = spawnClone(repo, staging);
  const parser = new GitProgressParser();
  let marker: { phase: GitProgressPhase; done?: number; bytes?: number } | undefined;
  let progress: GitProgressEvent | undefined;
  let stopped: { reason: unknown; cleanup: Promise<void> } | undefined;
  let cloneExited = false;
  let cleanup: Promise<void> | undefined;

  function cleanupClone(): Promise<void> {
    return cleanup ??= terminateClone(clone);
  }

  function stop(reason: unknown) {
    if (stopped || cloneExited) return;
    clearTimeout(timer);
    stopped = { reason, cleanup: cleanupClone() };
  }

  function stall() {
    if (!cloneExited) stop(new CloneStalledError(progress, stallMs));
  }

  let timer = setTimeout(stall, stallMs);
  const abort = () => stop(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();

  function report(events: GitProgressEvent[]) {
    for (const event of events) {
      if (stopped) return;
      const previous = marker?.phase === event.phase ? marker : undefined;
      const restarted = previous !== undefined && (
        (event.done !== undefined && previous.done !== undefined && event.done < previous.done) ||
        (event.bytes !== undefined && previous.bytes !== undefined && event.bytes < previous.bytes)
      );
      const advanced = previous === undefined || restarted ||
        (event.done !== undefined && event.done > (previous.done ?? 0)) ||
        (event.bytes !== undefined && event.bytes > (previous.bytes ?? 0));
      if (advanced) {
        marker = {
          phase: event.phase,
          done: restarted ? event.done : event.done ?? previous?.done,
          bytes: restarted ? event.bytes : event.bytes ?? previous?.bytes,
        };
        clearTimeout(timer);
        timer = setTimeout(stall, stallMs);
      }
      if (advanced) {
        const last = !restarted && progress?.phase === event.phase ? progress : undefined;
        progress = {
          ...event,
          percent: event.percent ?? last?.percent,
          bytes: event.bytes ?? last?.bytes ?? marker?.bytes,
        };
      }
      onProgress?.(event);
    }
  }

  async function readProgress() {
    const decoder = new TextDecoder();
    for await (const chunk of clone.stderr) {
      if (!stopped) report(parser.feed(decoder.decode(chunk, { stream: true })));
    }
    if (!stopped) {
      report(parser.feed(decoder.decode()));
      report(parser.finish());
    }
  }

  let code: number;
  try {
    const exited = clone.exited.then(async (exitCode) => {
      cloneExited = true;
      clearTimeout(timer);
      await cleanupClone();
      return exitCode;
    });
    [code] = await Promise.all([exited, readProgress().catch(stop)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    await stopped?.cleanup;
  }
  if (stopped) throw stopped.reason;
  if (code !== 0) throw cloneFailure(parser.errorText || `Git exited with code ${code}.`);
}
