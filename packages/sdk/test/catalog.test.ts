import { expect, test } from "bun:test";
import {
  AGENT_EDITABLE_FIELDS,
  AGENT_EVENTS,
  AUTH_EDITABLE_FIELDS,
  AUTH_EVENTS,
  CONTEXT_EDITABLE_FIELDS,
  CONTEXT_EVENTS,
  CORE_LIFECYCLE_EVENTS,
  CORE_PLUGIN_LOAD_EVENTS,
  DEFAULT_INSTRUCTION_GLOBS,
  DEFAULT_TRANSFORM_RULE_PRIORITY,
  DELIVERY_MODES,
  INFERENCE_EDITABLE_FIELDS,
  INFERENCE_EVENTS,
  REASONING_EFFORTS,
  SCOPE_EDITABLE_FIELDS,
  SCOPE_REFS,
  SECRET_EDITABLE_FIELDS,
  SECRET_EVENTS,
  SECRET_MAX_VALUE_BYTES,
  TOOLS_EDITABLE_FIELDS,
  TOOLS_EVENTS,
  scopes,
} from "../src/index.js";

test("scope catalog contains all six scopes with expected cardinalities and immutability", () => {
  expect(Object.isFrozen(scopes)).toBe(true);
  expect(scopes.every(Object.isFrozen)).toBe(true);
  expect(scopes).toEqual([
    { name: "agent", version: 1, cardinality: "single" },
    { name: "context", version: 1, cardinality: "single" },
    { name: "auth", version: 1, cardinality: "multiple" },
    { name: "inference", version: 1, cardinality: "multiple" },
    { name: "tools", version: 1, cardinality: "multiple" },
    { name: "secret", version: 1, cardinality: "multiple" },
  ]);

  const single = scopes.filter((s) => s.cardinality === "single").map((s) => `${s.name}@${s.version}`);
  const multiple = scopes.filter((s) => s.cardinality === "multiple").map((s) => `${s.name}@${s.version}`);
  expect(single).toEqual(["agent@1", "context@1"]);
  expect(multiple).toEqual(["auth@1", "inference@1", "tools@1", "secret@1"]);
});

test("scope and core event catalogs are frozen and contain stable keys", () => {
  expect(Object.isFrozen(SCOPE_REFS)).toBe(true);
  expect(Object.isFrozen(CORE_LIFECYCLE_EVENTS)).toBe(true);
  expect(Object.isFrozen(CORE_PLUGIN_LOAD_EVENTS)).toBe(true);

  const catalogRefs = scopes.map((s) => `${s.name}@${s.version}`).sort();
  expect([...Object.values(SCOPE_REFS)].map(String).sort()).toEqual(catalogRefs);
  expect(CORE_LIFECYCLE_EVENTS).toEqual({
    PluginKIA: "core:PluginKIA",
    PluginMIA: "core:PluginMIA",
    PluginUnloaded: "core:PluginUnloaded",
  });
  expect(CORE_PLUGIN_LOAD_EVENTS).toEqual({
    PluginPreLoad: "core:PluginPreLoad",
    PluginLoaded: "core:PluginLoaded",
    PluginPostLoad: "core:PluginPostLoad",
  });
});

test("shared runtime constants match contract defaults", () => {
  expect(Object.isFrozen(REASONING_EFFORTS)).toBe(true);
  expect(REASONING_EFFORTS).toEqual(["low", "medium", "high", "xhigh", "max"]);

  expect(Object.isFrozen(DELIVERY_MODES)).toBe(true);
  expect(DELIVERY_MODES).toEqual(["queue", "interrupt"]);

  expect(Object.isFrozen(DEFAULT_INSTRUCTION_GLOBS)).toBe(true);
  expect(DEFAULT_INSTRUCTION_GLOBS).toEqual(["AGENTS.md", "CLAUDE.md"]);
  expect(DEFAULT_TRANSFORM_RULE_PRIORITY).toBe(100);
  expect(SECRET_MAX_VALUE_BYTES).toBe(65_536);
});

test("every scope event has a frozen editableFields entry with valid RFC 6901 JSON Pointers", () => {
  const allEventKeys = [
    ...Object.values(AGENT_EVENTS),
    ...Object.values(CONTEXT_EVENTS),
    ...Object.values(AUTH_EVENTS),
    ...Object.values(INFERENCE_EVENTS),
    ...Object.values(TOOLS_EVENTS),
    ...Object.values(SECRET_EVENTS),
  ].sort();

  expect(Object.isFrozen(SCOPE_EDITABLE_FIELDS)).toBe(true);
  expect(Object.keys(SCOPE_EDITABLE_FIELDS).sort()).toEqual(allEventKeys);

  const pointerRe = /^(?:|\/(?:[^~\/]|~0|~1)*(?:\/(?:[^~\/]|~0|~1)*)*)$/;
  for (const [eventKey, pointers] of Object.entries(SCOPE_EDITABLE_FIELDS)) {
    expect(Object.isFrozen(pointers)).toBe(true);
    for (const pointer of pointers) {
      expect(pointerRe.test(pointer)).toBe(true);
      expect(pointer).not.toBe("/caller");
      expect(pointer).not.toBe("/ownerUserId");
      expect(pointer).not.toBe("/delegation");
      expect(pointer).not.toBe("/untrusted");
    }
    expect(eventKey).toMatch(/^[a-z]+@1:[A-Z][A-Za-z]+$/);
  }

  expect(AGENT_EDITABLE_FIELDS["agent@1:ToolRun"]).toEqual(["/timeoutMs", "/metadata"]);
  expect(AGENT_EDITABLE_FIELDS["agent@1:TurnStart"]).toEqual(["/metadata"]);
  expect(AGENT_EDITABLE_FIELDS["agent@1:PreAgentInteraction"]).toEqual([
    "/prompt",
    "/options",
    "/timeoutMs",
    "/metadata",
  ]);
  expect(CONTEXT_EDITABLE_FIELDS["context@1:BuildPrompt"]).toEqual(["/completionReserveTokens"]);
  expect(INFERENCE_EDITABLE_FIELDS["inference@1:RunStart"]).toEqual([
    "/model",
    "/effort",
    "/fast",
    "/maxOutputTokens",
  ]);
  expect(AUTH_EDITABLE_FIELDS["auth@1:AuthVerify"]).toEqual([]);
  expect(TOOLS_EDITABLE_FIELDS["tools@1:ToolsChanged"]).toEqual([]);
  expect(SECRET_EDITABLE_FIELDS["secret@1:SecretRead"]).toEqual([]);
});
