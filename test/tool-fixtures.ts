import { rmSync } from "node:fs";
import { link, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let launcher: Promise<string> | undefined;

// A shell script on PATH cannot stand in for an .exe. Hard-link one
// launcher beside each fixture's own script.
export async function buildLauncher() {
  const root = await mkdtemp(join(tmpdir(), "windline-tools-"));
  process.once("exit", () => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "launcher.mjs");
  const exe = join(root, "launcher.exe");
  await writeFile(source, `
    import { pathToFileURL } from "node:url";
    await import(pathToFileURL(process.execPath + ".mjs").href);
  `);
  await Bun.build({ entrypoints: [source], compile: { outfile: exe } });
  return exe;
}

export async function writeTestTool(bin: string, name: string, script: string) {
  const path = join(bin, name);
  if (process.platform === "win32") {
    await writeFile(path + ".exe.mjs", script);
    const exe = process.env.WINDLINE_TEST_LAUNCHER ?? await (launcher ??= buildLauncher());
    await link(exe, path + ".exe");
  } else {
    const source = path + ".mjs";
    await writeFile(source, script);
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    await writeFile(path, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(source)} "$@"\n`, { mode: 0o755 });
  }
}
