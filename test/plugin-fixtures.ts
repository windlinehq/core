import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "bun:test";
import { startCore, type StartCoreOptions } from "@windline/core";
import type { PluginContext, PluginManifest } from "@windline/sdk";

type Start = (options?: Omit<StartCoreOptions, "home">) => ReturnType<typeof startCore>;

export const contextPluginSource = `
  export let context;
  export default { init(value) { context = value; } };
`;

export async function withCore<T>(
  options: StartCoreOptions,
  run: (core: Awaited<ReturnType<typeof startCore>>) => T | Promise<T>,
): Promise<T> {
  const core = await startCore(options);
  try {
    return await run(core);
  } finally {
    await core.stop();
  }
}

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
    // Windows may hold a fixture directory briefly after a child exits.
    for (let retries = 0; ; retries++) {
      try {
        await rm(home, { recursive: true, force: true });
        break;
      } catch (error) {
        if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EBUSY" || retries >= 5) throw error;
        await Bun.sleep(50 * (retries + 1));
      }
    }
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

export async function pluginContext(directory: string): Promise<PluginContext> {
  const { context } = await loadPlugin(directory);
  expect(context).toBeDefined();
  return context;
}
