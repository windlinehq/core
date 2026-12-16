import { basename } from "node:path";
import { terminalLine } from "./errors";
import type { Ui } from "./ui";

const states = [
  "Queued",
  "Updating",
  "Pulling",
  "Verifying",
  "Finished",
  "Failed",
  "Skipped",
  "Cancelled",
] as const;
export type UpdateState = (typeof states)[number];

export interface UpdateRow {
  dir: string;
  cli: boolean;
  state: UpdateState;
  detail?: string;
  stash?: { hash: string; selector: string };
}

const frames = ["◐", "◓", "◑", "◒"];
const stateWidth = Math.max(...states.map((state) => state.length));

function isActive(row: UpdateRow): boolean {
  return row.state === "Pulling" || row.state === "Updating" || row.state === "Verifying";
}

function rowName(row: UpdateRow) {
  return row.cli ? "core (CLI)" : terminalLine(basename(row.dir));
}

function rowText({ pc }: Ui, row: UpdateRow, nameWidth: number, frame?: string): string {
  const name = rowName(row);
  const namePadding = " ".repeat(nameWidth - Bun.stringWidth(name));
  const statePadding = " ".repeat(stateWidth - row.state.length);
  const active = isActive(row);
  const icon = (active && frame) || "•";
  const state = row.state;
  const stash = row.stash ? `stashed ${row.stash.selector}` : "";
  const detail = [row.detail, stash].filter(Boolean).join(" · ");
  let styledState: string = state;
  switch (state) {
    case "Finished":
      styledState = pc.bold(pc.green(state));
      break;
    case "Failed":
      styledState = pc.bold(pc.red(state));
      break;
    case "Skipped":
    case "Cancelled":
      styledState = pc.bold(state);
      break;
    default:
      if (active) styledState = pc.cyan(state);
  }
  return `${pc.bold(name)}${namePadding}  ${icon}  ${styledState}${detail ? `${statePadding}  •  ${terminalLine(detail)}` : ""}`;
}

export function updateView(rows: UpdateRow[], ui: Ui, out: (line: string) => void) {
  const stream = ui.stderr as NodeJS.WriteStream;
  const nameWidth = rows.reduce((width, row) => Math.max(width, Bun.stringWidth(rowName(row))), 0);
  let timer: ReturnType<typeof setInterval> | undefined;
  let frame = 0;
  let drawn = 0;
  let columns: number | undefined;
  let height: number | undefined;
  const rewind = () => (drawn ? `\x1b[${drawn}A` : "");
  const sameSize = () => columns === stream.columns && height === stream.rows;

  if (ui.animate) {
    const render = () => {
      // After a resize the terminal may have reflowed our previous rows.
      if (!sameSize()) drawn = 0;
      columns = stream.columns;
      height = stream.rows;
      const width = Math.max(1, (columns || 80) - 1);
      const available = Math.max(1, (height || 24) - 2);
      // On short terminals keep active rows visible and print all results on exit.
      const visible =
        rows.length <= available
          ? rows
          : [...rows.filter(isActive), ...rows.filter((row) => !isActive(row))].slice(0, available - 1);
      const spin = frames[frame++ % frames.length];
      const lines = visible.map((row) => rowText(ui, row, nameWidth, spin));
      if (visible.length < rows.length) lines.push(`${rows.length - visible.length} more checkouts`);
      const output = lines.map((line) => `\r${Bun.sliceAnsi(line, 0, width)}\x1b[K\n`).join("");
      stream.write(rewind() + output);
      drawn = lines.length;
    };
    render();
    timer = setInterval(render, 100);
  }

  return () => {
    clearInterval(timer);
    if (drawn && sameSize()) stream.write(rewind() + "\r\x1b[K\n".repeat(drawn) + rewind());
    for (const row of rows) out(rowText(ui, row, nameWidth));
    for (const row of rows) {
      if (row.stash)
        out(`  Stashed in ${terminalLine(row.dir)}: ${terminalLine(row.stash.selector)} (${row.stash.hash})`);
    }
  };
}
