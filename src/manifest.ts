import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import type { PluginManifest, ScopeRef } from "@windline/sdk";
import { pluginDataDir } from "./home";

const scopeRefPattern = /^[a-z][a-z0-9-]*@[1-9][0-9]*$/;
const pluginShortnamePattern = /^[a-z][a-z0-9-]*$/;
const reservedPluginShortnames: ReadonlySet<string> = new Set(["list", "install", "run"]);
export const pluginStagingPrefix = ".install-";
export const CORE_LIFECYCLE_HOOKS: ReadonlySet<string> = new Set([
  "core:PluginKIA",
  "core:PluginMIA",
  "core:PluginUnloaded",
]);

function isInside(directory: string, path: string): boolean {
  const fromDirectory = relative(directory, path);
  return fromDirectory !== "" && fromDirectory !== ".." &&
    !fromDirectory.startsWith(`..${sep}`) && !isAbsolute(fromDirectory);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function listPluginFolders(home: string): Promise<string[]> {
  const entries = await readdir(join(home, "plugins"), { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(pluginStagingPrefix))
    .map((entry) => entry.name).sort();
}

export function readPluginManifest(home: string, folder: string) {
  return readManifest(home, folder, true);
}

export function readStagedPluginManifest(home: string, folder: string) {
  return readManifest(home, folder, false);
}

async function readManifest(home: string, folder: string, matchFolderName: boolean) {
  function invalid(field: string, reason: string): never {
    throw new Error(`Plugin folder ${JSON.stringify(folder)}, field ${JSON.stringify(field)}. ${reason}`);
  }

  function checkName(name: string) {
    try {
      pluginDataDir(home, name);
    } catch (error) {
      invalid("name", (error as Error).message);
    }
  }
  checkName(folder);

  const directory = resolve(home, "plugins", folder);
  const path = join(directory, "windline.json");
  const file = await lstat(path).catch((error: NodeJS.ErrnoException) => invalid(
    "windline.json",
    error.code === "ENOENT" ? "Manifest file is missing." : "Cannot check the manifest file.",
  ));
  if (!file.isFile()) invalid("windline.json", "Expected a regular file.");
  const source = await readFile(path, "utf8").catch(() => invalid("windline.json", "Cannot read the manifest file."));

  let fields: unknown;
  try {
    fields = JSON.parse(source);
  } catch {
    invalid("windline.json", "Invalid JSON.");
  }
  if (!isObject(fields)) invalid("windline.json", "Expected a JSON object.");

  const allowed = ["name", "shortname", "entry", "provides", "require", "want", "hooks", "permissions", "config"];
  for (const field of Object.keys(fields)) {
    if (!allowed.includes(field)) invalid(field, "Unknown field.");
  }

  const { name, shortname, entry, config } = fields;
  const entryExtensions = [".ts", ".js"];
  if (typeof name !== "string") invalid("name", "Expected a string.");
  if (matchFolderName && name !== folder) invalid("name", "Must match the plugin folder name.");
  if (!matchFolderName) checkName(name);
  if (shortname !== undefined) {
    if (typeof shortname !== "string") invalid("shortname", "Expected a string.");
    if (!pluginShortnamePattern.test(shortname)) {
      invalid("shortname", "Expected a lowercase CLI identifier starting with a letter and containing only lowercase letters, digits, or hyphens.");
    }
    if (reservedPluginShortnames.has(shortname)) invalid("shortname", "Reserved shortname.");
  }
  if (typeof entry !== "string" || win32.parse(entry).root || !entryExtensions.includes(extname(entry))) {
    invalid("entry", "Expected a relative path to a .ts or .js file.");
  }
  if (config !== undefined && !isObject(config)) invalid("config", "Expected a JSON object.");

  function list(field: string, value: unknown): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.length > 0)) {
      invalid(field, "Expected an array of non-empty strings.");
    }
    if (new Set(value).size !== value.length) invalid(field, "Duplicate entries are not allowed.");
    return value;
  }

  function scopes(field: string, value: unknown): ScopeRef[] {
    return list(field, value).map((scope) => {
      if (!scopeRefPattern.test(scope)) {
        invalid(field, `Invalid scope reference ${JSON.stringify(scope)}. Expected a reference like example@1.`);
      }
      return scope as ScopeRef;
    });
  }

  const hooks = list("hooks", fields.hooks);
  for (const key of hooks) {
    if (CORE_LIFECYCLE_HOOKS.has(key)) continue;
    const separator = key.indexOf(":");
    if (separator < 0 || separator === key.length - 1 || !scopeRefPattern.test(key.slice(0, separator))) {
      invalid("hooks", `Invalid hook key ${JSON.stringify(key)}. Expected a key like example@1:ExampleEvent.`);
    }
  }

  const manifest = {
    name,
    ...(shortname === undefined ? {} : { shortname }),
    entry,
    provides: scopes("provides", fields.provides),
    require: scopes("require", fields.require),
    want: scopes("want", fields.want),
    hooks,
    permissions: list("permissions", fields.permissions),
    ...(config === undefined ? {} : { config }),
  } satisfies PluginManifest;

  for (const field of ["require", "want"] as const) {
    const ownScope = manifest[field].find((scope) => manifest.provides.includes(scope));
    if (ownScope) invalid(field, `Plugin already provides ${ownScope}.`);
  }

  const declaredPath = resolve(directory, entry);
  if (!isInside(directory, declaredPath)) invalid("entry", "Entry path must stay inside the plugin folder.");

  const realDirectory = await realpath(directory).catch(() => invalid("entry", "Cannot resolve the plugin folder."));
  const entryPath = await realpath(declaredPath).catch((error: NodeJS.ErrnoException) => invalid(
    "entry",
    error.code === "ENOENT" ? "Entry file is missing." : "Cannot resolve the entry path.",
  ));
  if (!isInside(realDirectory, entryPath)) invalid("entry", "Entry path must stay inside the plugin folder.");

  const entryFile = await stat(entryPath).catch(() => invalid("entry", "Cannot check the entry file."));
  if (!entryFile.isFile() || !entryExtensions.includes(extname(entryPath))) {
    invalid("entry", "Expected a .ts or .js file.");
  }
  return { manifest, entryPath };
}
