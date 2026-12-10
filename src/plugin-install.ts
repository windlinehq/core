import { lstat, mkdtemp, rename, rm } from "node:fs/promises";
import { devNull } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "./errors";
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

export async function installPlugin(home: string, repo: string): Promise<string> {
  const plugins = join(home, "plugins");
  const staging = await mkdtemp(join(plugins, pluginStagingPrefix));
  try {
    try {
      const allowed = process.env.GIT_ALLOW_PROTOCOL?.split(":");
      const protocols = ["file", "https", "ssh"].filter((protocol) => allowed?.includes(protocol) ?? true);
      const clone = Bun.spawn([
        "git", "-c", `core.hooksPath=${devNull}`, "-c", "http.followRedirects=false",
        "clone", "--no-local", "--no-recurse-submodules",
        "--template=", "--", repo, staging,
      ], {
        env: {
          ...process.env,
          GIT_ALLOW_PROTOCOL: protocols.join(":"),
          GIT_CONFIG_GLOBAL: devNull,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_COUNT: "0",
          GIT_CONFIG_PARAMETERS: undefined,
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: "false",
          GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
        },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      });
      const [code, stderr] = await Promise.all([clone.exited, new Response(clone.stderr).text()]);
      if (code !== 0) throw new Error(stderr.trim() || `Git exited with code ${code}.`);
    } catch (error) {
      throw new Error(`Cannot clone plugin source. ${errorMessage(error)}`);
    }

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
    // A plain rename can replace an empty directory created after this check.
    if (await entryAt(destination)) throw new Error(collision);
    await rename(staging, destination).catch(async (error) => {
      if (error.code === "EEXIST" || error.code === "ENOTEMPTY" || await entryAt(destination)) {
        throw new Error(collision);
      }
      throw error;
    });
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
