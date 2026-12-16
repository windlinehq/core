import { expect, test } from "bun:test";
import {
  assertSettingsItems,
  sameSettingValue,
  validateSettingValue,
} from "../src/settings-validation.js";
import type { SettingInput, SettingsItem } from "../src/scopes/settings.js";

function input(spec: Record<string, unknown> = {}): SettingInput {
  return {
    kind: "input",
    id: "setting",
    label: "Setting",
    mode: "configured",
    ...spec,
  } as SettingInput;
}

function expectInvalidItems(items: unknown): void {
  expect(() => assertSettingsItems(items as SettingsItem[])).toThrow(TypeError);
}

test("validates text, number, duration, and temporal values against their constraints", () => {
  const text = input({ type: "text", minLength: 2, maxLength: 5 });
  expect(validateSettingValue(text, "abcd")).toBeUndefined();
  expect(validateSettingValue(input({ type: "text", minLength: 1 }), "😀")).toBeUndefined();
  expect(validateSettingValue(text, "a")).toBe("INVALID");
  expect(validateSettingValue(text, "abcdef")).toBe("INVALID");
  expect(validateSettingValue(text, undefined)).toBe("INVALID");

  const number = input({ type: "number", min: 1, max: 10, step: 0.5 });
  expect(validateSettingValue(number, 1)).toBeUndefined();
  expect(validateSettingValue(number, 2.5)).toBeUndefined();
  expect(validateSettingValue(number, 2.25)).toBe("INVALID");
  expect(validateSettingValue(number, Infinity)).toBe("INVALID");
  expect(validateSettingValue(number, 11)).toBe("INVALID");
  expect(validateSettingValue(input({ type: "number", step: 1 }), 1_000_000_000.5)).toBe("INVALID");

  const duration = input({ type: "duration", minMs: 100, maxMs: 500 });
  expect(validateSettingValue(duration, 100)).toBeUndefined();
  expect(validateSettingValue(duration, 99)).toBe("INVALID");
  expect(validateSettingValue(duration, 1.5)).toBe("INVALID");

  expect(validateSettingValue(input({ type: "date" }), "2024-02-29")).toBeUndefined();
  expect(validateSettingValue(input({ type: "date" }), "2023-02-29")).toBe("INVALID");
  expect(validateSettingValue(input({ type: "time" }), "23:59:59")).toBeUndefined();
  expect(validateSettingValue(input({ type: "time" }), "24:00:00")).toBe("INVALID");
  expect(validateSettingValue(input({ type: "datetime" }), "2024-02-29T12:30:00Z")).toBeUndefined();
  expect(validateSettingValue(input({ type: "datetime" }), "2024-02-29T12:30:00-05:00")).toBeUndefined();
  expect(validateSettingValue(input({ type: "datetime" }), "2024-02-29T12:30:00")).toBe("INVALID");
});

test("validates booleans, options, and disabled inputs and options", () => {
  const boolean = input({ type: "boolean", value: true });
  expect(validateSettingValue(boolean, false)).toBeUndefined();
  expect(validateSettingValue(boolean, "false")).toBe("INVALID");

  const select = input({
    type: "select",
    options: [
      { value: "small", label: "Small" },
      { value: "legacy", label: "Legacy", disabled: true, disabledReason: "Unavailable" },
    ],
  });
  expect(validateSettingValue(select, "small")).toBeUndefined();
  expect(validateSettingValue(select, "missing")).toBe("INVALID");
  expect(validateSettingValue(select, "legacy")).toBe("DISABLED");
  expect(validateSettingValue(input({ type: "select", disabled: true, disabledReason: "Managed by policy", options: [] }), {})).toBe("DISABLED");

  const multi = input({ type: "multiselect", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] });
  expect(validateSettingValue(multi, ["a", "b"])).toBeUndefined();
  expect(validateSettingValue(multi, ["a", "a"])).toBe("INVALID");
  expect(validateSettingValue(multi, ["a", "unknown"])).toBe("INVALID");
  expect(validateSettingValue(multi, "a")).toBe("INVALID");
});

test("validates nested lists and objects, including required and unknown keys", () => {
  const objectList = input({
    type: "list",
    minItems: 1,
    maxItems: 2,
    items: {
      type: "object",
      fields: [
        { id: "name", label: "Name", type: "text", required: true },
        { id: "enabled", label: "Enabled", type: "boolean" },
      ],
    },
  });
  expect(validateSettingValue(objectList, [{ name: "primary", enabled: true }])).toBeUndefined();
  expect(validateSettingValue(objectList, [])).toBe("INVALID");
  expect(validateSettingValue(objectList, [{ enabled: true }])).toBe("INVALID");
  expect(validateSettingValue(objectList, [{ name: "primary", extra: 1 }])).toBe("INVALID");
});

test("asserts tree identity, spec constraints, availability, and retained unavailable selections", () => {
  const items: SettingsItem[] = [
    {
      kind: "group",
      id: "general",
      label: "General",
      items: [
        { kind: "input", id: "model", label: "Model", mode: "configured", type: "select", value: "removed-model", options: [{ value: "new-model", label: "New model" }] },
        { kind: "action", id: "refresh", label: "Refresh", disabled: true, disabledReason: "Already refreshing" },
      ],
    },
    { kind: "display", id: "usage", label: "Usage", type: "progress", value: 3, max: 5 },
  ];
  expect(() => assertSettingsItems(items)).not.toThrow();
  const unavailable = input({ type: "select", default: "offline", options: [{ value: "offline", label: "Offline", disabled: true, disabledReason: "Disconnected" }] });
  expect(() => assertSettingsItems([unavailable])).not.toThrow();
  expect(validateSettingValue(unavailable, "offline")).toBe("DISABLED");

  expectInvalidItems([
    { kind: "input", id: "same", label: "One", mode: "live", type: "boolean" },
    { kind: "group", id: "group", label: "Group", items: [{ kind: "display", id: "same", label: "Two", type: "text", text: "x" }] },
  ]);
  expectInvalidItems([{ kind: "input", id: "n", label: "Number", mode: "configured", type: "number", min: 5, max: 2 }]);
  expectInvalidItems([{ kind: "input", id: "s", label: "Select", mode: "configured", type: "select", options: [{ value: "x", label: "X" }, { value: "x", label: "Duplicate" }] }]);
  expectInvalidItems([{ kind: "input", id: "l", label: "Live", mode: "live", requiresRestart: true, type: "boolean" }]);
  expectInvalidItems([{ kind: "input", id: "d", label: "Disabled", mode: "live", disabled: true, type: "boolean" }]);
  expectInvalidItems([{ kind: "display", id: "p", label: "Progress", type: "progress", value: 6, max: 5 }]);
  expectInvalidItems([{ kind: "display", id: "url", label: "Link", type: "link", href: "javascript:alert(1)" }]);
});

test("keeps secret inputs write-only and checks JSON safety", () => {
  const secret = input({ type: "secret", isSet: true, pending: "replace" });
  expect(validateSettingValue(secret, "replacement")).toBeUndefined();
  expect(validateSettingValue(secret, 12)).toBe("INVALID");
  expect(() => assertSettingsItems([secret])).not.toThrow();
  expectInvalidItems([{ kind: "input", id: "secret", label: "Secret", mode: "configured", type: "secret", isSet: true, value: "secret-bytes" }]);

  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  expectInvalidItems([{ kind: "display", id: "unsafe", label: "Unsafe", type: "code", text: "ok", details: cycle }]);
  expectInvalidItems([{ kind: "display", id: "unsafe", label: "Unsafe", type: "code", text: "ok", extra: undefined }]);
  expectInvalidItems([{ kind: "display", id: "unsafe", label: "Unsafe", type: "code", text: "ok", value: Number.NaN }]);
});

test("compares JSON values recursively without depending on object key order", () => {
  expect(sameSettingValue(undefined, undefined)).toBe(true);
  expect(sameSettingValue({ nested: [1, { a: true, b: "x" }] }, { nested: [1, { b: "x", a: true }] })).toBe(true);
  expect(sameSettingValue({ value: 1 }, { value: 2 })).toBe(false);
  expect(sameSettingValue([1, 2], [2, 1])).toBe(false);
  expect(sameSettingValue(-0, 0)).toBe(true);
  expect(sameSettingValue(Number.NaN, Number.NaN)).toBe(false);
  const shared = { value: 1 };
  expect(sameSettingValue({ left: shared, right: shared }, { left: { value: 1 }, right: { value: 1 } })).toBe(true);
});
