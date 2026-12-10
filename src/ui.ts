import type { Writable } from "node:stream";
import picocolors from "picocolors";

export interface Ui {
  color: boolean;
  animate: boolean;
  pc: ReturnType<typeof picocolors.createColors>;
  stderr: Writable;
}

export interface UiOptions {
  stdout?: Writable & { isTTY?: boolean };
  stderr?: Writable & { isTTY?: boolean };
  env?: Pick<NodeJS.ProcessEnv, "TERM" | "NO_COLOR">;
}

export function createUi(options: UiOptions = {}): Ui {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const env = options.env ?? process.env;
  const color = Boolean(
    stdout.isTTY && stderr.isTTY && env.TERM !== "dumb" && !env.NO_COLOR,
  );
  return { color, animate: color, pc: picocolors.createColors(color), stderr };
}
