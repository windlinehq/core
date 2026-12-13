import type { AdminActor } from "../core.js";
import type { ScopeProvider, UserId } from "../shared.js";

export const AUTH_SCOPE_REF = "auth@1" as const;

export type AuthFlowKind = "credentials" | "redirect" | "device_code" | (string & {});

export interface AuthCredentialField {
  name: string;
  label: string;
  secret?: boolean;
}

export interface AuthProviderInfo {
  id: string;
  label: string;
  flow: AuthFlowKind;
  fields?: AuthCredentialField[];
}

export interface BeginLoginInput {
  identifier?: string;
  redirectUri?: string;
  metadata?: Record<string, unknown>;
}

export interface BeginLoginResult {
  challengeId: string;
  flow: AuthFlowKind;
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
  completeLogin(input: CompleteLoginInput): Promise<LoginResult>;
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
