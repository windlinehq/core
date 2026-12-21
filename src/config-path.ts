import type { ConfigPatch, ConfigPath, ConfigRecord, ConfigValue } from "@windline/sdk";
import { MAX_CONFIG_BYTES } from "./config";

const indexPattern = /^(?:0|[1-9][0-9]*)$/;

// Keep bare digit strings intact: a Discord snowflake is a map key, and can
// exceed Number.MAX_SAFE_INTEGER. Only brackets explicitly create arrays.
export function parseConfigPath(key: string): ConfigPath {
  const tokens = /(?:^|\.)([A-Za-z0-9_-]+|\*)|\[(0|[1-9][0-9]*)\]/y;
  if (!/^[A-Za-z0-9_-]/.test(key)) throw new Error("Paths must start with bare TOML keys.");
  const path: (string | number)[] = [];
  while (tokens.lastIndex < key.length) {
    const token = tokens.exec(key);
    if (!token) throw new Error("Use bare TOML keys separated by dots and zero-based array indices.");
    path.push(token[1] ?? Number(token[2]));
    if (path.length > 128) throw new Error("Config path is too deep.");
  }
  return snapshotPath(path);
}

// Copy before waiting for the config queue. Do not invoke plugin getters.
export function snapshotPath(path: ConfigPath): ConfigPath {
  if (!Array.isArray(path) || !path.length || path.length > 128) throw new Error("Invalid config path.");
  const parts: (string | number)[] = [];
  let bytes = 0;
  for (let i = 0; i < path.length; i++) {
    const key = Object.getOwnPropertyDescriptor(path, String(i))?.value;
    if (typeof key === "string" && key.length) {
      bytes += Buffer.byteLength(key);
      if (bytes > MAX_CONFIG_BYTES) throw new Error("Config path exceeds the 1 MiB limit.");
    } else if (i === 0 || !Number.isSafeInteger(key) || key < 0) {
      throw new Error("Expected a config key or non-negative array index.");
    }
    parts.push(key);
  }
  return parts;
}

function indexOfKey(key: string | number): number {
  if (typeof key === "number") return key;
  if (!indexPattern.test(key) || !Number.isSafeInteger(Number(key))) throw new Error("Invalid array index.");
  return Number(key);
}

export function readConfigPath(record: ConfigRecord, path: ConfigPath): ConfigValue | undefined {
  let current: ConfigValue | undefined = record;
  for (const key of path) {
    if (!current || typeof current !== "object") return;
    if (Array.isArray(current)) indexOfKey(key);
    else if (typeof key !== "string") return;
    current = Object.getOwnPropertyDescriptor(current, key)?.value;
  }
  return current;
}

// Copy only the changed branch. Core validates and commits the resulting
// top-level patch against the same stored slice used to construct it.
export function editConfigPath(
  record: ConfigRecord, path: ConfigPath, value: ConfigValue | undefined, ifAbsent = false,
): ConfigPatch {
  const root = path[0];
  if (typeof root !== "string" || !root || path.length > 128) throw new Error("Invalid config path.");
  if (value === null) throw new Error("Use unset to remove a config key.");
  const existing = readConfigPath(record, path);
  if (ifAbsent && existing !== undefined) return {};
  if (value === undefined && existing === undefined) throw new Error("Config key is absent.");

  function replace(current: ConfigValue | undefined, depth: number): ConfigValue | undefined {
    if (depth === path.length) return value;
    const key = path[depth];
    if (current === undefined) current = typeof key === "number" ? [] : {};
    if (!current || typeof current !== "object") throw new Error("Cannot descend into a scalar config value.");
    if (Array.isArray(current)) {
      const index = indexOfKey(key);
      if (index > current.length) throw new Error("Cannot leave gaps in a config array.");
      const items = current.slice();
      const child = replace(items[index], depth + 1);
      if (child === undefined) items.splice(index, 1);
      else items[index] = child;
      return items;
    }
    if (typeof key !== "string") throw new Error("Expected a config array.");
    const fields = Object.assign(Object.create(null), current);
    const child = replace(fields[key], depth + 1);
    if (child === undefined) delete fields[key];
    else fields[key] = child;
    return fields;
  }

  return { [root]: replace(Object.getOwnPropertyDescriptor(record, root)?.value, 1) ?? null };
}
