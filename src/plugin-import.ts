import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginDefinition } from "@windline/sdk";
import { isInside } from "./manifest";

// A module that throws during evaluation can stay in Bun's module map
// without appearing in Object.keys(require.cache). Clear those keys by
// filename too, only on the error path. Never follow directory symlinks.
async function clearFailedImports(root: string) {
  for (const file of await readdir(root, { withFileTypes: true })) {
    if (file.name === "node_modules" || file.name === ".git") continue;
    const path = join(root, file.name);
    if (file.isDirectory()) await clearFailedImports(path);
    else if (file.isFile() && /\.(?:[cm]?[jt]sx?|json|toml)$/.test(file.name)) delete require.cache[path];
  }
}

export async function importPlugin(
  entryPath: string,
  fresh: boolean,
  directory: string,
): Promise<{ default?: PluginDefinition }> {
  if (fresh) {
    const root = await realpath(directory);
    if (!isInside(root, entryPath) || isInside(root, import.meta.path)) {
      throw new Error("Cannot reload plugin outside its own directory.");
    }
    // Bun exposes ESM modules through require.cache too. Evicting just the
    // entry would leave its imported helpers running the previous version.
    // Leave third-party packages and other plugins' module identities alone.
    for (const path of Object.keys(require.cache)) {
      if (!isAbsolute(path) || !isInside(root, path)) continue;
      if (path !== entryPath && relative(root, path).split(sep).includes("node_modules")) continue;
      delete require.cache[path];
    }
  }
  try {
    return await import(pathToFileURL(entryPath).href);
  } catch (error) {
    const root = await realpath(directory).catch(() => undefined);
    if (root && isInside(root, entryPath) && !isInside(root, import.meta.path)) {
      await clearFailedImports(root).catch(() => {});
    }
    // Bun can retain a linked but unevaluated dependency outside require.cache.
    // Forcing it to evaluate just to evict it would run rejected plugin code.
    if (error instanceof SyntaxError && /Export named .* not found in module/.test(error.message)) {
      throw new Error(`${error.message} Fix the missing export and restart Windline to clear the module cache.`, { cause: error });
    }
    throw error;
  }
}
