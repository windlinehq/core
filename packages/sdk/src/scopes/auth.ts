import type { AdminActor } from "../core.js";
import type { ScopeProvider, UserId } from "../shared.js";

export const AUTH_SCOPE_REF = "auth@1" as const;

export type AuthFlowKind = "credentials" | "redirect" | "device_code" | (string & {});

/** Field IDs are the keys in completeLogin's payload. All values, including codes, are strings. */
export type AuthFormField = {
  id: string;
  label: string;
  description?: string;
  required?: boolean;
} & (
  | { type: "text" | "email"; autocomplete?: "username" | "email" | "off" }
  | { type: "secret"; autocomplete?: "current-password" | "one-time-code" | "off" }
  | { type: "select"; options: readonly { value: string; label: string }[] }
);

/** Plain text and field definitions only. Submitted values never belong in a form. */
export interface AuthForm {
  title?: string;
  description?: string;
  fields: readonly AuthFormField[];
  submitLabel?: string;
}

/** @deprecated Use AuthFormField for new providers. */
export interface AuthCredentialField {
  name: string;
  label: string;
  secret?: boolean;
}

export interface AuthProviderInfo {
  id: string;
  label: string;
  flow: AuthFlowKind;
  form?: AuthForm;
  /** @deprecated Fallback for older credentials providers. */
  fields?: AuthCredentialField[];
}

export interface BeginLoginInput {
  identifier?: string;
  redirectUri?: string;
  metadata?: Record<string, unknown>;
}

export interface BeginLoginResult {
  status?: never;
  challengeId: string;
  flow: AuthFlowKind;
  /** Overrides the advertised form for this challenge only. */
  form?: AuthForm;
  authorizeUrl?: string;
  userCode?: string;
  verificationUri?: string;
  expiresAt: number;
}

export interface CompleteLoginInput {
  challengeId?: string;
  payload: Record<string, unknown>;
}

/** Returned only directly to the caller of completeLogin; never placed in event payloads or end-hook results. */
export interface LoginResult {
  /** Older providers omit the status on success. */
  status?: "authenticated";
  token: string;
  tokenId: string;
  userId: UserId;
  provider: string;
  externalId: string;
  authenticatedAt: number;
  expiresAt: number;
  provisioned?: boolean;
  metadata?: Record<string, unknown>;
}

/** A fresh, single-use challenge. No session exists until the provider returns LoginResult. */
export interface LoginContinuation {
  status: "continue";
  challengeId: string;
  expiresAt: number;
  flow: "credentials";
  form: AuthForm;
  token?: never;
}

export type CompleteLoginResult = LoginResult | LoginContinuation;

export interface AttachUserInput {
  userId: UserId;
  externalId: string;
  actor?: AdminActor;
}

export interface DetachUserInput {
  userId: UserId;
  externalId?: string;
  actor?: AdminActor;
}

/** Consumer-facing method signatures for auth@1. */
export interface AuthScope {
  describe(): Promise<AuthProviderInfo>;
  beginLogin(input?: BeginLoginInput): Promise<BeginLoginResult>;
  completeLogin(input: CompleteLoginInput): Promise<CompleteLoginResult>;
  attachUser(input: AttachUserInput): Promise<void>;
  detachUser(input: DetachUserInput): Promise<void>;
}

/** Provider-side implementation contract for auth@1 (leading CallInfo stamped by core). */
export type AuthScopeProvider = ScopeProvider<AuthScope>;

/** Redacted public payload for auth@1:AuthVerify. */
export interface AuthVerifyEvent {
  userId: UserId;
  provider: string;
  externalId: string;
  provisioned?: boolean;
  caller: string;
}

/** Optional redacted end-hook result metadata for auth@1:AuthVerify (never includes raw token). */
export interface AuthVerifyEndResult {
  tokenId: string;
  userId: UserId;
  expiresAt: number;
}

/** Redacted public payload for auth@1:AuthFail. */
export interface AuthFailEvent {
  provider: string;
  reason: string;
  caller: string;
}

export interface AuthEventMap {
  AuthVerify: AuthVerifyEvent;
  AuthFail: AuthFailEvent;
}

export const AUTH_EVENTS = Object.freeze({
  AuthVerify: "auth@1:AuthVerify",
  AuthFail: "auth@1:AuthFail",
} as const);

export const AUTH_EDITABLE_FIELDS = Object.freeze({
  "auth@1:AuthVerify": Object.freeze([] as readonly string[]),
  "auth@1:AuthFail": Object.freeze([] as readonly string[]),
} as const);
