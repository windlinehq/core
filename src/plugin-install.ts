import { cp, lstat, mkdir, mkdtemp, realpath, rename, rm, rmdir, symlink, unlink } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "./errors";
import { runClone } from "./git-clone";
import type { CloneOptions } from "./git-clone";
import { ensurePluginDataDir, pluginDataDir } from "./home";
import { isInside, isPluginTarget, pluginStagingPrefix, readInstallManifest } from "./manifest";

export type PluginSource = { kind: "git" | "copy" | "symlink"; value: string };
interface InstallOptions extends CloneOptions {
  onStatus?: (detail: string) => void;
}

const linkType = process.platform === "win32" ? "junction" : "dir";
const sourceControl = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const invalidSource = "Plugins install from GitHub URLs and are not on npm. Use --git for other Git hosts or --local for a working folder.";

function isLocalPath(path: string): boolean {
  return isAbsolute(path) && (process.platform !== "win32" || /^[A-Za-z]:/.test(path));
}

// The positional form retains its original GitHub and local Git semantics.
export function parsePluginSource(source: string, explicitGit = false): string {
  if (sourceControl.test(source)) throw new Error(invalidSource);
  if (isLocalPath(source)) return source;
  if (explicitGit && !source.startsWith("file://")) {
    if (/^\.\.?[\\/]/.test(source)) return resolve(source);
    const remote = /^(?:https:\/\/|ssh:\/\/(?:[\w.-]+@)?)[\w.-]+(?::[0-9]+)?\/([\w./~-]+)$/.exec(source)
      ?? /^[\w.-]+@[\w.-]+:([\w./~-]+)$/.exec(source);
    if (remote && !source.startsWith("-") && remote[1].split("/").every(part => part && part !== "." && part !== "..")) {
      return source;
    }
    throw new Error("Use an HTTPS or SSH Git remote, or a local Git repository path.");
  }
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

async function installDependencies(staging: string, candidate: string, options: InstallOptions) {
  const packagePath = join(candidate, "package.json");
  const pkg = await entryAt(packagePath);
  if (!pkg) return;
  if (!pkg.isFile()) throw new Error("Expected package.json to be a regular file.");
  if (await entryAt(join(candidate, "node_modules"))) throw new Error("Expected a clean plugin without node_modules.");

  options.onStatus?.("Installing dependencies");
  // Only older checkouts that explicitly link the SDK need a sibling Core.
  // Production installs skip the local @windline/core dev dependency.
  const manifest = await Bun.file(packagePath).json();
  const linkedSdk = manifest?.dependencies?.["@windline/sdk"] === "link:../core/packages/sdk";
  if (linkedSdk) await symlink(resolve(import.meta.dir, ".."), join(staging, "core"), linkType);
  const child = Bun.spawn([process.execPath, "install", "--production", "--ignore-scripts", "--no-save"], {
    cwd: candidate, stdin: "ignore", stdout: "ignore", stderr: "pipe", signal: options.signal,
  });
  const [code, detail] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) {
    throw new Error(`Cannot install plugin dependencies. ${detail.trim() || `Bun exited with code ${code}.`}`);
  }

  if (!linkedSdk) return;
  // Bun writes relative links. A link outside the candidate would break
  // when publication moves the plugin up one level.
  const sdk = join(candidate, "node_modules", "@windline", "sdk");
  if ((await entryAt(sdk))?.isSymbolicLink()) {
    const target = await realpath(sdk);
    if (!isInside(await realpath(candidate), target)) {
      await unlink(sdk);
      await symlink(target, sdk, linkType);
    }
  }
}

export async function installPlugin(home: string, source: PluginSource | string, options: InstallOptions = {}): Promise<string> {
  const { kind, value } = typeof source === "string" ? { kind: "git", value: source } : source;
  const plugins = join(home, "plugins");
  const path = kind === "git" ? value : await realpath(value);
  if (kind !== "git") {
    if (!await isPluginTarget(home, path)) throw new Error("Expected a plugin folder outside Windline data/.");
    const root = await realpath(plugins);
    if (path === root || isInside(path, root)) throw new Error("The source folder contains the plugin destination.");
  }
  const staging = kind === "symlink" ? undefined : await mkdtemp(join(plugins, pluginStagingPrefix));
  try {
    const candidate = staging ? join(staging, "plugin") : path;
    if (kind === "git") {
      await runClone(path, candidate, options);
    } else if (kind === "copy") {
      await readInstallManifest(home, path);
      options.onStatus?.("Copying files");
      await cp(path, candidate, {
        recursive: true, verbatimSymlinks: true,
        filter: file => file === path || ![".git", "node_modules"].includes(basename(file)),
      });
    }

    const { manifest: { name } } = await readInstallManifest(home, candidate);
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
    if (await entryAt(destination)) throw new Error(collision);
    if (staging) await installDependencies(staging, candidate, options);
    let reserved = false;
    try {
      if (kind === "symlink") {
        await symlink(candidate, destination, linkType);
      } else {
        // POSIX rename replaces empty directories. Claim the name with exclusive
        // mkdir first. Windows already refuses to replace a directory.
        if (process.platform !== "win32") {
          await mkdir(destination, { mode: 0o700 });
          reserved = true;
        }
        await rename(candidate, destination);
      }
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
      if (kind === "symlink") await unlink(destination);
      else await rm(destination, { recursive: true, force: true });
      throw new Error(`Cannot create the plugin data directory. ${errorMessage(error)}`);
    }
    return name;
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
  }
}
