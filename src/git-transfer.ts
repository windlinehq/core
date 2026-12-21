import { GitProgressParser, type GitProgressEvent, type GitProgressPhase } from "./git-progress";

export const STALL_WINDOW_MS = 120_000;
const TERMINATION_GRACE_MS = 250;

export interface TransferOptions {
  onProgress?: (event: GitProgressEvent) => void;
  stallMs?: number;
  signal?: AbortSignal;
}

export function gitEnvironment() {
  const allowed = process.env.GIT_ALLOW_PROTOCOL?.split(":");
  const protocols = ["file", "https", "ssh"].filter((protocol) => allowed?.includes(protocol) ?? true);
  return {
    ...process.env,
    // Git translates the phase names and formats quantities using the locale.
    LC_ALL: "C",
    GIT_ALLOW_PROTOCOL: protocols.join(":"),
    // Git for Windows recognizes /dev/null but rejects Node's \\.\nul device path.
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_PARAMETERS: undefined,
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "false",
    SSH_ASKPASS: "false",
    SSH_ASKPASS_REQUIRE: "never",
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_COMMON_DIR: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_OBJECT_DIRECTORY: undefined,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  };
}

export function gitCommand(...args: string[]) {
  return ["git", "-c", "core.hooksPath=/dev/null", "-c", "http.followRedirects=false", ...args];
}

function spawnTransfer(args: string[]) {
  return Bun.spawn(gitCommand(...args), {
    env: gitEnvironment(),
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
}

function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

async function terminateTransfer(child: ReturnType<typeof spawnTransfer>): Promise<void> {
  if (process.platform === "win32") {
    let code: number | undefined;
    try {
      code = await Bun.spawn(["taskkill.exe", "/pid", String(child.pid), "/t", "/f"], {
        stdin: "ignore", stdout: "ignore", stderr: "ignore",
      }).exited;
    } catch {}
    if (code !== 0) child.kill("SIGKILL");
  } else if (signalGroup(child.pid, "SIGTERM")) {
    await Bun.sleep(TERMINATION_GRACE_MS);
    // Children may still be running after the group leader exits.
    signalGroup(child.pid, "SIGKILL");
  }
}

export async function runTransfer(
  args: string[], options: TransferOptions,
  stalled: (progress: GitProgressEvent | undefined, ms: number) => Error,
): Promise<void> {
  const { onProgress, signal, stallMs = STALL_WINDOW_MS } = options;
  signal?.throwIfAborted();
  const child = spawnTransfer(args);
  const parser = new GitProgressParser();
  let marker: { phase: GitProgressPhase; done?: number; bytes?: number } | undefined;
  let progress: GitProgressEvent | undefined;
  let stopped: { reason: unknown; cleanup: Promise<void> } | undefined;
  let childExited = false;
  let cleanup: Promise<void> | undefined;

  function cleanupTransfer(): Promise<void> {
    return cleanup ??= terminateTransfer(child);
  }

  function stop(reason: unknown) {
    if (stopped || childExited) return;
    clearTimeout(timer);
    stopped = { reason, cleanup: cleanupTransfer() };
  }

  function stall() {
    if (!childExited) stop(stalled(progress, stallMs));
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
    for await (const chunk of child.stderr) {
      if (!stopped) report(parser.feed(decoder.decode(chunk, { stream: true })));
    }
    if (!stopped) {
      report(parser.feed(decoder.decode()));
      report(parser.finish());
    }
  }

  let code: number;
  try {
    const exited = child.exited.then(async (exitCode) => {
      childExited = true;
      clearTimeout(timer);
      await cleanupTransfer();
      return exitCode;
    });
    [code] = await Promise.all([exited, readProgress().catch(stop)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    await stopped?.cleanup;
  }
  if (stopped) throw stopped.reason;
  if (code !== 0) throw new Error(parser.errorText || `Git exited with code ${code}.`);
}
