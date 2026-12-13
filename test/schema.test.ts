import { describe, expect, test } from "bun:test";
import type { JsonSchema } from "@windline/sdk";
import { compileJsonSchema, validateJsonSchema } from "../src/schema";

function frozenNullProto(entries: ReadonlyArray<readonly [string, unknown]>): Record<string, unknown> {
  const obj = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of entries) {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }
  return Object.freeze(obj);
}

describe("JSON Schema 2020-12 validation", () => {
  test("validates basic types, required fields, additionalProperties, nested objects, and arrays", () => {
    const schema: JsonSchema = {
      type: "object",
      required: ["host", "nested", "tags"],
      additionalProperties: false,
      properties: {
        host: { type: "string", minLength: 1 },
        enabled: { type: "boolean" },
        nested: {
          type: "object",
          required: ["port"],
          additionalProperties: false,
          properties: {
            port: { type: "integer", minimum: 1, maximum: 65535 },
          },
        },
        tags: {
          type: "array",
          items: { type: "string" },
        },
      },
    };

    expect(
      validateJsonSchema(schema, {
        host: "localhost",
        enabled: true,
        nested: { port: 8080 },
        tags: ["a", "b"],
      }),
    ).toEqual({ valid: true });

    const missingRequired = validateJsonSchema(schema, {
      host: "localhost",
      nested: {},
      tags: [],
    });
    expect(missingRequired.valid).toBe(false);
    expect(missingRequired.path).toBe("/nested/port");
    expect(missingRequired.message).toContain("port");
    expect(missingRequired.message).toContain("/nested/port");

    const extraProp = validateJsonSchema(schema, {
      host: "localhost",
      nested: { port: 8080 },
      tags: [],
      surprise: 42,
    });
    expect(extraProp.valid).toBe(false);
    expect(extraProp.path).toBe("/surprise");
    expect(extraProp.message).toContain("surprise");

    const badArrayItem = validateJsonSchema(schema, {
      host: "localhost",
      nested: { port: 8080 },
      tags: ["ok", 123],
    });
    expect(badArrayItem.valid).toBe(false);
    expect(badArrayItem.path).toBe("/tags/1");
    expect(badArrayItem.message).toContain("/tags/1");
  });

  test("supports JSON Schema 2020-12 features: $defs/$ref, prefixItems, unevaluatedProperties, oneOf/anyOf", () => {
    const defsSchema: JsonSchema = {
      $defs: {
        endpoint: {
          type: "object",
          required: ["url"],
          properties: {
            url: { type: "string" },
          },
        },
      },
      type: "object",
      required: ["primary", "tuple", "choice", "either"],
      properties: {
        primary: { $ref: "#/$defs/endpoint" },
        tuple: {
          type: "array",
          prefixItems: [{ type: "string" }, { type: "integer" }],
          items: false,
        },
        choice: {
          oneOf: [
            { type: "string" },
            { type: "integer" },
          ],
        },
        either: {
          anyOf: [
            { type: "boolean" },
            { type: "null" },
          ],
        },
      },
    };

    expect(
      validateJsonSchema(defsSchema, {
        primary: { url: "https://example.com" },
        tuple: ["alpha", 1],
        choice: "text",
        either: null,
      }),
    ).toEqual({ valid: true });

    const badTuple = validateJsonSchema(defsSchema, {
      primary: { url: "https://example.com" },
      tuple: ["alpha", "not-an-int"],
      choice: 10,
      either: true,
    });
    expect(badTuple.valid).toBe(false);
    expect(badTuple.path).toBe("/tuple/1");
    expect(badTuple.message).toContain("/tuple/1");

    const unevaluatedSchema: JsonSchema = {
      type: "object",
      allOf: [
        {
          properties: {
            a: { type: "string" },
          },
        },
        {
          properties: {
            b: { type: "number" },
          },
        },
      ],
      unevaluatedProperties: false,
    };

    expect(validateJsonSchema(unevaluatedSchema, { a: "ok", b: 2 })).toEqual({ valid: true });
    const badUnevaluated = validateJsonSchema(unevaluatedSchema, { a: "ok", b: 2, c: true });
    expect(badUnevaluated.valid).toBe(false);
    expect(badUnevaluated.path).toBe("/c");
    expect(badUnevaluated.message).toContain("c");
  });

  test("allows unknown annotation keywords", () => {
    const schema: JsonSchema = {
      type: "object",
      unusual: [{ value: null }],
      value: "constructor",
      properties: {
        name: { type: "string", customAnnotation: { nested: true } },
      },
    };

    expect(validateJsonSchema(schema, { name: "windline" })).toEqual({ valid: true });
    const invalid = validateJsonSchema(schema, { name: 99 });
    expect(invalid.valid).toBe(false);
    expect(invalid.path).toBe("/name");
  });

  test("rejects invalid JSON Schema 2020-12 definitions with a clear error", () => {
    expect(() => compileJsonSchema({ type: 123 })).toThrow("Invalid JSON Schema 2020-12.");
    expect(() => compileJsonSchema({ required: "x" })).toThrow("Invalid JSON Schema 2020-12.");
    expect(() => compileJsonSchema({ properties: [] })).toThrow("Invalid JSON Schema 2020-12.");
  });

  test("rejects non-object schemas with a clear error", () => {
    expect(() => compileJsonSchema(null as unknown as JsonSchema)).toThrow(
      "Invalid JSON Schema 2020-12.",
    );
    expect(() => compileJsonSchema([] as unknown as JsonSchema)).toThrow(
      "Invalid JSON Schema 2020-12.",
    );
    expect(() => compileJsonSchema("string" as unknown as JsonSchema)).toThrow(
      "Invalid JSON Schema 2020-12.",
    );
    expect(() => compileJsonSchema(42 as unknown as JsonSchema)).toThrow(
      "Invalid JSON Schema 2020-12.",
    );
    expect(() => compileJsonSchema(true as unknown as JsonSchema)).toThrow(
      "Invalid JSON Schema 2020-12.",
    );
  });

  test("validates deep-frozen null-prototype objects including constructor, toString, and __proto__ keys", () => {
    const schema: JsonSchema = {
      type: "object",
      required: ["constructor", "toString", "nested"],
      additionalProperties: false,
      properties: {
        constructor: { type: "string" },
        toString: { type: "integer" },
        nested: {
          type: "object",
          required: ["constructor"],
          additionalProperties: false,
          properties: {
            constructor: { type: "string" },
          },
        },
      },
    };

    const validData = frozenNullProto([
      ["constructor", "custom"],
      ["toString", 7],
      ["nested", frozenNullProto([["constructor", "inner"]])],
    ]);

    expect(validateJsonSchema(schema, validData)).toEqual({ valid: true });

    const invalidData = frozenNullProto([
      ["constructor", "custom"],
      ["toString", "wrong-type"],
      ["nested", frozenNullProto([["constructor", "inner"]])],
    ]);

    const result = validateJsonSchema(schema, invalidData);
    expect(result.valid).toBe(false);
    expect(result.path).toBe("/toString");
    expect(result.message).toContain("/toString");

    const withProto = frozenNullProto([
      ["constructor", "custom"],
      ["toString", 7],
      ["__proto__", true],
      ["nested", frozenNullProto([["constructor", "inner"]])],
    ]);

    const rejectedProto = validateJsonSchema(schema, withProto);
    expect(rejectedProto.valid).toBe(false);
    expect(rejectedProto.path).toBe("/__proto__");
    expect(rejectedProto.message).toContain("__proto__");

    const permissiveSchema: JsonSchema = {
      type: "object",
      required: ["constructor", "toString"],
      properties: {
        constructor: { type: "string" },
        toString: { type: "integer" },
      },
      additionalProperties: { type: "boolean" },
    };
    const allowedProto = frozenNullProto([
      ["constructor", "custom"],
      ["toString", 7],
      ["__proto__", true],
    ]);
    expect(validateJsonSchema(permissiveSchema, allowedProto)).toEqual({ valid: true });
  });

  test("isolates distinct schemas that declare the same $id", () => {
    const schemaA: JsonSchema = {
      $id: "https://windline.test/shared.json",
      type: "object",
      required: ["mode"],
      properties: {
        mode: { const: "alpha" },
      },
    };

    const schemaB: JsonSchema = {
      $id: "https://windline.test/shared.json",
      type: "object",
      required: ["mode"],
      properties: {
        mode: { const: "beta" },
      },
    };

    const validateA = compileJsonSchema(schemaA);
    const validateB = compileJsonSchema(schemaB);

    expect(validateA({ mode: "alpha" })).toEqual({ valid: true });
    expect(validateA({ mode: "beta" }).valid).toBe(false);

    expect(validateB({ mode: "beta" })).toEqual({ valid: true });
    expect(validateB({ mode: "alpha" }).valid).toBe(false);

    // Caching returns the same compiled function for the same schema object.
    expect(compileJsonSchema(schemaA)).toBe(validateA);
    expect(compileJsonSchema(schemaB)).toBe(validateB);
  });

  test("isolates schemas with nested $id definitions", () => {
    const schemaA: JsonSchema = {
      type: "object",
      $defs: {
        sub: {
          $id: "https://windline.test/nested.json",
          type: "string",
        },
      },
      properties: {
        value: { $ref: "https://windline.test/nested.json" },
      },
    };

    const schemaB: JsonSchema = {
      type: "object",
      $defs: {
        sub: {
          $id: "https://windline.test/nested.json",
          type: "integer",
        },
      },
      properties: {
        value: { $ref: "https://windline.test/nested.json" },
      },
    };

    expect(validateJsonSchema(schemaA, { value: "hello" })).toEqual({ valid: true });
    expect(validateJsonSchema(schemaA, { value: 123 }).valid).toBe(false);

    expect(validateJsonSchema(schemaB, { value: 123 })).toEqual({ valid: true });
    expect(validateJsonSchema(schemaB, { value: "hello" }).valid).toBe(false);
  });
});

test("synchronous validation rejects async schemas, inherited fields and non-finite numbers", () => {
  expect(() => compileJsonSchema({ $async: true, type: "string" })).toThrow(/asynchronous/i);
  const required = compileJsonSchema({ type: "object", required: ["constructor"] });
  expect(required({}).valid).toBe(false);
  expect(required({ constructor: 1 }).valid).toBe(true);
  const number = compileJsonSchema({ type: "number" });
  for (const value of [NaN, Infinity, -Infinity]) expect(number(value).valid).toBe(false);
});

test("compiling the same invalid schema twice rejects both attempts", () => {
  const schema = { required: ["field", "field"] };
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(() => compileJsonSchema(schema)).toThrow(/duplicate items/);
  }
});
