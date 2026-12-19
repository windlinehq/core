import { lstat, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function resolveHome(options: { home?: string } = {}): string {
  return resolve(options.home || process.env.WINDLINE_HOME || join(homedir(), ".windline"));
}

export async function ensureHome(home: string): Promise<void> {
  for (const directory of ["core", "plugins", "data"]) {
    const path = join(home, directory);
    await mkdir(path, { recursive: true });
    if (!(await lstat(path)).isDirectory()) throw new Error(`Expected ${directory}/ to be a directory.`);
  }

  try {
    await writeFile(join(home, "config.toml"), "", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!(await lstat(join(home, "config.toml"))).isFile()) {
      throw new Error("Expected config.toml to be a regular file.");
    }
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
  const created = await mkdir(directory, { recursive: true });
  if (!(await lstat(directory)).isDirectory()) throw new Error("Expected a plugin data directory.");
  // An empty directory may belong to an older install. Stamp only creation,
  // never an upgrade, so plugins can preserve prior defaults across restarts.
  if (created) {
    await writeFile(join(directory, ".windline-created"), new Date().toISOString(), { flag: "wx", mode: 0o600 });
  }
  return directory;
}
