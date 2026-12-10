import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginManifest } from "@windline/sdk";

export async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "windline-plugins-"));
  try {
    await run(home);
  } finally {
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
