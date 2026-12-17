import type { AuthForm, AuthProviderInfo, BeginLoginResult, LoginContinuation } from "./scopes/auth.js";

function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Reflect.ownKeys(value).every(key => {
    if (typeof key !== "string" || !keys.includes(key)) return false;
    const prop = Object.getOwnPropertyDescriptor(value, key);
    return prop?.enumerable && "value" in prop;
  });
}

function list(value: unknown): value is unknown[] {
  if (!Array.isArray(value) || !value.length || Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    const prop = Object.getOwnPropertyDescriptor(value, i);
    if (!prop?.enumerable || !("value" in prop)) return false;
  }
  return true;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function optionalText(value: unknown): boolean {
  return value === undefined || text(value);
}

function invalid(): never {
  // Never echo a provider's input. A malformed form could contain a credential.
  throw new TypeError("Invalid sign-in form.");
}

const fieldKeys = ["id", "type", "label", "description", "required", "autocomplete", "options"];

/** Check the public schema before rendering it or exposing it to a browser. */
export function assertAuthForm(form: unknown): asserts form is AuthForm {
  if (!record(form, ["title", "description", "fields", "submitLabel"]) ||
      !optionalText(form.title) || !optionalText(form.description) || !optionalText(form.submitLabel) ||
      !list(form.fields)) invalid();

  const ids = new Set<string>();
  for (const field of form.fields) {
    if (!record(field, fieldKeys) ||
        !text(field.id) || !/^[A-Za-z0-9_.-]+$/.test(field.id) ||
        field.id in Object.prototype || field.id === "prototype" || ids.has(field.id) ||
        !text(field.label) || !optionalText(field.description) ||
        (field.required !== undefined && typeof field.required !== "boolean")) invalid();
    ids.add(field.id);

    if (field.type === "select") {
      if ("autocomplete" in field || !list(field.options)) invalid();
      const values = new Set<string>();
      for (const option of field.options) {
        if (!record(option, ["value", "label"]) || !text(option.label) ||
            !text(option.value) || values.has(option.value)) invalid();
        values.add(option.value);
      }
    } else {
      if ("options" in field || (field.type !== "text" && field.type !== "email" && field.type !== "secret")) invalid();
      const hint = field.autocomplete;
      if (hint === undefined || hint === "off") continue;
      if (field.type === "secret") {
        if (hint !== "current-password" && hint !== "one-time-code") invalid();
      } else if (hint !== "username" && hint !== "email") invalid();
    }
  }
}

/** Resolve a single step. A continuation must never fall back to the original password form. */
export function getAuthForm(
  provider: AuthProviderInfo,
  step?: BeginLoginResult | LoginContinuation,
): AuthForm | undefined {
  if ((step?.flow ?? provider.flow) !== "credentials") return undefined;
  let form = step?.form;
  if (step?.status === "continue" && (form === undefined || "token" in step)) invalid();
  if (form === undefined) form = provider.form;
  if (form === undefined && provider.fields !== undefined) {
    if (!list(provider.fields)) invalid();
    form = {
      fields: provider.fields.map(field => {
        if (!record(field, ["name", "label", "secret"]) ||
            (field.secret !== undefined && typeof field.secret !== "boolean")) invalid();
        return { id: field.name, label: field.label, type: field.secret ? "secret" : "text", required: true };
      }),
    };
  }
  if (form !== undefined) assertAuthForm(form);
  return form;
}

/** Structural check only. The provider must verify credentials and enforce challenge state. */
export function isAuthFormPayload(form: AuthForm, payload: unknown): payload is Record<string, string> {
  assertAuthForm(form);
  if (!record(payload, form.fields.map(field => field.id))) return false;
  return form.fields.every(field => {
    if (!Object.hasOwn(payload, field.id)) return !field.required;
    const value = payload[field.id];
    if (typeof value !== "string") return false;
    if (value === "") return !field.required;
    return field.type !== "select" || field.options.some(option => option.value === value);
  });
}
