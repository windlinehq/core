import { terminalLine } from "./errors";

const phases = [
  "Enumerating objects",
  "Counting objects",
  "Compressing objects",
  "Receiving objects",
  "Resolving deltas",
  "Checking objects",
  "Updating files",
  "Filtering content",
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
const counts = /^(?:(\d+)%(?: \((\d+)\/(\d+)\))?|(\d+))(?:, (.+))?$/;
const byteUnits = ["bytes", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"];
const quantity = "(\\d+(?:\\.\\d+)?) (B|" + byteUnits.join("|") + ")";
const transfer = new RegExp(`^${quantity}(?: \\| ${quantity}/s)?$`);
const ansi = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const MAX_LINE_CHARS = 4_096;
const MAX_DIAGNOSTIC_CHARS = 16_384;

function inBytes(value: string, unit: string): number {
  return Math.round(Number(value) * 1024 ** (unit === "B" ? 0 : byteUnits.indexOf(unit)));
}

function parseLine(line: string): GitProgressEvent | undefined {
  const match = progressLine.exec(line.replace(ansi, "").trimEnd());
  if (!match) return;
  const [, phase, body] = match;
  const finished = body.endsWith(", done.");
  const countMatch = counts.exec(finished ? body.slice(0, -", done.".length) : body);
  if (!countMatch) return;
  const [, percent, done, total, count, sizeAndRate] = countMatch;
  const event: GitProgressEvent = { phase: phase as GitProgressPhase, finished };
  if (done !== undefined || count !== undefined) event.done = Number(done ?? count);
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
  private discardingLine = false;
  private progressEndedWithCr = false;
  private readonly diagnostics: string[] = [];
  private diagnosticsHead = 0;
  private diagnosticsLength = 0;
  private diagnosticsTruncated = false;

  get errorText(): string {
    const prefix = this.diagnosticsTruncated ? "[earlier Git output omitted] " : "";
    return terminalLine(prefix + this.diagnostics.slice(this.diagnosticsHead).join("").trim());
  }

  private appendDiagnostic(text: string): void {
    if (!text) return;
    this.diagnostics.push(text);
    this.diagnosticsLength += text.length;
    let excess = this.diagnosticsLength - MAX_DIAGNOSTIC_CHARS;
    if (excess <= 0) return;
    this.diagnosticsTruncated = true;
    while (excess > 0) {
      const first = this.diagnostics[this.diagnosticsHead];
      if (first.length <= excess) {
        excess -= first.length;
        this.diagnosticsLength -= first.length;
        this.diagnosticsHead++;
      } else {
        this.diagnostics[this.diagnosticsHead] = first.slice(excess);
        this.diagnosticsLength -= excess;
        excess = 0;
      }
    }
    if (this.diagnosticsHead > 1_024 && this.diagnosticsHead * 2 > this.diagnostics.length) {
      this.diagnostics.splice(0, this.diagnosticsHead);
      this.diagnosticsHead = 0;
    }
  }

  feed(chunk: string): GitProgressEvent[] {
    const parts = (this.pending + chunk).split(/([\r\n])/);
    const pending = parts.pop()!;
    this.pending = "";
    const events: GitProgressEvent[] = [];
    for (let index = 0; index < parts.length; index += 2) {
      const line = parts[index];
      const ending = parts[index + 1];
      if (this.discardingLine) {
        if (ending !== undefined) this.discardingLine = false;
        this.progressEndedWithCr = false;
        continue;
      }
      if (line.length > MAX_LINE_CHARS) {
        this.appendDiagnostic("[Git output line omitted]");
        if (ending === undefined) this.discardingLine = true;
        this.progressEndedWithCr = false;
        continue;
      }
      const skipLf = this.progressEndedWithCr && line === "" && ending === "\n";
      const event = parseLine(line);
      this.progressEndedWithCr = event !== undefined && ending === "\r";
      if (event) events.push(event);
      else if (!skipLf) {
        this.appendDiagnostic(line);
        if (ending !== undefined) this.appendDiagnostic(ending);
      }
    }
    if (!this.discardingLine && pending.length <= MAX_LINE_CHARS) this.pending = pending;
    else if (!this.discardingLine) {
      this.appendDiagnostic("[Git output line omitted]");
      this.discardingLine = true;
    }
    return events;
  }

  finish(): GitProgressEvent[] {
    if (this.discardingLine) {
      this.pending = "";
      return [];
    }
    const event = parseLine(this.pending);
    if (!event) this.appendDiagnostic(this.pending);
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
