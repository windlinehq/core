import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import type { ConfigRecord } from "@windline/sdk";
import { errorMessage } from "./errors";

const arrayIsArray = Array.isArray;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectKeys = Object.keys;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const NativeError = Error;
const NativeTypeError = TypeError;
const parseToml = Bun.TOML.parse;
export const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_CONFIG_DEPTH = 128;

type TemporalConstructor = { prototype: { toString(): string } };
const temporal = (globalThis as typeof globalThis & {
  Temporal?: Record<"Instant" | "PlainDateTime" | "PlainDate" | "PlainTime", TemporalConstructor>;
}).Temporal;
const timeFormats = temporal
  ? [temporal.Instant, temporal.PlainDateTime, temporal.PlainDate, temporal.PlainTime]
    .map(({ prototype }) => ({ prototype, format: prototype.toString }))
  : [];

export async function readConfig(home: string): Promise<object> {
  const path = join(home, "config.toml");
  let file: Awaited<ReturnType<typeof open>>;
  try {
    const entry = await lstat(path);
    if (!entry.isFile()) throw new NativeError("Expected config.toml to be a regular file.");
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof NativeError && error.message === "Expected config.toml to be a regular file.") throw error;
    throw new NativeError(`Cannot read config.toml. ${errorMessage(error)}`);
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new NativeError("Expected config.toml to be a regular file.");
    if (info.size > MAX_CONFIG_BYTES) throw new NativeError("Invalid config.toml. File exceeds the 1 MiB limit.");
    return parseConfig(await file.readFile());
  } catch (error) {
    if (error instanceof NativeError && error.message.startsWith("Invalid config.toml.")) throw error;
    if (error instanceof NativeError && error.message === "Expected config.toml to be a regular file.") throw error;
    throw new NativeError(`Cannot read config.toml. ${errorMessage(error)}`);
  } finally {
    await file.close();
  }
}

export function parseConfig(bytes: Buffer): object {
  if (bytes.byteLength > MAX_CONFIG_BYTES) {
    throw new NativeError("Invalid config.toml. File exceeds the 1 MiB limit.");
  }
  try {
    const config = parseToml(bytes);
    assertConfigDepth(config);
    return config;
  } catch (error) {
    throw new NativeError(`Invalid config.toml. ${errorMessage(error)}`);
  }
}

function assertConfigDepth(config: object): void {
  const pending: { value: unknown; depth: number }[] = [{ value: config, depth: 0 }];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const value = current.value;
    if (value === null || typeof value !== "object") continue;

    const array = arrayIsArray(value);
    if (!array) {
      const prototype = objectGetPrototypeOf(value);
      if (prototype !== objectPrototype && prototype !== null) continue;
    }

    const depth = current.depth + 1;
    if (depth > MAX_CONFIG_DEPTH) {
      throw new NativeError(`Config nesting exceeds the ${MAX_CONFIG_DEPTH}-level limit.`);
    }
    const keys = objectKeys(value);
    for (let index = 0; index < keys.length; index++) {
      const field = objectGetOwnPropertyDescriptor(value, keys[index])!.value;
      pending.push({ value: field, depth });
    }
  }
}

export function configTimeLiteral(value: object): string | undefined {
  const prototype = objectGetPrototypeOf(value);
  for (let i = 0; i < timeFormats.length; i++) {
    const time = timeFormats[i];
    if (time.prototype === prototype) return reflectApply(time.format, value, []);
  }
}

function copyValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;

  const array = arrayIsArray(value);
  if (!array) {
    const prototype = objectGetPrototypeOf(value);
    if (prototype !== objectPrototype && prototype !== null) {
      const literal = configTimeLiteral(value);
      if (literal !== undefined) return literal;
      throw new NativeTypeError("Unsupported config value.");
    }
  }

  const copy: object = array ? [] : objectCreate(null);
  const keys = objectKeys(value);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const field: unknown = objectGetOwnPropertyDescriptor(value, key)!.value;
    const property = { __proto__: null, value: copyValue(field), enumerable: true };
    objectDefineProperty(copy, key, property);
  }
  return objectFreeze(copy);
}

export function copyConfigRecord(value: object): ConfigRecord {
  return copyValue(value) as ConfigRecord;
}

export function findConfigSlice(config: object, name: string): ConfigRecord | undefined {
  const value: unknown = objectGetOwnPropertyDescriptor(config, name)?.value;
  if (value !== null && typeof value === "object" && objectGetPrototypeOf(value) === objectPrototype) {
    return copyConfigRecord(value);
  }
}

export function configSlice(config: object, name: string): ConfigRecord {
  return findConfigSlice(config, name) ?? objectFreeze(objectCreate(null));
}
