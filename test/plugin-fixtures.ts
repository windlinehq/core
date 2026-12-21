import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { startCore, type StartCoreOptions } from "@windline/core";
import type { PluginManifest } from "@windline/sdk";

type Start = (options?: Omit<StartCoreOptions, "home">) => ReturnType<typeof startCore>;

export async function withTempHome(run: (home: string, start: Start) => Promise<void>): Promise<void> {
  // Import fixtures under the same path as the manifest loader, even when
  // Windows gives us an 8.3 alias for the temporary directory.
  const home = await realpath(await mkdtemp(join(tmpdir(), "windline-plugins-")));
  const instances: Awaited<ReturnType<typeof startCore>>[] = [];
  const start: Start = async options => {
    const core = await startCore({ ...options, home });
    instances.push(core);
    return core;
  };
  try {
    await run(home, start);
  } finally {
    for (const core of instances.reverse()) await core.stop();
    await rm(home, { recursive: true, force: true });
  }
}

export async function writePlugin(
  home: string,
  name: string,
  fields: Partial<PluginManifest> = {},
  source = "export default { init() {} };",
): Promise<string> {
  const directory = join(home, "plugins", name);
  const manifest: PluginManifest = { name, entry: "main.ts", ...fields };
  const entry = join(directory, manifest.entry);
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(join(directory, "windline.json"), JSON.stringify(manifest));
  await writeFile(entry, source);
  return directory;
}

export function loadPlugin(directory: string) {
  return import(pathToFileURL(join(directory, "main.ts")).href);
}
