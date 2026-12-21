import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import type { CoreEventKey, IconData, PluginManifest, ScopeRef } from "@windline/sdk";
import { pluginDataDir } from "./home";

const iconTypes = new Map<string, IconData["mimeType"]>([
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);
const maxIconBytes = 65_536;

const scopeRefPattern = /^[a-z][a-z0-9-]*@[1-9][0-9]*$/;
const pluginShortnamePattern = /^[a-z][a-z0-9-]*$/;
const reservedPluginShortnames: ReadonlySet<string> = new Set(["list", "install", "run"]);
export const pluginStagingPrefix = ".install-";
// The updater imports this module before it can rebuild the workspace SDK.
export const CORE_LIFECYCLE_HOOKS: ReadonlySet<string> = new Set([
  "core:PluginKIA",
  "core:PluginMIA",
  "core:PluginUnloaded",
  "core:PluginPreLoad",
  "core:PluginLoaded",
  "core:PluginPostLoad",
] satisfies CoreEventKey[]);

export function isInside(directory: string, path: string): boolean {
  const fromDirectory = relative(directory, path);
  return fromDirectory !== "" && fromDirectory !== ".." &&
    !fromDirectory.startsWith(`..${sep}`) && !isAbsolute(fromDirectory);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function freezeSchema(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeSchema(child);
  Object.freeze(value);
}

export async function isPluginTarget(home: string, directory: string): Promise<boolean> {
  const data = join(await realpath(home), "data");
  return directory !== data && !isInside(data, directory) && (await stat(directory)).isDirectory();
}

export async function listPluginFolders(home: string, { includeLinks = true } = {}): Promise<string[]> {
  const plugins = join(home, "plugins");
  const entries = await readdir(plugins, { withFileTypes: true });
  const folders: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(pluginStagingPrefix)) continue;
    if (entry.isDirectory()) folders.push(entry.name);
    else if (includeLinks && entry.isSymbolicLink()) {
      const target = await realpath(join(plugins, entry.name)).catch(() => undefined);
      if (target && await isPluginTarget(home, target)) folders.push(entry.name);
    }
  }
  return folders.sort();
}

export function readPluginManifest(home: string, folder: string) {
  return readManifest(home, resolve(home, "plugins", folder), folder);
}

export function readInstallManifest(home: string, directory: string) {
  return readManifest(home, directory);
}

async function readManifest(home: string, directory: string, installedName?: string) {
  const folder = installedName ?? basename(directory);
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
  if (installedName !== undefined) checkName(folder);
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

  const allowed = ["name", "shortname", "displayName", "icon", "entry", "provides", "require", "want", "hooks", "permissions", "config"];
  for (const field of Object.keys(fields)) {
    if (!allowed.includes(field)) invalid(field, "Unknown field.");
  }

  const { name, shortname, displayName, entry, config } = fields;
  const entryExtensions = [".ts", ".js"];
  if (typeof name !== "string") invalid("name", "Expected a string.");
  if (installedName !== undefined && name !== installedName) invalid("name", "Must match the plugin folder name.");
  if (installedName === undefined) checkName(name);
  if (shortname !== undefined) {
    if (typeof shortname !== "string") invalid("shortname", "Expected a string.");
    if (!pluginShortnamePattern.test(shortname)) {
      invalid("shortname", "Expected a lowercase CLI identifier starting with a letter and containing only lowercase letters, digits, or hyphens.");
    }
    if (reservedPluginShortnames.has(shortname)) invalid("shortname", "Reserved shortname.");
  }
  if (displayName !== undefined && (typeof displayName !== "string" || !displayName.trim() || displayName.length > 160)) {
    invalid("displayName", "Expected a non-empty string of at most 160 characters.");
  }
  let icon: PluginManifest["icon"];
  if (typeof fields.icon === "string") icon = fields.icon;
  else if (fields.icon !== undefined) {
    const value = fields.icon;
    if (!isObject(value) || typeof value.path !== "string" ||
        Object.keys(value).some(key => key !== "path" && key !== "monochrome") ||
        (value.monochrome !== undefined && typeof value.monochrome !== "boolean")) {
      invalid("icon", "Expected a path or an object with path and optional monochrome flag.");
    }
    icon = { path: value.path, ...(value.monochrome === undefined ? {} : { monochrome: value.monochrome }) };
  }
  if (typeof entry !== "string" || win32.parse(entry).root || !entryExtensions.includes(extname(entry))) {
    invalid("entry", "Expected a relative path to a .ts or .js file.");
  }
  if (config !== undefined && !isObject(config)) invalid("config", "Expected a JSON object.");
  if (config !== undefined) freezeSchema(config);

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
    ...(displayName === undefined ? {} : { displayName }),
    ...(icon === undefined ? {} : { icon }),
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
  if (icon === undefined) return { manifest, entryPath };

  const sourcePath = typeof icon === "string" ? icon : icon.path;
  const mimeType = iconTypes.get(extname(sourcePath).toLowerCase());
  if (!mimeType || win32.parse(sourcePath).root || /[:\\\0]/.test(sourcePath)) {
    invalid("icon", "Expected a relative path to an SVG, PNG or WebP image.");
  }
  const declaredIcon = resolve(directory, sourcePath);
  if (!isInside(directory, declaredIcon)) invalid("icon", "Icon must stay inside the plugin folder.");
  const iconPath = await realpath(declaredIcon).catch(() => invalid("icon", "Cannot resolve the icon file."));
  if (!isInside(realDirectory, iconPath)) invalid("icon", "Icon must stay inside the plugin folder.");
  const fileInfo = await stat(iconPath).catch(() => invalid("icon", "Cannot check the icon file."));
  if (!fileInfo.isFile() || fileInfo.size === 0 || fileInfo.size > maxIconBytes ||
      iconTypes.get(extname(iconPath).toLowerCase()) !== mimeType) {
    invalid("icon", "Expected a non-empty image file of the declared type up to 64 KiB.");
  }
  const bytes = await readFile(iconPath).catch(() => invalid("icon", "Cannot read the icon file."));
  if (bytes.length > maxIconBytes) invalid("icon", "Icon exceeds 64 KiB.");
  const image = Object.freeze({
    mimeType,
    data: bytes.toString("base64"),
    monochrome: typeof icon !== "string" && icon.monochrome === true,
  });
  return { manifest, entryPath, icon: image };
}
