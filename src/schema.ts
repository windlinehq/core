import Ajv2020 from "ajv/dist/2020";
import type { ErrorObject, ValidateFunction } from "ajv";
import type { JsonSchema } from "@windline/sdk";
import { errorMessage } from "./errors";

export interface SchemaValidationResult {
  readonly valid: boolean;
  readonly path?: string;
  readonly message?: string;
}

export type CompiledJsonSchema = (data: unknown) => SchemaValidationResult;

const AJV_OPTIONS = {
  strict: false,
  strictNumbers: true,
  ownProperties: true,
  validateFormats: false,
  allErrors: false,
} as const;

const VALID_RESULT: SchemaValidationResult = Object.freeze({ valid: true });

const sharedAjv = new Ajv2020({ ...AJV_OPTIONS, addUsedSchema: false });
const compiledCache = new WeakMap<object, CompiledJsonSchema>();

function isSchemaObject(value: unknown): value is JsonSchema {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function containsId(value: unknown, seen: Set<object>): boolean {
  if (value === null || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (containsId(value[i], seen)) return true;
    }
    return false;
  }

  if (Object.prototype.hasOwnProperty.call(value, "$id")) {
    return true;
  }

  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const child = (value as Record<string, unknown>)[keys[i]];
    if (containsId(child, seen)) return true;
  }
  return false;
}

function escapePointerSegment(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function joinPointer(basePath: string, property: string): string {
  const escaped = escapePointerSegment(property);
  return basePath ? `${basePath}/${escaped}` : `/${escaped}`;
}

function formatValidationError(error: ErrorObject | undefined): SchemaValidationResult {
  if (!error) {
    return Object.freeze({
      valid: false,
      path: "/",
      message: "Value failed JSON Schema validation.",
    });
  }

  const basePath = error.instancePath || "";
  const params = error.params as Record<string, unknown> | undefined;

  if (error.keyword === "required" && typeof params?.missingProperty === "string") {
    const missing = params.missingProperty;
    const path = joinPointer(basePath, missing);
    return Object.freeze({
      valid: false,
      path,
      message: `Missing required property "${missing}" at ${path}.`,
    });
  }

  if (error.keyword === "additionalProperties" && typeof params?.additionalProperty === "string") {
    const extra = params.additionalProperty;
    const path = joinPointer(basePath, extra);
    return Object.freeze({
      valid: false,
      path,
      message: `Unexpected additional property "${extra}" at ${path}.`,
    });
  }

  if (error.keyword === "unevaluatedProperties" && typeof params?.unevaluatedProperty === "string") {
    const extra = params.unevaluatedProperty;
    const path = joinPointer(basePath, extra);
    return Object.freeze({
      valid: false,
      path,
      message: `Unexpected unevaluated property "${extra}" at ${path}.`,
    });
  }

  const path = basePath || "/";
  const detail = error.message ? `${error.message}.` : "failed validation.";
  return Object.freeze({
    valid: false,
    path,
    message: `Validation failed at ${path}: ${detail}`,
  });
}

function wrapValidator(validate: ValidateFunction): CompiledJsonSchema {
  return (data: unknown): SchemaValidationResult => {
    if (validate(data)) {
      return VALID_RESULT;
    }
    return formatValidationError(validate.errors?.[0]);
  };
}

export function compileJsonSchema(schema: JsonSchema): CompiledJsonSchema {
  if (!isSchemaObject(schema)) {
    throw new Error("Invalid JSON Schema 2020-12. Schema must be an object.");
  }

  const cached = compiledCache.get(schema);
  if (cached) {
    return cached;
  }

  const ajv = containsId(schema, new Set<object>())
    ? new Ajv2020(AJV_OPTIONS)
    : sharedAjv;

  let validate: ValidateFunction;
  try {
    validate = ajv.compile(schema);
    if ("$async" in validate && validate.$async) {
      throw new Error("Asynchronous schemas are unsupported.");
    }
  } catch (error) {
    throw new Error(`Invalid JSON Schema 2020-12. ${errorMessage(error)}`);
  } finally {
    // Ajv caches schemas before meta-validation. Keep only successful weak entries.
    if (ajv === sharedAjv) ajv.removeSchema(schema);
  }

  const compiled = wrapValidator(validate);
  compiledCache.set(schema, compiled);
  return compiled;
}

export function validateJsonSchema(schema: JsonSchema, data: unknown): SchemaValidationResult {
  return compileJsonSchema(schema)(data);
}
