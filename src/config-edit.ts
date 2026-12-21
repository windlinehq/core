import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, renameSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ConfigPatch, ConfigPath, ConfigRecord, ConfigValue } from "@windline/sdk";
import { configSlice, configTimeLiteral, copyConfigRecord, MAX_CONFIG_BYTES, parseConfig } from "./config";
import { editConfigPath, parseConfigPath, readConfigPath } from "./config-path";
import { errorMessage } from "./errors";

type Table = Record<string, unknown>;
export type NestedEdit = { parts: ConfigPath; value: ConfigValue | undefined };

function* statements(text: string, start: number, inline = false) {
  // Skip strings as units so brackets, comments, and newlines in them stay part of the value.
  const tokens = /"""(?:\\[\s\S]|"(?!"")|[^"\\])*"{3,5}|'''(?:'(?!'')|[^'])*'{3,5}|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|[,\n[\]{}]/g;
  tokens.lastIndex = start;
  let depth = 0;
  let comment: number | undefined;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    switch (token[0]) {
      case "[": case "{": depth++; break;
      case "]": case "}": depth--; break;
      case "#": if (depth === 0) comment ??= index; break;
      case ",":
      case "\n": {
        if (depth !== 0 || inline !== (token === ",")) break;
        const end = text[index - 1] === "\r" ? index - 1 : index;
        yield { start, end, next: index + 1, comment };
        start = index + 1;
        comment = undefined;
        break;
      }
    }
  }
  if (start < text.length) yield { start, end: text.length, next: text.length, comment };
}

function readEditSource(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return { bytes: Buffer.alloc(0) };
  if (!entry.isFile()) throw new Error("Expected config.toml to be a regular file.");
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { bytes: Buffer.alloc(0) };
    if (code === "ELOOP") throw new Error("Expected config.toml to be a regular file.");
    throw error;
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile()) throw new Error("Expected config.toml to be a regular file.");
    if (info.size > MAX_CONFIG_BYTES) throw new Error("Invalid config.toml. File exceeds the 1 MiB limit.");
    return { info, bytes: readFileSync(fd) };
  } finally {
    closeSync(fd);
  }
}

function writeEdit(path: string, bytes: Buffer, previous: BigIntStats | undefined): void {
  // The temporary file also locks the final metadata check through the rename.
  const temp = join(dirname(path), ".config-edit.lock");
  let fd: number;
  try {
    fd = openSync(temp, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("config.toml is locked. Retry or check for a stale .config-edit.lock file.");
    }
    throw error;
  }
  try {
    try {
      writeFileSync(fd, bytes);
      if (previous) fchmodSync(fd, Number(previous.mode & 0o7777n));
    } finally {
      closeSync(fd);
    }
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (current?.dev !== previous?.dev || current?.ino !== previous?.ino ||
        current?.size !== previous?.size || current?.mtimeNs !== previous?.mtimeNs ||
        current?.ctimeNs !== previous?.ctimeNs) {
      throw new Error("config.toml changed during the edit. Try again.");
    }
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

function editText(text: string, plugin: string, key: string, table: Table | undefined, value?: string): string {
  const first = text.startsWith("\uFEFF") ? 1 : 0;
  const newline = text.match(/\r?\n/)?.[0] ?? "\n";
  let inTable = false;
  let insertAt = text.length;
  for (const { start, end, next, comment } of statements(text, first)) {
    const code = text.slice(start, comment ?? end);
    if (/^[ \t]*\[/.test(code)) {
      if (inTable) {
        insertAt = start;
        break;
      }
      const header = /^[ \t]*\[[ \t]*([A-Za-z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*')[ \t]*\][ \t]*$/.exec(code);
      if (header && Object.hasOwn(Bun.TOML.parse(code), plugin)) inTable = true;
    } else if (inTable) {
      const assignment = /^[ \t]*([A-Za-z0-9_-]+)[ \t]*=[ \t]*/.exec(code);
      if (assignment?.[1] !== key) continue;
      const firstBreak = text.indexOf("\n", start);
      if (firstBreak !== -1 && firstBreak < end) {
        throw new Error("Cannot edit a multiline config value.");
      }
      if (value === undefined) return text.slice(0, start) + text.slice(next);
      const valueEnd = start + code.replace(/[ \t]+$/, "").length;
      return text.slice(0, start + assignment[0].length) + value + text.slice(valueEnd);
    }
  }
  if (table !== undefined && !inTable) {
    throw new Error("Expected a direct plugin table header. Check for a dotted table, dotted key, or inline table.");
  }
  if (table !== undefined && Object.hasOwn(table, key)) {
    throw new Error("Expected a direct bare key assignment in the plugin table. Check for a quoted key, dotted key or table, or inline table.");
  }
  if (value === undefined) throw new Error("Config key is absent.");
  const separator = insertAt > first && text[insertAt - 1] !== "\n" ? newline : "";
  const header = inTable ? "" : "[" + plugin + "]" + newline;
  return text.slice(0, insertAt) + separator + header + key + " = " + value + newline + text.slice(insertAt);
}

export function editConfig(path: string, plugin: string, key: string, value?: string): void {
  if (!plugin || /[^A-Za-z0-9_-]/.test(plugin) || !key) {
    throw new Error("Plugin and key must be bare TOML keys.");
  }
  const parts = parseConfigPath(key);
  let requested: unknown;
  if (value !== undefined) {
    if (/[\r\n]/.test(value)) throw new Error("Config values must fit on one line.");
    if (Buffer.byteLength(value) > MAX_CONFIG_BYTES) throw new Error("Config value exceeds the 1 MiB limit.");
    value = value.replace(/^[ \t]+|[ \t]+$/g, "");
    const assignment = "k = " + value;
    if (statements(assignment, 0).next().value?.comment !== undefined) {
      throw new Error("Pass a TOML value without a trailing comment.");
    }
    try {
      requested = (Bun.TOML.parse(assignment) as Table).k;
    } catch (error) {
      throw new Error("Invalid TOML value. " + errorMessage(error));
    }
  }

  const { bytes, info } = readEditSource(path);
  const before = parseConfig(bytes) as Table;
  const slice: unknown = Object.getOwnPropertyDescriptor(before, plugin)?.value;
  if (slice !== undefined && (slice === null || Object.getPrototypeOf(slice) !== Object.prototype)) {
    throw new Error("Config plugin must be a top-level table.");
  }
  const table = slice as Table | undefined;
  const original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

  if (parts.length > 1) {
    const current = configSlice(before, plugin);
    const edit = { parts, value: requested as ConfigValue | undefined };
    const patch = editConfigPath(current, parts, edit.value);
    patchConfig(path, plugin, current, patch, edit);
    return;
  }

  const edited = Buffer.from(editText(original, plugin, key, table, value));
  const after = parseConfig(edited) as Table;
  const result = Object.getOwnPropertyDescriptor(after, plugin)?.value as Table | undefined;
  if (result == null || (value === undefined ? Object.hasOwn(result, key) :
    !Object.hasOwn(result, key) || !isDeepStrictEqual(result[key], requested))) {
    throw new Error("Config edit did not produce the requested value.");
  }
  // Compare the other settings without making the edited key's position significant.
  delete result[key];
  if (table) delete table[key];
  if (!Object.hasOwn(before, plugin) && Object.keys(result).length === 0) delete after[plugin];
  if (JSON.stringify(before) !== JSON.stringify(after) || !isDeepStrictEqual(before, after)) {
    throw new Error("Config edit would change other settings.");
  }
  if (!edited.equals(bytes)) writeEdit(path, edited, info);
}

function quote(value: string): string {
  return JSON.stringify(value).replaceAll("\x7f", "\\u007f");
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : quote(key);
}

// Keep each replacement self-contained so arrays and objects can replace any
// previous spelling (including nested tables) without changing sibling keys.
function inlineValue(value: ConfigValue | undefined, depth = 0): string {
  if (depth > 128) throw new Error("Config value is too deeply nested.");
  if (typeof value === "string") return quote(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number" && Number.isFinite(value)) {
    if (Object.is(value, -0)) return "-0.0";
    const text = String(value);
    return !Number.isSafeInteger(value) && /^-?\d+$/.test(text) ? text + ".0" : text;
  }
  if (Array.isArray(value)) return "[" + value.map(item => inlineValue(item, depth + 1)).join(", ") + "]";
  if (value && typeof value === "object") {
    const literal = configTimeLiteral(value);
    if (literal !== undefined) return literal;
    const fields = Object.entries(value).map(([name, field]) => tomlKey(name) + " = " + inlineValue(field, depth + 1));
    return "{ " + fields.join(", ") + " }";
  }
  throw new Error("Cannot represent this config value in TOML.");
}

// The whole document has already parsed successfully. Read just the key path
// from a table header or assignment, letting Bun decode quoted segments.
function keyPath(code: string) {
  const parts: string[] = [];
  const key = /[ \t]*([A-Za-z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*')[ \t]*([.=\]])[ \t]*/y;
  const header = /^[ \t]*\[\[?/.exec(code);
  key.lastIndex = header?.[0].length ?? 0;
  for (;;) {
    const match = key.exec(code);
    if (!match) throw new Error("Unsupported TOML key in config.toml.");
    const segment = match[1];
    parts.push(/^['"]/.test(segment) ? (Bun.TOML.parse("k=" + segment) as { k: string }).k : segment);
    if (match[2] !== ".") return { parts, header: !!header, valueStart: key.lastIndex };
  }
}

// Preserve the original spelling and TOML types of unrelated inline fields,
// including dates, which are strings in the SDK view of a config slice.
function patchInline(source: string, changes: Map<string, ConfigValue>): string {
  const body = source.slice(1, -1);
  const kept: string[] = [];
  for (const { start, end } of statements(body, 0, true)) {
    const field = body.slice(start, end);
    if (field.trim() && !changes.has(keyPath(field).parts[0])) kept.push(field.trim());
  }
  for (const [key, value] of changes) {
    if (value !== null) kept.push(tomlKey(key) + " = " + inlineValue(value));
  }
  return "{ " + kept.join(", ") + " }";
}

function canonicalPath(record: ConfigRecord, parts: readonly (string | number)[]): (string | number)[] {
  let current: unknown = record;
  return parts.map((part) => {
    let key = part;
    if (Array.isArray(current) && typeof key === "string" && /^(?:0|[1-9][0-9]*)$/.test(key)) {
      const index = Number(key);
      if (Number.isSafeInteger(index)) key = index;
    }
    if (Array.isArray(current) && typeof key === "number") current = current[key];
    else if (current !== null && typeof current === "object" && typeof key === "string") {
      current = Object.getOwnPropertyDescriptor(current, key)?.value;
    } else current = undefined;
    return key;
  });
}

function patchNestedAssignment(
  text: string,
  plugin: string,
  expected: ConfigRecord,
  desired: ConfigRecord,
  parts: readonly (string | number)[],
): string | undefined {
  const target = [plugin, ...canonicalPath(expected, parts)];
  const parent = target.slice(0, -1);
  const first = text.startsWith("\uFEFF") ? 1 : 0;
  let table: (string | number)[] = [];
  const arrayTables = new Map<string, number>();
  const arrayCounts = new Map<string, number>();
  let activeParent: (string | number)[] | undefined;
  let insertAt: number | undefined;
  let insertTable: (string | number)[] | undefined;
  let inlineAncestor = false;

  for (const { start, end, next, comment } of statements(text, first)) {
    const code = text.slice(start, comment ?? end);
    if (!code.trim()) {
      if (activeParent) insertAt = next;
      continue;
    }
    const { parts: names, header, valueStart } = keyPath(code);
    if (header) {
      if (activeParent) {
        insertAt = start;
        insertTable = activeParent;
      }
      const array = /^[ \t]*\[\[/.test(code);
      let resolved = [...names];
      if (!array) {
        for (let length = names.length - 1; length > 0; length--) {
          const prefix = names.slice(0, length);
          const index = arrayTables.get(JSON.stringify(prefix));
          if (index !== undefined) {
            resolved = [...prefix, String(index), ...names.slice(length)];
            break;
          }
        }
      }
      if (array) {
        const id = JSON.stringify(names);
        const index = arrayCounts.get(id) ?? 0;
        arrayCounts.set(id, index + 1);
        arrayTables.set(id, index);
        resolved = [...names.slice(0, -1), names.at(-1)!, String(index)];
      }
      table = resolved;
      if (table[0] === plugin && table.length <= parent.length &&
          table.every((part, index) => String(part) === String(parent[index]))) {
        activeParent = table;
        insertAt = next;
        insertTable = table;
      } else activeParent = undefined;
      continue;
    }

    if (activeParent) insertAt = next;
    const full = [...table, ...names];
    if (full.length < target.length && full.every((part, index) => String(part) === String(target[index])) &&
        /^[\[{]/.test(code.slice(valueStart).trimStart())) inlineAncestor = true;
    if (full.length !== target.length || full.some((part, index) => String(part) !== String(target[index]))) continue;
    const replacement = readConfigPath(desired, parts);
    const valueEnd = start + code.replace(/[ \t]+$/, "").length;
    if (replacement === undefined) {
      // A dotted assignment may be the only declaration of its parent.
      // Keep that empty map just as we would keep a standalone table header.
      const remaining = readConfigPath(desired, parts.slice(0, -1));
      if (names.length > 1 && remaining && typeof remaining === "object" && !Object.keys(remaining).length) {
        const key = names.slice(0, -1).map(tomlKey).join(".");
        return text.slice(0, start) + code.match(/^[ \t]*/)![0] + key + " = {}" + text.slice(valueEnd);
      }
      return text.slice(0, start) + text.slice(next);
    }
    return text.slice(0, start + valueStart) + inlineValue(replacement) + text.slice(valueEnd);
  }

  const replacement = readConfigPath(desired, parts);
  const relativeParts = insertTable ? target.slice(insertTable.length) : [];
  if (replacement !== undefined && !inlineAncestor && insertAt !== undefined && insertTable &&
      !relativeParts.some(part => typeof part === "number")) {
    const relative = relativeParts.map(part => tomlKey(String(part))).join(".");
    const newline = text.match(/\r?\n/)?.[0] ?? "\n";
    const separator = insertAt > first && text[insertAt - 1] !== "\n" ? newline : "";
    return text.slice(0, insertAt) + separator + relative + " = " + inlineValue(replacement) + newline + text.slice(insertAt);
  }
  return undefined;
}

function patchText(
  text: string,
  plugin: string,
  changes: Map<string, ConfigValue>,
  parts?: readonly (string | number)[],
  expected?: ConfigRecord,
  desired?: ConfigRecord,
): string {
  if (parts && expected && desired) {
    const surgical = patchNestedAssignment(text, plugin, expected, desired, parts);
    if (surgical !== undefined) return surgical;
  }
  const newline = text.match(/\r?\n/)?.[0] ?? "\n";
  const first = text.startsWith("\uFEFF") ? 1 : 0;
  const output = [text.slice(0, first)];
  const pending = new Map(changes);
  let table: string[] = [];
  let insertAt: number | undefined;
  let dotted = false;
  for (const { start, end, next, comment } of statements(text, first)) {
    const code = text.slice(start, comment ?? end);
    const line = text.slice(start, next);
    if (!code.trim()) {
      output.push(line);
      continue;
    }
    const { parts, header, valueStart } = keyPath(code);
    if (header) table = parts;
    const path = header ? table : [...table, ...parts];
    if (path[0] !== plugin) {
      output.push(line);
      continue;
    }
    if (!header && table.length === 0 && path.length === 1) {
      // An inline plugin table cannot be reopened to add a sibling.
      const edited = patchInline(code.slice(valueStart).trimEnd(), changes);
      output.push(code.slice(0, valueStart) + edited + text.slice(start + code.trimEnd().length, next));
      pending.clear();
      continue;
    }
    if (path.length < 2 || !changes.has(path[1])) {
      output.push(line);
    } else if (!header && path.length === 2 && changes.get(path[1]) !== null) {
      output.push(code.slice(0, valueStart) + inlineValue(changes.get(path[1])) + text.slice(start + code.trimEnd().length, next));
      pending.delete(path[1]);
    } else if (comment !== undefined) {
      // Preserve comments on removed table headers and nested statements.
      output.push(text.slice(comment, next));
    }
    if (table.length <= 1) {
      dotted = !table.length;
      insertAt = output.length;
    }
  }

  const additions: string[] = [];
  for (const [key, value] of pending) {
    if (value !== null) additions.push((dotted ? tomlKey(plugin) + "." : "") + tomlKey(key) + " = " + inlineValue(value));
  }
  if (additions.length) {
    if (insertAt === undefined) additions.unshift("[" + tomlKey(plugin) + "]");
    const index = insertAt ?? output.length;
    const separator = index > 1 && !output[index - 1].endsWith("\n") ? newline : "";
    output.splice(index, 0, separator + additions.join(newline) + newline);
  }
  return output.join("");
}

/** Commit a complete client patch in a single atomic replacement. The caller
 * validates the candidate against its schema and plugin before calling this. */
export function patchConfig(
  path: string,
  plugin: string,
  expected: ConfigRecord,
  patch: ConfigPatch,
  edit?: NestedEdit,
): void {
  const { bytes, info } = readEditSource(path);
  const before = parseConfig(bytes) as Table;
  const current = configSlice(before, plugin);
  const compare = { skipPrototype: true };
  if (!isDeepStrictEqual(current, expected, compare)) throw new Error("config.toml changed. Refresh before saving.");
  if (Object.hasOwn(before, plugin) && Object.getPrototypeOf(before[plugin]) !== Object.prototype) {
    throw new Error("Config plugin must be a top-level table.");
  }

  const desired = Object.assign(Object.create(null), current);
  const changes = new Map<string, ConfigValue>();
  for (const [key, value] of Object.entries(patch)) {
    if (value === null ? !Object.hasOwn(current, key) : isDeepStrictEqual(current[key], value, compare)) continue;
    if (value === null) delete desired[key];
    else desired[key] = value;
    changes.set(key, value);
  }
  if (!changes.size) return;

  // SDK snapshots expose dates as strings. Render from the parsed TOML so
  // replacing an inline table or array keeps untouched date literals typed.
  if (edit) {
    const raw = Object.getOwnPropertyDescriptor(before, plugin)?.value ?? Object.create(null);
    const rendered = editConfigPath(raw, edit.parts, edit.value);
    for (const [key, value] of Object.entries(rendered)) changes.set(key, value);
  }
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const edited = Buffer.from(patchText(text, plugin, changes, edit?.parts, current, desired));
  const after = parseConfig(edited) as Table;
  if (!isDeepStrictEqual(configSlice(after, plugin), edit ? copyConfigRecord(desired) : desired, compare)) {
    throw new Error("Config edit did not produce the requested values.");
  }
  delete before[plugin];
  delete after[plugin];
  if (!isDeepStrictEqual(before, after) || JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error("Config edit would change another plugin.");
  }
  writeEdit(path, edited, info);
}
