import { terminalLine } from "./errors";

const phases = [
  "Enumerating objects",
  "Counting objects",
  "Compressing objects",
  "Receiving objects",
  "Resolving deltas",
  "Checking objects",
  "Updating files",
] as const;

export type GitProgressPhase = typeof phases[number];

export interface GitProgressEvent {
  phase: GitProgressPhase;
  percent?: number;
  done?: number;
  total?: number;
  bytes?: number;
  bytesPerSecond?: number;
  finished: boolean;
}

const progressLine = new RegExp(`^(?:remote: )?(${phases.join("|")}): +(.+)$`);
const counts = /^(?:(\d+)% \((\d+)\/(\d+)\)|(\d+))(?:, (.+))?$/;
const byteUnits = ["bytes", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"];
const quantity = "(\\d+(?:\\.\\d+)?) (B|" + byteUnits.join("|") + ")";
const transfer = new RegExp(`^${quantity}(?: \\| ${quantity}/s)?$`);

function inBytes(value: string, unit: string): number {
  return Math.round(Number(value) * 1024 ** (unit === "B" ? 0 : byteUnits.indexOf(unit)));
}

function parseLine(line: string): GitProgressEvent | undefined {
  const match = progressLine.exec(line.trimEnd());
  if (!match) return;
  const [, phase, body] = match;
  const finished = body.endsWith(", done.");
  const countMatch = counts.exec(finished ? body.slice(0, -", done.".length) : body);
  if (!countMatch) return;
  const [, percent, done, total, count, sizeAndRate] = countMatch;
  const event: GitProgressEvent = { phase: phase as GitProgressPhase, done: Number(done ?? count), finished };
  if (percent !== undefined) event.percent = Number(percent);
  if (total !== undefined) event.total = Number(total);
  if (sizeAndRate !== undefined) {
    const sizeMatch = transfer.exec(sizeAndRate);
    if (!sizeMatch) return;
    const [, size, unit, rate, rateUnit] = sizeMatch;
    event.bytes = inBytes(size, unit);
    if (rate !== undefined) event.bytesPerSecond = inBytes(rate, rateUnit);
  }
  return event;
}

export class GitProgressParser {
  private pending = "";
  private progressEndedWithCr = false;
  private readonly diagnostics: string[] = [];

  get errorText(): string {
    return terminalLine(this.diagnostics.join("").trim());
  }

  feed(chunk: string): GitProgressEvent[] {
    const parts = (this.pending + chunk).split(/([\r\n])/);
    this.pending = parts.pop()!;
    const events: GitProgressEvent[] = [];
    for (let index = 0; index < parts.length; index += 2) {
      const line = parts[index];
      const ending = parts[index + 1];
      const skipLf = this.progressEndedWithCr && line === "" && ending === "\n";
      const event = parseLine(line);
      this.progressEndedWithCr = event !== undefined && ending === "\r";
      if (event) events.push(event);
      else if (!skipLf) this.diagnostics.push(line, ending);
    }
    return events;
  }

  finish(): GitProgressEvent[] {
    const event = parseLine(this.pending);
    if (!event) this.diagnostics.push(this.pending);
    this.pending = "";
    return event ? [event] : [];
  }
}

export function formatGitBytes(bytes: number): string {
  let unit = 0;
  while (bytes >= 1024 && unit < byteUnits.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${Number(bytes.toFixed(2))} ${byteUnits[unit]}`;
}

export function formatGitProgress(event: GitProgressEvent): string {
  const count = event.percent === undefined ? event.done : `${event.percent}%`;
  let detail = count === undefined ? event.phase : `${event.phase} ${count}`;
  if (event.bytes !== undefined) {
    const rate = event.bytesPerSecond === undefined ? "" : ` at ${formatGitBytes(event.bytesPerSecond)}/s`;
    detail += ` (${formatGitBytes(event.bytes)}${rate})`;
  }
  return terminalLine(detail);
}
