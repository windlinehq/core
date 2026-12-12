import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, renameSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MAX_CONFIG_BYTES, parseConfig } from "./config";
import { errorMessage } from "./errors";

type Table = Record<string, unknown>;

function* statements(text: string, start: number) {
  // Skip strings as units so brackets, comments, and newlines in them stay part of the value.
  const tokens = /"""(?:\\[\s\S]|"(?!"")|[^"\\])*"{3,5}|'''(?:'(?!'')|[^'])*'{3,5}|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|[\n[\]{}]/g;
  tokens.lastIndex = start;
  let depth = 0;
  let comment: number | undefined;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    switch (token[0]) {
      case "[": case "{": depth++; break;
      case "]": case "}": depth--; break;
      case "#": comment ??= index; break;
      case "\n": {
        if (depth !== 0) break;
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
  if (!plugin || !key || /[^A-Za-z0-9_-]/.test(plugin + key)) {
    throw new Error("Plugin and key must be bare TOML keys.");
  }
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
