import type { SettingInput, SettingsItem, ValueSpec } from "./scopes/settings.js";

export type SettingValueResult = "INVALID" | "DISABLED" | undefined;

const tones = new Set(["neutral", "info", "success", "warning", "danger"]);
const settingTypes = new Set([
  "text",
  "multiline",
  "boolean",
  "number",
  "select",
  "multiselect",
  "path",
  "duration",
  "date",
  "time",
  "datetime",
  "list",
  "object",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isJsonSafe(value: unknown, seen = new Set<object>(), allowUndefined = false): boolean {
  if (value === undefined) return allowUndefined;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);

  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length > 0) return false;
    const keys = Object.keys(value);
    if (keys.length !== value.length || Object.getOwnPropertyNames(value).length !== value.length + 1) return false;
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor?.enumerable || !("value" in descriptor) || !isJsonSafe(descriptor.value, seen, allowUndefined)) return false;
    }
    seen.delete(value);
    return true;
  }

  if (!isRecord(value) || Object.getOwnPropertySymbols(value).length > 0) return false;
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor) || !isJsonSafe(descriptor.value, seen, allowUndefined)) return false;
  }
  const safe = Object.getOwnPropertyNames(value).length === Object.keys(value).length;
  seen.delete(value);
  return safe;
}

function fail(path: string, reason: string): never {
  throw new TypeError(`Invalid settings item at ${path}: ${reason}`);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function assertOptionalString(item: Record<string, unknown>, key: string, path: string): void {
  if (key in item && typeof item[key] !== "string") fail(path, `${key} must be a string`);
}

function assertAvailability(item: Record<string, unknown>, path: string): void {
  if ("disabled" in item && typeof item.disabled !== "boolean") fail(path, "disabled must be a boolean");
  assertOptionalString(item, "disabledReason", path);
  if (item.disabled === true && !isNonEmptyString(item.disabledReason)) {
    fail(path, "disabled items need a disabledReason");
  }
}

function validCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1]!;
}

function isDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match !== null && validCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

function isTime(value: string): boolean {
  const match = /^(\d{2}):(\d{2}):(\d{2})$/.exec(value);
  if (!match) return false;
  const [hours, minutes, seconds] = match.slice(1).map(Number);
  return hours! <= 23 && minutes! <= 59 && seconds! <= 59;
}

function isDateTime(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!match) return false;
  const [, year, month, day, hours, minutes, seconds, zone, offsetHours, offsetMinutes] = match;
  if (!validCalendarDate(Number(year), Number(month), Number(day))) return false;
  if (Number(hours) > 23 || Number(minutes) > 59 || Number(seconds) > 59) return false;
  return zone === "Z" || (Number(offsetHours) <= 23 && Number(offsetMinutes) <= 59);
}

type ValidationMode = "set" | "snapshot";

function validateValue(spec: ValueSpec, value: unknown, mode: ValidationMode, depth = 0): boolean | "DISABLED" {
  if (depth > 64) return false;
  switch (spec.type) {
    case "text":
    case "multiline":
    case "path": {
      if (typeof value !== "string") return false;
      const length = Array.from(value).length;
      if ((spec.type === "text" || spec.type === "multiline") &&
        ((spec.minLength !== undefined && length < spec.minLength) ||
          (spec.maxLength !== undefined && length > spec.maxLength))) return false;
      return true;
    }
    case "boolean":
      return typeof value === "boolean";
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return false;
      if (spec.min !== undefined && value < spec.min) return false;
      if (spec.max !== undefined && value > spec.max) return false;
      if (spec.step !== undefined) {
        const origin = spec.min ?? 0;
        const steps = (value - origin) / spec.step;
        if (Math.abs(steps - Math.round(steps)) > Number.EPSILON * 4 * Math.max(1, Math.abs(steps))) return false;
      }
      return true;
    }
    case "select":
    case "multiselect": {
      if (spec.type === "select" && typeof value !== "string") return false;
      if (spec.type === "multiselect" && !Array.isArray(value)) return false;
      const values: unknown[] = spec.type === "select" ? [value] : value as unknown[];
      if (spec.type === "multiselect" && values.some((entry) => typeof entry !== "string")) return false;
      const selected = values;
      if (spec.type === "multiselect" && new Set(selected).size !== selected.length) return false;
      for (const entry of selected) {
        const option = spec.options.find((candidate) => candidate.value === entry);
        if (!option) {
          if (mode === "snapshot") continue;
          return false;
        }
        if (option.disabled === true && mode === "set") return "DISABLED";
      }
      return true;
    }
    case "duration":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 &&
        (spec.minMs === undefined || value >= spec.minMs) &&
        (spec.maxMs === undefined || value <= spec.maxMs);
    case "date":
      return typeof value === "string" && isDate(value);
    case "time":
      return typeof value === "string" && isTime(value);
    case "datetime":
      return typeof value === "string" && isDateTime(value);
    case "list": {
      if (!Array.isArray(value)) return false;
      if (spec.minItems !== undefined && value.length < spec.minItems) return false;
      if (spec.maxItems !== undefined && value.length > spec.maxItems) return false;
      for (const entry of value) {
        const result = validateValue(spec.items, entry, mode, depth + 1);
        if (result !== true) return result;
      }
      return true;
    }
    case "object": {
      if (!isRecord(value)) return false;
      const fieldIds = new Set(spec.fields.map((field) => field.id));
      if (Object.keys(value).some((key) => !fieldIds.has(key))) return false;
      for (const field of spec.fields) {
        if (!Object.prototype.hasOwnProperty.call(value, field.id)) {
          if (field.required) return false;
          continue;
        }
        const result = validateValue(field, value[field.id], mode, depth + 1);
        if (result !== true) return result;
      }
      return true;
    }
    default:
      return false;
  }
}

function assertBase(item: Record<string, unknown>, path: string): void {
  if (!isNonEmptyString(item.id)) fail(path, "id must be a nonempty string");
  if (typeof item.label !== "string") fail(path, "label must be a string");
  for (const key of ["description", "details"] as const) assertOptionalString(item, key, path);
  if ("keywords" in item && (!Array.isArray(item.keywords) || item.keywords.some((entry) => typeof entry !== "string"))) {
    fail(path, "keywords must be an array of strings");
  }
  if ("advanced" in item && typeof item.advanced !== "boolean") fail(path, "advanced must be a boolean");
}

function assertSpec(spec: ValueSpec, path: string, depth = 0): void {
  if (depth > 64 || !isRecord(spec) || typeof spec.type !== "string" || !settingTypes.has(spec.type)) {
    fail(path, "unknown or malformed value type");
  }
  const nonNegativeInteger = (key: string, value: unknown): void => {
    if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0)) fail(path, `${key} must be a nonnegative integer`);
  };
  const finiteNumber = (key: string, value: unknown): void => {
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) fail(path, `${key} must be finite`);
  };
  switch (spec.type) {
    case "text":
    case "multiline":
      nonNegativeInteger("minLength", spec.minLength);
      nonNegativeInteger("maxLength", spec.maxLength);
      if (spec.minLength !== undefined && spec.maxLength !== undefined && spec.minLength > spec.maxLength) {
        fail(path, "minLength cannot exceed maxLength");
      }
      break;
    case "boolean":
      break;
    case "number":
      finiteNumber("min", spec.min);
      finiteNumber("max", spec.max);
      if (spec.min !== undefined && spec.max !== undefined && spec.min > spec.max) fail(path, "min cannot exceed max");
      if (spec.step !== undefined && (typeof spec.step !== "number" || !Number.isFinite(spec.step) || spec.step <= 0)) {
        fail(path, "step must be positive and finite");
      }
      assertOptionalString(spec, "unit", path);
      break;
    case "select":
    case "multiselect": {
      if (!Array.isArray(spec.options)) fail(path, "options must be an array");
      const values = new Set<string>();
      for (const [index, option] of spec.options.entries()) {
        const optionPath = `${path}.options[${index}]`;
        if (!isRecord(option) || !isNonEmptyString(option.value) || typeof option.label !== "string") {
          fail(optionPath, "option needs a nonempty value and string label");
        }
        if (values.has(option.value)) fail(optionPath, "option values must be unique");
        values.add(option.value);
        assertOptionalString(option, "description", optionPath);
        assertAvailability(option, optionPath);
      }
      break;
    }
    case "path":
      if (spec.target !== "file" && spec.target !== "directory") fail(path, "path target must be file or directory");
      break;
    case "duration":
      nonNegativeInteger("minMs", spec.minMs);
      nonNegativeInteger("maxMs", spec.maxMs);
      if (spec.minMs !== undefined && spec.maxMs !== undefined && spec.minMs > spec.maxMs) fail(path, "minMs cannot exceed maxMs");
      break;
    case "date":
    case "time":
    case "datetime":
      break;
    case "list":
      nonNegativeInteger("minItems", spec.minItems);
      nonNegativeInteger("maxItems", spec.maxItems);
      if (spec.minItems !== undefined && spec.maxItems !== undefined && spec.minItems > spec.maxItems) fail(path, "minItems cannot exceed maxItems");
      assertSpec(spec.items, `${path}.items`, depth + 1);
      break;
    case "object": {
      if (!Array.isArray(spec.fields)) fail(path, "fields must be an array");
      const ids = new Set<string>();
      for (const [index, field] of spec.fields.entries()) {
        const fieldPath = `${path}.fields[${index}]`;
        if (!isRecord(field)) fail(fieldPath, "field must be an object");
        assertBase(field, fieldPath);
        if (ids.has(field.id)) fail(fieldPath, "field IDs must be unique");
        ids.add(field.id);
        if ("required" in field && typeof field.required !== "boolean") fail(fieldPath, "required must be a boolean");
        assertSpec(field, fieldPath, depth + 1);
      }
      break;
    }
  }
}

function assertInput(input: Record<string, unknown>, path: string, validateCurrentValue = true): void {
  assertBase(input, path);
  assertAvailability(input, path);
  if (input.kind !== "input") fail(path, "kind must be input");
  if ("required" in input && typeof input.required !== "boolean") fail(path, "required must be a boolean");
  if (input.mode !== "configured" && input.mode !== "live") fail(path, "mode must be configured or live");
  if (input.mode === "configured" && "requiresRestart" in input && typeof input.requiresRestart !== "boolean") {
    fail(path, "requiresRestart must be a boolean");
  }
  if (input.mode === "live" && "requiresRestart" in input) fail(path, "live inputs cannot require a restart");

  if (input.type === "secret") {
    if (typeof input.isSet !== "boolean") fail(path, "secret isSet must be a boolean");
    if (input.pending !== undefined && input.pending !== "replace" && input.pending !== "clear") fail(path, "invalid secret pending state");
    if ("value" in input || "default" in input) fail(path, "secret values cannot appear in settings items");
    return;
  }
  if ("isSet" in input || "pending" in input) fail(path, "secret metadata is only valid for secret inputs");
  assertSpec(input as unknown as ValueSpec, path);
  if (validateCurrentValue && "value" in input) {
    const result = validateValue(input as unknown as ValueSpec, input.value, "snapshot");
    if (result !== true) fail(path, "value does not match its specification");
  }
  if ("default" in input) {
    const result = validateValue(input as unknown as ValueSpec, input.default, "snapshot");
    if (result !== true) fail(path, "default does not match its specification");
  }
}

function assertDisplay(item: Record<string, unknown>, path: string): void {
  const textTypes = new Set(["text", "code", "status", "notice"]);
  if (textTypes.has(String(item.type))) {
    if (typeof item.text !== "string") fail(path, "display text must be a string");
    if ((item.type === "status" || item.type === "notice") && !tones.has(String(item.tone))) fail(path, "status and notice need a valid tone");
    if ((item.type === "text" || item.type === "code") && "tone" in item) fail(path, "tone is only valid for status and notice");
    return;
  }
  switch (item.type) {
    case "progress":
      if (typeof item.value !== "number" || !Number.isFinite(item.value) || typeof item.max !== "number" || !Number.isFinite(item.max) || item.max <= 0 || item.value < 0 || item.value > item.max) {
        fail(path, "progress needs a finite value between zero and a positive maximum");
      }
      assertOptionalString(item, "unit", path);
      break;
    case "stat":
      if (typeof item.value !== "number" || !Number.isFinite(item.value)) fail(path, "stat value must be finite");
      assertOptionalString(item, "unit", path);
      break;
    case "link": {
      const href = item.href;
      if (typeof href !== "string") fail(path, "link href must be a string");
      try {
        const url = new URL(href);
        if (!/^https?:$/.test(url.protocol) || !/^https?:\/\//i.test(href) || !url.hostname) fail(path, "link must be an absolute HTTP or HTTPS URL");
      } catch {
        fail(path, "link must be an absolute HTTP or HTTPS URL");
      }
      break;
    }
    case "keyValue":
      if (!Array.isArray(item.entries)) fail(path, "keyValue entries must be an array");
      item.entries.forEach((entry, index) => {
        if (!isRecord(entry) || typeof entry.label !== "string" || typeof entry.value !== "string") {
          fail(`${path}.entries[${index}]`, "entry needs string label and value");
        }
      });
      break;
    default:
      fail(path, "unknown display type");
  }
}

function assertItem(item: unknown, path: string, ids: Set<string>): void {
  if (!isRecord(item)) fail(path, "item must be an object");
  assertBase(item, path);
  const itemId = item.id;
  if (typeof itemId !== "string") fail(path, "id must be a nonempty string");
  if (ids.has(itemId)) fail(path, "item IDs must be unique throughout the tree");
  ids.add(itemId);
  switch (item.kind) {
    case "input":
      assertInput(item, path);
      break;
    case "display":
      assertDisplay(item, path);
      break;
    case "action":
      assertAvailability(item, path);
      if ("tone" in item && !tones.has(String(item.tone))) fail(path, "invalid action tone");
      if ("confirmation" in item) {
        if (!isRecord(item.confirmation) || typeof item.confirmation.title !== "string" || typeof item.confirmation.description !== "string") {
          fail(path, "confirmation needs a title and description");
        }
      }
      break;
    case "group":
      if (!Array.isArray(item.items)) fail(path, "group items must be an array");
      item.items.forEach((child, index) => assertItem(child, `${path}.items[${index}]`, ids));
      break;
    default:
      fail(path, "unknown item kind");
  }
}

/** Validate a completed set value. Clearing is represented by the change operation, not a value. */
export function validateSettingValue(input: SettingInput, value: unknown): SettingValueResult {
  try {
    if (!isJsonSafe(input)) return "INVALID";
    assertInput(input as unknown as Record<string, unknown>, "input", false);
    if (input.disabled === true) return "DISABLED";
    if (!isJsonSafe(value)) return "INVALID";
    if (input.type === "secret") return typeof value === "string" ? undefined : "INVALID";
    const result = validateValue(input, value, "set");
    return result === true ? undefined : result === "DISABLED" ? "DISABLED" : "INVALID";
  } catch {
    return "INVALID";
  }
}

/** Assert that a provider's committed settings tree has valid identities and JSON-safe values. */
export function assertSettingsItems(items: SettingsItem[]): void {
  if (!Array.isArray(items) || !isJsonSafe(items)) throw new TypeError("Settings items must be a JSON-safe array");
  const ids = new Set<string>();
  items.forEach((item, index) => assertItem(item, `items[${index}]`, ids));
}

/** Compare JSON values recursively; object key order is ignored and undefined values compare equal. */
export function sameSettingValue(a: unknown, b: unknown): boolean {
  if (!isJsonSafe(a, new Set(), true) || !isJsonSafe(b, new Set(), true)) return false;

  const equal = (left: unknown, right: unknown): boolean => {
    if (left === right) return typeof left !== "number" || Number.isFinite(left);
    if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) return false;
    if (Array.isArray(left) !== Array.isArray(right) || !isRecord(left) && !Array.isArray(left) || !isRecord(right) && !Array.isArray(right)) return false;
    if (Array.isArray(left) && Array.isArray(right)) {
      return left.length === right.length && left.every((entry, index) => equal(entry, right[index]));
    }
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord).sort();
    const rightKeys = Object.keys(rightRecord).sort();
    return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index] && equal(leftRecord[key], rightRecord[key]));
  };
  return equal(a, b);
}
