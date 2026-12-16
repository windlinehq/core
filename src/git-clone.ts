import { errorMessage } from "./errors";
import { formatGitBytes, type GitProgressEvent, type GitProgressPhase } from "./git-progress";
import { runTransfer, type TransferOptions } from "./git-transfer";

export { STALL_WINDOW_MS } from "./git-transfer";
export type CloneOptions = TransferOptions;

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

export async function runClone(repo: string, staging: string, options: CloneOptions = {}): Promise<void> {
  try {
    await runTransfer([
      "clone", "--no-local", "--no-recurse-submodules",
      "--template=", "--progress", "--", repo, staging,
    ], options, (progress, ms) => new CloneStalledError(progress, ms));
  } catch (error) {
    if (error instanceof CloneStalledError || options.signal?.aborted) throw error;
    throw new Error(`Cannot clone plugin source. ${errorMessage(error)}`);
  }
}
