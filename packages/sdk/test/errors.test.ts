import { expect, test } from "bun:test";
import {
  ConfigValidationError,
  CONTEXT_ERROR_CODES,
  ContextBudgetError,
  INFERENCE_ERROR_CODES,
  SECRET_ERROR_CODES,
  SecretError,
  TOOL_ERROR_CODES,
  TRIGGER_ERROR_CODES,
  isConfigValidationError,
  isContextBudgetError,
  isSecretError,
} from "../src/index.js";

test("config clients can identify rejected edits across SDK copies", () => {
  const error = new ConfigValidationError("Choose a valid mode.");
  expect(isConfigValidationError(error)).toBe(true);
  expect(isConfigValidationError(Object.assign(new Error(error.message), { code: error.code }))).toBe(true);
  expect(isConfigValidationError(new Error(error.message))).toBe(false);
  expect(isConfigValidationError(null)).toBe(false);
});

test("error code maps are frozen and contain all contract error codes", () => {
  expect(Object.isFrozen(TOOL_ERROR_CODES)).toBe(true);
  expect(Object.values(TOOL_ERROR_CODES).sort()).toEqual([
    "TOOL_ABORTED",
    "TOOL_EXECUTION_ERROR",
    "TOOL_INVALID_INPUT",
    "TOOL_INVALID_OUTPUT",
    "TOOL_NOT_FOUND",
    "TOOL_OUTCOME_UNKNOWN",
    "TOOL_PERMISSION_DENIED",
    "TOOL_PROVIDER_KIA",
    "TOOL_PROVIDER_MIA",
    "TOOL_PROVIDER_UNLOADED",
    "TOOL_RUN_CANCELLED",
    "TOOL_TIMEOUT",
  ]);

  expect(Object.isFrozen(INFERENCE_ERROR_CODES)).toBe(true);
  expect(Object.values(INFERENCE_ERROR_CODES).sort()).toEqual([
    "auth",
    "cancelled",
    "context_overflow",
    "invalid_request",
    "model_not_found",
    "permission_denied",
    "provider_error",
    "provider_unavailable",
    "rate_limit",
  ]);

  expect(Object.isFrozen(SECRET_ERROR_CODES)).toBe(true);
  expect(Object.values(SECRET_ERROR_CODES).sort()).toEqual([
    "SECRET_AMBIGUOUS",
    "SECRET_BACKEND_UNAVAILABLE",
    "SECRET_CANCELLED",
    "SECRET_CONFLICT",
    "SECRET_EXPIRED",
    "SECRET_INVALID_NAME",
    "SECRET_INVALID_SELECTOR",
    "SECRET_NOT_FOUND",
    "SECRET_PERMISSION_DENIED",
    "SECRET_VALUE_TOO_LARGE",
  ]);

  expect(Object.isFrozen(CONTEXT_ERROR_CODES)).toBe(true);
  expect(CONTEXT_ERROR_CODES.CONTEXT_BUDGET_EXCEEDED).toBe("CONTEXT_BUDGET_EXCEEDED");

  expect(Object.isFrozen(TRIGGER_ERROR_CODES)).toBe(true);
  expect(TRIGGER_ERROR_CODES).toEqual({
    CASCADE_LIMIT_EXCEEDED: "cascade_limit_exceeded",
    OVERLAP_SKIPPED: "overlap_skipped",
  });
});

test("ContextBudgetError preserves diagnostic fields and matches type guard", () => {
  const err = new ContextBudgetError({
    message: "System prompt exceeds token budget.",
    neededTokens: 12000,
    availableTokens: 8000,
    offendingEntryId: "AGENTS.md",
    entries: [
      { id: "AGENTS.md", caller: "builtin", source: "/repo/AGENTS.md", bytes: 48000, estimatedTokens: 12000 },
    ],
  });

  expect(err).toBeInstanceOf(Error);
  expect(err).toBeInstanceOf(ContextBudgetError);
  expect(err.name).toBe("ContextBudgetError");
  expect(err.code).toBe("CONTEXT_BUDGET_EXCEEDED");
  expect(err.neededTokens).toBe(12000);
  expect(err.availableTokens).toBe(8000);
  expect(err.offendingEntryId).toBe("AGENTS.md");
  expect(err.entries).toHaveLength(1);
  expect(isContextBudgetError(err)).toBe(true);
  expect(
    isContextBudgetError({
      code: "CONTEXT_BUDGET_EXCEEDED",
      message: "overflow",
      neededTokens: 10,
      availableTokens: 5,
      offendingEntryId: "persona",
    }),
  ).toBe(true);
  expect(isContextBudgetError(new Error("other"))).toBe(false);
});

test("SecretError preserves error code and metadata and matches type guard", () => {
  const err = new SecretError("SECRET_AMBIGUOUS", "Secret id exists in multiple providers.", {
    secretId: "api-key",
    provider: "local-vault",
  });

  expect(err).toBeInstanceOf(Error);
  expect(err).toBeInstanceOf(SecretError);
  expect(err.name).toBe("SecretError");
  expect(err.code).toBe("SECRET_AMBIGUOUS");
  expect(err.secretId).toBe("api-key");
  expect(err.provider).toBe("local-vault");
  expect(isSecretError(err)).toBe(true);
  expect(isSecretError({ code: "SECRET_NOT_FOUND", message: "missing" })).toBe(true);
  expect(isSecretError({ code: "UNKNOWN_CODE", message: "no" })).toBe(false);
});
