export const scopes = Object.freeze([
  Object.freeze({ name: "agent", version: 1, cardinality: "single" }),
  Object.freeze({ name: "context", version: 1, cardinality: "single" }),
  Object.freeze({ name: "triggers", version: 1, cardinality: "single" }),
  Object.freeze({ name: "auth", version: 1, cardinality: "multiple" }),
  Object.freeze({ name: "inference", version: 1, cardinality: "multiple" }),
  Object.freeze({ name: "tools", version: 1, cardinality: "multiple" }),
  Object.freeze({ name: "secret", version: 1, cardinality: "multiple" }),
]);
