import { mkdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function resolveHome(options: { home?: string } = {}): string {
  return resolve(options.home || process.env.WINDLINE_HOME || join(homedir(), ".windline"));
}

export async function ensureHome(home: string): Promise<void> {
  for (const directory of ["core", "plugins", "data"]) {
    await mkdir(join(home, directory), { recursive: true });
  }

  try {
    await writeFile(join(home, "config.toml"), "", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!(await stat(join(home, "config.toml"))).isFile()) throw error;
  }
}

export function pluginDataDir(home: string, pluginName: string): string {
  // Windows can trim trailing dots and spaces from directory names.
  if (!pluginName || /[/\\:\0]/.test(pluginName) || /[. ]$/.test(pluginName)) {
    throw new Error(`Invalid plugin name ${JSON.stringify(pluginName)}. Expected a single directory name.`);
  }

  return join(home, "data", pluginName);
}

export async function ensurePluginDataDir(home: string, pluginName: string): Promise<string> {
  const directory = pluginDataDir(home, pluginName);
  await mkdir(directory, { recursive: true });
  return directory;
}
