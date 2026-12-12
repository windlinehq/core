import { lstat, mkdir, mkdtemp, rename, rm, rmdir } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "./errors";
import { runClone } from "./git-clone";
import type { CloneOptions } from "./git-clone";
import { ensurePluginDataDir, pluginDataDir } from "./home";
import { pluginStagingPrefix, readStagedPluginManifest } from "./manifest";

const sourceControl = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const invalidSource = "Plugins install from GitHub URLs and are not on npm. An absolute local Git path or file URL can be used for tests.";

function isLocalPath(path: string): boolean {
  return isAbsolute(path) && (process.platform !== "win32" || /^[A-Za-z]:/.test(path));
}

export function parsePluginSource(source: string): string {
  if (sourceControl.test(source)) throw new Error(invalidSource);
  if (isLocalPath(source)) return source;
  if (!/[?#]/.test(source)) {
    const github = /^(https:\/\/github\.com\/|git@github\.com:)[A-Za-z0-9-]+\/([A-Za-z0-9_.-]+)$/.exec(source);
    if (github && (github[1].startsWith("https:") || source.endsWith(".git"))) {
      const repo = github[2].replace(/\.git$/, "");
      if (repo && repo !== "." && repo !== "..") return source;
    }
    if (source.startsWith("file://")) {
      try {
        const url = new URL(source);
        const path = fileURLToPath(url);
        if (!url.hostname && isLocalPath(path) && !sourceControl.test(path)) return path;
      } catch {}
    }
  }
  throw new Error(invalidSource);
}

function entryAt(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

export async function installPlugin(home: string, repo: string, options?: CloneOptions): Promise<string> {
  const plugins = join(home, "plugins");
  const staging = await mkdtemp(join(plugins, pluginStagingPrefix));
  try {
    await runClone(repo, staging, options);

    const { manifest: { name } } = await readStagedPluginManifest(home, basename(staging));
    if (name.startsWith(pluginStagingPrefix)) {
      throw new Error(`Plugin name ${JSON.stringify(name)} starts with the reserved prefix ${JSON.stringify(pluginStagingPrefix)}.`);
    }
    for (const path of [join(home, "data"), pluginDataDir(home, name)]) {
      const entry = await entryAt(path);
      if (entry && !entry.isDirectory()) {
        throw new Error(`Expected ${JSON.stringify(path)} to be a directory.`);
      }
    }

    const destination = join(plugins, name);
    const collision = `Plugin path for ${JSON.stringify(name)} already exists.`;
    let reserved = false;
    try {
      // POSIX rename replaces empty directories. Claim the name with exclusive
      // mkdir first. Windows already refuses to replace a directory.
      if (process.platform !== "win32") {
        await mkdir(destination, { mode: 0o700 });
        reserved = true;
      }
      await rename(staging, destination);
    } catch (error) {
      if (reserved) {
        // Only remove an empty reservation. Another writer may have added files.
        await rmdir(destination).catch((failure: NodeJS.ErrnoException) => {
          if (failure.code !== "ENOENT" && failure.code !== "ENOTEMPTY" && failure.code !== "EEXIST") throw failure;
        });
      }
      if ((error as NodeJS.ErrnoException).code === "EEXIST" || await entryAt(destination)) {
        throw new Error(collision);
      }
      throw error;
    }
    try {
      await ensurePluginDataDir(home, name);
    } catch (error) {
      await rm(destination, { recursive: true, force: true });
      throw new Error(`Cannot create the plugin data directory. ${errorMessage(error)}`);
    }
    return name;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
