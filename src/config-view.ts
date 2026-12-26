import type { ConfigRecord, JsonSchema } from "@windline/sdk";
import { copyConfigRecord } from "./config";

type SchemaObject = Record<string, unknown>;

const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectIsFrozen = Object.isFrozen;
const objectKeys = Object.keys;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const objectCreate = Object.create;
const objectPrototype = Object.prototype;
const editableKeysCache = new WeakMap<object, { editable?: readonly string[]; contextual?: readonly string[] }>();
const deeplyFrozenSchemas = new WeakSet<object>();

function object(value: unknown): SchemaObject | undefined {
  if (value === null || typeof value !== "object" || arrayIsArray(value)) return;
  const prototype = objectGetPrototypeOf(value);
  if (prototype !== objectPrototype && prototype !== null) return;
  return value as SchemaObject;
}

function field(value: unknown, key: string): unknown {
  return value == null ? undefined : objectGetOwnPropertyDescriptor(value as object, key)?.value;
}

function propertySchemas(schema: JsonSchema): SchemaObject | undefined {
  return object(field(schema, "properties"));
}

function windlineMetadata(schema: unknown): SchemaObject | undefined {
  return object(field(schema, "x-windline"));
}

function isDeeplyFrozen(value: unknown, seen: Set<object>): boolean {
  if (value === null || typeof value !== "object") return true;
  if (seen.has(value)) return true;
  if (!objectIsFrozen(value)) return false;
  seen.add(value);
  const keys = reflectOwnKeys(value);
  for (let i = 0; i < keys.length; i++) {
    const descriptor = objectGetOwnPropertyDescriptor(value, keys[i]);
    if (!descriptor || !Object.hasOwn(descriptor, "value") || !isDeeplyFrozen(descriptor.value, seen)) return false;
  }
  return true;
}

// Match credential fields, without hiding token budgets or secret reference pickers.
const sensitiveNames = /^(?:password|passwd|secret|credentials?|token|authorization)$|(?:password|passwd|api[-_]?key|private[-_]?key|client[-_]?secret|(?:access|auth|refresh|bearer|session)[-_]?token)$/i;

function isSensitiveSchema(root: JsonSchema, value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);

  if (arrayIsArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (isSensitiveSchema(root, value[i], seen)) return true;
    }
    return false;
  }

  const node = object(value);
  if (!node) return true;
  if (node.writeOnly === true || node.readOnly === true) return true;
  if (typeof node.format === "string" && /^(?:password|secret|token|credential)$/i.test(node.format)) return true;

  const ref = node.$ref;
  if (typeof ref === "string") {
    const match = /^#\/(?:\$defs|definitions)\/([^/]+)$/.exec(ref);
    if (!match) return true;
    const section = ref.startsWith("#/$defs/") ? "$defs" : "definitions";
    const defs = object(field(root, section));
    const name = match[1].replace(/~1/g, "/").replace(/~0/g, "~");
    const definition = defs && field(defs, name);
    if (definition === undefined || isSensitiveSchema(root, definition, seen)) return true;
  }

  for (const key of objectKeys(node)) {
    if (key === "$ref") continue;
    const child = field(node, key);
    if (key === "properties" || key === "patternProperties" || key === "$defs" || key === "definitions") {
      const entries = object(child);
      if (!entries) return true;
      for (const name of objectKeys(entries)) {
        if (sensitiveNames.test(name) || isSensitiveSchema(root, field(entries, name), seen)) return true;
      }
    } else if (isSensitiveSchema(root, child, seen)) {
      return true;
    }
  }
  return false;
}

export function editableConfigKeys(schema: JsonSchema | undefined, contextualOnly = false): string[] {
  if (schema === undefined) return [];
  let cached: { editable?: readonly string[]; contextual?: readonly string[] } | undefined;
  const cacheable = typeof schema === "object" && schema !== null &&
    (deeplyFrozenSchemas.has(schema as object) || isDeeplyFrozen(schema, new Set()));
  if (cacheable) {
    deeplyFrozenSchemas.add(schema as object);
    cached = editableKeysCache.get(schema as object);
    const value = contextualOnly ? cached?.contextual : cached?.editable;
    if (value) return [...value];
  }
  const properties = propertySchemas(schema);
  if (!properties) return [];
  const result = objectKeys(properties).filter((key) => {
    const property = field(properties, key);
    const metadata = windlineMetadata(property);
    return metadata?.editable === true && (!contextualOnly || (metadata.live === true && metadata.contextual === true)) &&
      !sensitiveNames.test(key) &&
      !isSensitiveSchema(schema, property);
  });
  if (deeplyFrozenSchemas.has(schema as object)) {
    const entry = cached ?? {};
    if (contextualOnly) entry.contextual = Object.freeze([...result]);
    else entry.editable = Object.freeze([...result]);
    editableKeysCache.set(schema as object, entry);
  }
  return result;
}

export function configKeyIsLive(schema: JsonSchema | undefined, key: string): boolean {
  if (schema === undefined) return false;
  const properties = propertySchemas(schema);
  const property = properties && field(properties, key);
  return windlineMetadata(property)?.live === true;
}

export function configKeyAllowsSetup(schema: JsonSchema | undefined, key: string): boolean {
  if (schema === undefined) return false;
  const properties = propertySchemas(schema);
  const property = properties && field(properties, key);
  return field(windlineMetadata(property), "setup") === true;
}

function referencedDefinitionNames(value: unknown, names: Set<string>, seen = new Set<object>()): boolean {
  if (value === null || typeof value !== "object") return true;
  if (seen.has(value)) return true;
  seen.add(value);
  if (arrayIsArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!referencedDefinitionNames(value[i], names, seen)) return false;
    }
    return true;
  }
  const node = object(value);
  if (!node) return false;
  if (typeof node.$ref === "string") {
    const match = /^#\/(\$defs|definitions)\/([^/]+)(?:\/.*)?$/.exec(node.$ref);
    if (!match) return false;
    const section = match[1];
    const name = match[2].replace(/~1/g, "/").replace(/~0/g, "~");
    names.add(`${section}/${name}`);
  }
  for (const key of objectKeys(node)) {
    if (key !== "$ref" && !referencedDefinitionNames(field(node, key), names, seen)) return false;
  }
  return true;
}

function copySchemaValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (arrayIsArray(value)) return value.map(copySchemaValue);
  const source = object(value);
  if (!source) throw new Error("Invalid config schema.");
  const copy = objectCreate(null) as SchemaObject;
  for (const key of objectKeys(source)) copy[key] = copySchemaValue(field(source, key));
  return copy;
}

function copyDefinitionSection(root: JsonSchema, section: "$defs" | "definitions", needed: Set<string>): SchemaObject | undefined {
  const definitions = object(field(root, section));
  if (!definitions) return;
  const result = objectCreate(null) as SchemaObject;
  for (const name of objectKeys(definitions)) {
    if (needed.has(`${section}/${name}`)) result[name] = copySchemaValue(field(definitions, name));
  }
  return objectKeys(result).length ? result : undefined;
}

/** Returns only safe, explicitly editable top-level properties and their referenced definitions. */
export function publicEditableConfigSchema(schema: JsonSchema | undefined): JsonSchema {
  const result = objectCreate(null) as SchemaObject;
  if (schema === undefined) {
    result.type = "object";
    result.properties = objectCreate(null);
    return copyConfigRecord(result) as JsonSchema;
  }

  for (const key of ["$schema", "title", "description"] as const) {
    const value = field(schema, key);
    if (typeof value === "string") result[key] = value;
  }
  result.type = "object";
  const properties = objectCreate(null) as SchemaObject;
  const allowed = new Set(editableConfigKeys(schema));
  const sourceProperties = propertySchemas(schema);
  if (sourceProperties) {
    for (const key of objectKeys(sourceProperties)) {
      if (allowed.has(key)) properties[key] = copySchemaValue(field(sourceProperties, key));
    }
  }
  result.properties = properties;

  const required = field(schema, "required");
  if (arrayIsArray(required)) {
    const filtered = required.filter((key): key is string => typeof key === "string" && allowed.has(key));
    if (filtered.length) result.required = filtered;
  }

  const additionalProperties = field(schema, "additionalProperties");
  if (additionalProperties === false) result.additionalProperties = false;

  const needed = new Set<string>();
  if (sourceProperties) {
    for (const key of allowed) {
      if (!referencedDefinitionNames(field(sourceProperties, key), needed)) continue;
    }
  }
  let changed = true;
  const processed = new Set<string>();
  while (changed) {
    changed = false;
    for (const entry of [...needed]) {
      if (processed.has(entry)) continue;
      processed.add(entry);
      const slash = entry.indexOf("/");
      const section = entry.slice(0, slash) as "$defs" | "definitions";
      const name = entry.slice(slash + 1);
      const definitions = object(field(schema, section));
      const definition = definitions && field(definitions, name);
      const before = needed.size;
      if (definition !== undefined) referencedDefinitionNames(definition, needed);
      if (needed.size > before) changed = true;
    }
  }

  for (const section of ["$defs", "definitions"] as const) {
    const copy = copyDefinitionSection(schema, section, needed);
    if (copy) result[section] = copy;
  }
  return copyConfigRecord(result) as JsonSchema;
}

export function editableConfigValues(schema: JsonSchema | undefined, values: ConfigRecord): ConfigRecord {
  const result = objectCreate(null) as Record<string, unknown>;
  const allowed = new Set(editableConfigKeys(schema));
  for (const key of Object.keys(values)) {
    if (allowed.has(key)) result[key] = values[key];
  }
  return copyConfigRecord(result);
}

export function editableConfigPatch(schema: JsonSchema | undefined, patch: ConfigRecord): ConfigRecord {
  const result = objectCreate(null) as Record<string, unknown>;
  const allowed = new Set(editableConfigKeys(schema));
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) throw new Error(`Config field ${JSON.stringify(key)} is not editable.`);
    result[key] = patch[key];
  }
  return copyConfigRecord(result);
}

/** Contextual fields must also pass the normal public schema and live checks. */
export function checkContextFields(schema: JsonSchema | undefined, patch: ConfigRecord): void {
  const editable = new Set(editableConfigKeys(schema, true));
  for (const key of objectKeys(patch)) {
    if (!editable.has(key)) {
      throw new Error(`Config field ${JSON.stringify(key)} does not allow contextual overrides.`);
    }
  }
}
