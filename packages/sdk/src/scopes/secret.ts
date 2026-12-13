import type { DelegationProof, ScopeProvider, UserId } from "../shared.js";

export const SECRET_SCOPE_REF = "secret@1" as const;

/** Default maximum secret payload size in bytes (64 KiB of UTF-8 or decoded binary bytes). */
export const SECRET_MAX_VALUE_BYTES = 65_536;

export type SecretId = string;
export type SecretName = string;
export type SecretVersion = number;

export type SecretScope =
  | { kind: "plugin"; plugin: string }
  | { kind: "user"; userId: UserId }
  | { kind: "plugin_user"; plugin: string; userId: UserId };

/**
 * Mutually exclusive selectors for get, getMetadata, delete, and rotate.
 * Supplying both id and name, id with scope, or neither rejects with SECRET_INVALID_SELECTOR.
 */
export type SecretSelector =
  | { id: SecretId; name?: never; scope?: never }
  | { name: SecretName; scope?: SecretScope; id?: never };

/** Non-sensitive handle safe to store in config, pass in tool arguments, or emit in events. */
export interface SecretRef {
  readonly id: SecretId;
  readonly name: SecretName;
  readonly scope: SecretScope;
  readonly version?: SecretVersion;
  readonly provider?: string;
}

/** Non-sensitive metadata returned by put, getMetadata, list, and rotate. Never contains SecretValue. */
export interface SecretMetadata {
  readonly id: SecretId;
  readonly name: SecretName;
  readonly provider: string;
  readonly scope: SecretScope;
  readonly version: SecretVersion;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly rotatedAt?: string;
  readonly expiresAt?: string;
  readonly description?: string;
  readonly labels?: Readonly<Record<string, string>>;
}

/** JSON-safe base64-encoded binary secret payload. */
export interface SecretBinaryValue {
  data: string;
  mimeType: string;
}

/** Raw secret payload returned only by direct get() calls. */
export type SecretValue = string | SecretBinaryValue;

export type SecretErrorCode =
  | "SECRET_NOT_FOUND"
  | "SECRET_AMBIGUOUS"
  | "SECRET_PERMISSION_DENIED"
  | "SECRET_CONFLICT"
  | "SECRET_INVALID_NAME"
  | "SECRET_INVALID_SELECTOR"
  | "SECRET_VALUE_TOO_LARGE"
  | "SECRET_EXPIRED"
  | "SECRET_CANCELLED"
  | "SECRET_BACKEND_UNAVAILABLE";

export const SECRET_ERROR_CODES = Object.freeze({
  SECRET_NOT_FOUND: "SECRET_NOT_FOUND",
  SECRET_AMBIGUOUS: "SECRET_AMBIGUOUS",
  SECRET_PERMISSION_DENIED: "SECRET_PERMISSION_DENIED",
  SECRET_CONFLICT: "SECRET_CONFLICT",
  SECRET_INVALID_NAME: "SECRET_INVALID_NAME",
  SECRET_INVALID_SELECTOR: "SECRET_INVALID_SELECTOR",
  SECRET_VALUE_TOO_LARGE: "SECRET_VALUE_TOO_LARGE",
  SECRET_EXPIRED: "SECRET_EXPIRED",
  SECRET_CANCELLED: "SECRET_CANCELLED",
  SECRET_BACKEND_UNAVAILABLE: "SECRET_BACKEND_UNAVAILABLE",
} as const satisfies Record<SecretErrorCode, SecretErrorCode>);

export interface SecretErrorOptions {
  provider?: string;
  secretId?: SecretId;
  secretName?: SecretName;
  cause?: unknown;
}

/** Structured error thrown by secret@1 providers and config secret resolvers. */
export class SecretError extends Error {
  readonly code: SecretErrorCode;
  readonly provider?: string;
  readonly secretId?: SecretId;
  readonly secretName?: SecretName;

  constructor(code: SecretErrorCode, message: string, options?: SecretErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SecretError";
    this.code = code;
    if (options?.provider !== undefined) this.provider = options.provider;
    if (options?.secretId !== undefined) this.secretId = options.secretId;
    if (options?.secretName !== undefined) this.secretName = options.secretName;
  }
}

const SECRET_ERROR_CODE_SET = new Set<string>(Object.values(SECRET_ERROR_CODES));

export function isSecretError(value: unknown): value is SecretError {
  if (value instanceof SecretError) return true;
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { code?: unknown; message?: unknown };
  return (
    typeof candidate.code === "string" &&
    SECRET_ERROR_CODE_SET.has(candidate.code) &&
    typeof candidate.message === "string"
  );
}

export interface PutSecretInput {
  name: SecretName;
  value: SecretValue;
  scope?: SecretScope;
  ownerUserId?: UserId;
  delegation?: DelegationProof;
  description?: string;
  labels?: Record<string, string>;
  expiresAt?: string;
  ifNotExists?: boolean;
}

export type GetSecretInput = SecretSelector & {
  version?: SecretVersion;
  ownerUserId?: UserId;
  delegation?: DelegationProof;
};

export type GetSecretMetadataInput = SecretSelector & {
  version?: SecretVersion;
  ownerUserId?: UserId;
  delegation?: DelegationProof;
};

export interface GetSecretResult {
  readonly metadata: SecretMetadata;
  readonly value: SecretValue;
}

export interface ListSecretsFilter {
  scope?: SecretScope;
  prefix?: string;
  labels?: Record<string, string>;
  ownerUserId?: UserId;
  delegation?: DelegationProof;
}

export type DeleteSecretInput = SecretSelector & {
  ownerUserId?: UserId;
  delegation?: DelegationProof;
};

export interface DeleteSecretResult {
  deleted: boolean;
}

export type RotateSecretInput = SecretSelector & {
  newValue: SecretValue;
  expiresAt?: string;
  expectedVersion?: SecretVersion;
  ownerUserId?: UserId;
  delegation?: DelegationProof;
};

export interface SecretProviderInfo {
  readonly id: string;
  readonly label: string;
  readonly readOnly?: boolean;
  readonly supportsVersioning?: boolean;
}

/** Consumer-facing method signatures for secret@1. */
export interface SecretScopeMethods {
  put(input: PutSecretInput): Promise<SecretMetadata>;
  get(input: GetSecretInput): Promise<GetSecretResult>;
  getMetadata(input: GetSecretMetadataInput): Promise<SecretMetadata | null>;
  list(filter?: ListSecretsFilter): Promise<SecretMetadata[]>;
  delete(input: DeleteSecretInput): Promise<DeleteSecretResult>;
  rotate(input: RotateSecretInput): Promise<SecretMetadata>;
  describe?(): Promise<SecretProviderInfo>;
}

/** Provider-side implementation contract for secret@1 (leading CallInfo stamped by core). */
export type SecretScopeProvider = ScopeProvider<SecretScopeMethods>;

/** Redacted public payload for secret@1:SecretRead. */
export interface SecretReadEvent {
  provider: string;
  id?: SecretId;
  name?: SecretName;
  scope: SecretScope;
  version?: SecretVersion;
  caller: string;
  ownerUserId?: UserId;
}

/** Redacted public payload for secret@1:SecretWrite. */
export interface SecretWriteEvent {
  provider: string;
  operation: "put" | "rotate";
  id?: SecretId;
  name: SecretName;
  scope: SecretScope;
  expiresAt?: string;
  caller: string;
  ownerUserId?: UserId;
}

/** Redacted public payload for secret@1:SecretDelete. */
export interface SecretDeleteEvent {
  provider: string;
  id?: SecretId;
  name?: SecretName;
  scope: SecretScope;
  caller: string;
  ownerUserId?: UserId;
}

/** Redacted public payload for secret@1:SecretRotated. */
export interface SecretRotatedEvent {
  provider: string;
  id: SecretId;
  name: SecretName;
  scope: SecretScope;
  oldVersion: SecretVersion;
  newVersion: SecretVersion;
  rotatedAt: string;
  caller: string;
}

export interface SecretEventMap {
  SecretRead: SecretReadEvent;
  SecretWrite: SecretWriteEvent;
  SecretDelete: SecretDeleteEvent;
  SecretRotated: SecretRotatedEvent;
}

export const SECRET_EVENTS = Object.freeze({
  SecretRead: "secret@1:SecretRead",
  SecretWrite: "secret@1:SecretWrite",
  SecretDelete: "secret@1:SecretDelete",
  SecretRotated: "secret@1:SecretRotated",
} as const);

export const SECRET_EDITABLE_FIELDS = Object.freeze({
  "secret@1:SecretRead": Object.freeze([] as readonly string[]),
  "secret@1:SecretWrite": Object.freeze([] as readonly string[]),
  "secret@1:SecretDelete": Object.freeze([] as readonly string[]),
  "secret@1:SecretRotated": Object.freeze([] as readonly string[]),
} as const);
