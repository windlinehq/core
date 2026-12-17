import { expect, test } from "bun:test";
import { assertAuthForm, getAuthForm, isAuthFormPayload } from "../src/index.js";
import type { AuthForm, AuthProviderInfo, AuthScopeProvider, LoginContinuation } from "../src/index.js";

const info: AuthProviderInfo = { id: "example", label: "Example", flow: "credentials" };
const form = {
  fields: [
    { id: "account", type: "email", label: "Email", autocomplete: "username", required: true },
    { id: "key", type: "secret", label: "Password", autocomplete: "current-password", required: true },
    { id: "domain", type: "select", label: "Domain", options: [
      { value: "staff", label: "Staff" }, { value: "contractor", label: "Contractor" },
    ] },
  ],
  submitLabel: "Sign in",
} as const satisfies AuthForm;

const next = {
  status: "continue", challengeId: "next", flow: "credentials", expiresAt: 1234,
  form: {
    title: "Check your phone", description: "Enter the code we sent you.",
    fields: [{ id: "code", label: "Code", type: "secret", autocomplete: "one-time-code", required: true }],
    submitLabel: "Verify",
  },
} as const satisfies LoginContinuation;

test("prefers the challenge form, then the advertised form, then legacy fields", () => {
  const legacy = { ...info, fields: [
    { name: "user", label: "User" }, { name: "pin", label: "PIN", secret: true },
  ] };
  expect(getAuthForm(legacy)).toEqual({ fields: [
    { id: "user", label: "User", type: "text", required: true },
    { id: "pin", label: "PIN", type: "secret", required: true },
  ] });
  const provider = { ...legacy, form };
  const challenge = { challengeId: "first", flow: "credentials", expiresAt: 1234 };
  expect(getAuthForm(provider, challenge)).toBe(form);
  expect(getAuthForm(provider, { ...challenge, form: next.form })).toBe(next.form);
  expect(getAuthForm(info)).toBeUndefined();
  for (const flow of ["redirect", "device_code", "extension"]) {
    expect(getAuthForm({ ...provider, flow })).toBeUndefined();
    expect(getAuthForm(provider, { ...challenge, flow })).toBeUndefined();
  }
});

test("a continuation replaces the first form and cannot carry a login token", async () => {
  const complete: AuthScopeProvider["completeLogin"] = async () => next;
  const step = await complete({ caller: "plugin:client" }, { challengeId: "first", payload: {} });
  if (step.status !== "continue") throw new Error("Expected another step");
  const current = getAuthForm({ ...info, form }, step)!;
  expect(current).toEqual(next.form);
  expect(isAuthFormPayload(current, { code: "001234" })).toBe(true);
  expect(isAuthFormPayload(current, { code: 1234 })).toBe(false);
  expect(isAuthFormPayload(current, { code: "001234", key: "previous password" })).toBe(false);
  for (const invalid of [{ ...step, form: undefined }, { ...step, token: "unexpected" }]) {
    // @ts-expect-error Malformed continuations must also fail at runtime.
    expect(() => getAuthForm({ ...info, form }, invalid)).toThrow(TypeError);
  }
});

test("accepts only declared string values, preserves spaces and checks required and select fields", () => {
  const input = { account: "alice@example.com", key: "  pass phrase  " };
  expect(isAuthFormPayload(form, input)).toBe(true);
  expect(isAuthFormPayload(form, { ...input, domain: "staff" })).toBe(true);
  expect(input.key).toBe("  pass phrase  ");
  for (const invalid of [
    null, [], {}, { ...input, account: "" }, { ...input, key: false }, { ...input, domain: "admin" },
    { ...input, extra: "secret" }, Object.create(input), { ...input, get key() { throw new Error(); } },
  ]) expect(isAuthFormPayload(form, invalid)).toBe(false);
});

test("rejects ambiguous fields, embedded values, executable properties and invalid hints without echoing secrets", () => {
  const [user, secret, select] = form.fields;
  const option = select.options[0];
  for (const fields of [
    [], [user, user], [{ ...user, id: "__proto__" }], [{ ...user, id: "constructor" }],
    [{ ...user, label: " " }], [{ ...user, required: 1 }], [{ ...user, type: "html" }],
    [{ ...secret, value: "private" }], [{ ...secret, default: "private" }],
    [{ ...user, autocomplete: "current-password" }], [{ ...secret, autocomplete: "email" }],
    [{ ...select, options: [] }], [{ ...select, options: [option, option] }],
    [{ ...select, options: [{ ...option, label: "" }] }], [{ ...secret, options: [] }],
    [{ ...secret, get type() { throw new Error("private"); } }],
    Object.assign([user], { toJSON: () => "private" }),
  ]) expect(() => assertAuthForm({ fields })).toThrow("Invalid sign-in form.");
  expect(() => assertAuthForm({ ...form, action: "private" })).toThrow(TypeError);
  expect(() => getAuthForm({ ...info, fields: [{ name: "x", label: "X" }], form: { fields: [] } })).toThrow(TypeError);
});
