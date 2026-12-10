import type { Ui } from "./ui";
import { terminalLine } from "./errors";

const frames = ["◐", "◓", "◑", "◒"];

export async function withProgress<T>(
  ui: Ui,
  label: string,
  work: (update: (detail: string) => void) => Promise<T>,
  delayMs = 250,
): Promise<T> {
  if (!ui.animate) return work(() => {});

  const { spinner } = await import("@clack/prompts");
  const display = spinner({ output: ui.stderr, withGuide: false, frames, styleFrame: ui.pc.cyan });
  let detail = "Connecting";
  let started = false;
  const message = () => `${ui.pc.bold(terminalLine(label))}  •  ${ui.pc.cyan(terminalLine(detail))}`;
  const clear = () => {
    if (started) display.clear();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  };
  const interrupt = () => {
    clear();
    process.kill(process.pid, "SIGINT");
  };
  const terminate = () => {
    clear();
    process.kill(process.pid, "SIGTERM");
  };
  const delay = setTimeout(() => {
    started = true;
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
    display.start(message());
  }, delayMs);

  try {
    return await work((next) => {
      detail = next;
      if (started) display.message(message());
    });
  } finally {
    clearTimeout(delay);
    clear();
  }
}
