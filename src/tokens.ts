import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  MintedToken,
  SignDelegationInput,
  SignedDelegation,
  VerifiedDelegation,
  VerifiedToken,
  VerifyDelegationOptions,
} from "@windline/sdk";
import { assertValidPermissionNode } from "./permissions-match";
import { ROOT_USER_ID, type PermissionsStore } from "./permissions-store";

export const DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_TOKEN_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const TOKEN_PREFIX = "wlt_";
const DELEGATION_PREFIX = "wld1";
const PLUGIN_NAME_RE = /^[a-zA-Z0-9._-]+$/;

export interface TokenManagerOptions {
  readonly home: string;
  readonly store: PermissionsStore;
  readonly defaultTtlMs?: number;
  readonly maxTtlMs?: number;
  readonly now?: () => number;
}

export interface TokenManager {
  mint(input: { userId: string; ttlMs?: number; label?: string }): MintedToken;
  verify(rawToken: string): VerifiedToken;
  findTokenOwner(tokenOrId: string): { tokenId: string; userId: string } | null;
  revoke(tokenOrId: string): boolean;
  ensureRootCliToken(): string;
  signDelegation(input: SignDelegationInput): SignedDelegation;
  verifyDelegation(delegation: string, options?: VerifyDelegationOptions): VerifiedDelegation;
  revokeDelegation(delegationId: string, userId: string): boolean;
  inspectDelegationUnverifiedOwner(
    delegationOrId: string,
  ): { delegationId: string; userId: string } | null;
}

interface DelegationClaims {
  v: 1;
  tokenId: string;
  id: string;
  userId: string;
  plugin: string;
  permissions?: string[];
  issuedAt: number;
  expiresAt: number;
}

function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function assertValidPluginName(plugin: string): void {
  if (
    typeof plugin !== "string" ||
    plugin.length === 0 ||
    plugin === "." ||
    plugin === ".." ||
    !PLUGIN_NAME_RE.test(plugin)
  ) {
    throw new Error(`Invalid plugin name ${JSON.stringify(plugin)}.`);
  }
}

function extractPluginFromCaller(caller: string): string {
  if (typeof caller !== "string" || !caller.startsWith("plugin:")) {
    throw new Error(`Invalid caller ${JSON.stringify(caller)}: expected "plugin:<name>".`);
  }
  const rest = caller.slice("plugin:".length);
  const colonIndex = rest.indexOf(":");
  const pluginName = colonIndex === -1 ? rest : rest.slice(0, colonIndex);
  assertValidPluginName(pluginName);
  return pluginName;
}

function writeFileAtomic0600(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
}

function loadOrCreateSigningKey(home: string): { privateKey: KeyObject; publicKey: KeyObject } {
  const keyPath = join(home, "data", "core-delegation.key");
  if (existsSync(keyPath)) {
    const stat = lstatSync(keyPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to load delegation key from symlink: ${keyPath}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Delegation key path is not a regular file: ${keyPath}`);
    }
    const pem = readFileSync(keyPath, "utf8");
    const privateKey = createPrivateKey(pem);
    const publicKey = createPublicKey(privateKey);
    return { privateKey, publicKey };
  }

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  writeFileAtomic0600(keyPath, pem);
  return { privateKey, publicKey };
}

function parseClaims(payloadB64: string): DelegationClaims {
  let raw: unknown;
  try {
    const json = Buffer.from(payloadB64, "base64url").toString("utf8");
    raw = JSON.parse(json);
  } catch {
    throw new Error("Invalid delegation payload.");
  }

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid delegation payload.");
  }

  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1) {
    throw new Error("Unsupported delegation version.");
  }
  if (typeof obj.tokenId !== "string" || !obj.tokenId.startsWith("tok_")) {
    throw new Error("Invalid delegation tokenId.");
  }
  if (typeof obj.id !== "string" || obj.id.length === 0) {
    throw new Error("Invalid delegation id.");
  }
  if (typeof obj.userId !== "string" || obj.userId.length === 0) {
    throw new Error("Invalid delegation userId.");
  }
  if (typeof obj.plugin !== "string") {
    throw new Error("Invalid delegation plugin.");
  }
  assertValidPluginName(obj.plugin);

  if (typeof obj.issuedAt !== "number" || !Number.isFinite(obj.issuedAt)) {
    throw new Error("Invalid delegation issuedAt.");
  }
  if (typeof obj.expiresAt !== "number" || !Number.isFinite(obj.expiresAt)) {
    throw new Error("Invalid delegation expiresAt.");
  }

  let permissions: string[] | undefined;
  if (obj.permissions !== undefined) {
    if (!Array.isArray(obj.permissions) || obj.permissions.length === 0) {
      throw new Error("Invalid delegation permissions.");
    }
    permissions = [];
    for (const node of obj.permissions) {
      if (typeof node !== "string") {
        throw new Error("Invalid delegation permission node.");
      }
      assertValidPermissionNode(node);
      permissions.push(node);
    }
  }

  return {
    v: 1,
    tokenId: obj.tokenId,
    id: obj.id,
    userId: obj.userId,
    plugin: obj.plugin,
    ...(permissions ? { permissions } : {}),
    issuedAt: obj.issuedAt,
    expiresAt: obj.expiresAt,
  };
}

export function createTokenManager(options: TokenManagerOptions): TokenManager {
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TOKEN_TTL_MS;
  const maxTtlMs = options.maxTtlMs ?? DEFAULT_TOKEN_MAX_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const { home, store } = options;

  if (!Number.isFinite(defaultTtlMs) || defaultTtlMs <= 0) {
    throw new Error("defaultTtlMs must be a positive finite number.");
  }
  if (!Number.isFinite(maxTtlMs) || maxTtlMs <= 0) {
    throw new Error("maxTtlMs must be a positive finite number.");
  }
  if (defaultTtlMs > maxTtlMs) {
    throw new Error("defaultTtlMs cannot exceed maxTtlMs.");
  }

  const { privateKey, publicKey } = loadOrCreateSigningKey(home);

  function validateTtl(ttlMs: number | undefined): number {
    const ttl = ttlMs ?? defaultTtlMs;
    if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0) {
      throw new Error("Token TTL must be a positive finite number.");
    }
    if (ttl > maxTtlMs) {
      throw new Error(`Token TTL ${ttl} exceeds maximum allowed TTL ${maxTtlMs}.`);
    }
    return ttl;
  }

  const manager: TokenManager = {
    mint(input: { userId: string; ttlMs?: number; label?: string }): MintedToken {
      const user = store.getUser(input.userId);
      if (!user) {
        throw new Error(`User ${JSON.stringify(input.userId)} does not exist.`);
      }
      const ttl = validateTtl(input.ttlMs);
      const createdAt = now();
      const expiresAt = createdAt + ttl;
      const tokenId = `tok_${randomBytes(16).toString("base64url")}`;
      const rawToken = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
      const tokenHash = hashToken(rawToken);

      store.insertToken({
        id: tokenId,
        userId: input.userId,
        tokenHash,
        label: input.label ?? null,
        createdAt,
        expiresAt,
        revokedAt: null,
      });

      return {
        tokenId,
        token: rawToken,
        userId: input.userId,
        createdAt,
        expiresAt,
      };
    },

    verify(rawToken: string): VerifiedToken {
      if (typeof rawToken !== "string" || !rawToken.startsWith(TOKEN_PREFIX) || rawToken.length <= TOKEN_PREFIX.length) {
        throw new Error("Invalid token.");
      }
      const row = store.findTokenByHash(hashToken(rawToken));
      if (!row) {
        throw new Error("Invalid token.");
      }
      if (row.revokedAt !== null) {
        throw new Error("Token has been revoked.");
      }
      if (row.expiresAt !== null && row.expiresAt <= now()) {
        throw new Error("Token has expired.");
      }
      if (!store.getUser(row.userId)) {
        throw new Error("Invalid token.");
      }
      return {
        tokenId: row.id,
        userId: row.userId,
        expiresAt: row.expiresAt,
      };
    },

    findTokenOwner(tokenOrId: string): { tokenId: string; userId: string } | null {
      if (typeof tokenOrId !== "string" || tokenOrId.length === 0) {
        return null;
      }
      const row = tokenOrId.startsWith(TOKEN_PREFIX)
        ? store.findTokenByHash(hashToken(tokenOrId))
        : store.findTokenById(tokenOrId);
      return row ? { tokenId: row.id, userId: row.userId } : null;
    },

    revoke(tokenOrId: string): boolean {
      if (typeof tokenOrId !== "string" || tokenOrId.length === 0) {
        return false;
      }
      const timestamp = now();
      if (tokenOrId.startsWith(TOKEN_PREFIX)) {
        return store.revokeTokenByHash(hashToken(tokenOrId), timestamp);
      }
      return store.revokeTokenById(tokenOrId, timestamp);
    },

    ensureRootCliToken(): string {
      const tokenPath = join(home, "data", "root-cli.token");
      if (existsSync(tokenPath)) {
        const stat = lstatSync(tokenPath);
        if (stat.isSymbolicLink()) {
          throw new Error(`Refusing to read root CLI token from symlink: ${tokenPath}`);
        }
        if (!stat.isFile()) {
          throw new Error(`Root CLI token path is not a regular file: ${tokenPath}`);
        }
        const existing = readFileSync(tokenPath, "utf8").trim();
        if (existing.length > 0) {
          try {
            const verified = manager.verify(existing);
            if (verified.userId === ROOT_USER_ID) {
              return existing;
            }
          } catch {
            // Existing token is invalid, expired, or revoked; mint a new one below.
          }
        }
      }

      const createdAt = now();
      const tokenId = `tok_${randomBytes(16).toString("base64url")}`;
      const rawToken = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
      store.insertToken({
        id: tokenId,
        userId: ROOT_USER_ID,
        tokenHash: hashToken(rawToken),
        label: "root-cli",
        createdAt,
        expiresAt: null,
        revokedAt: null,
      });
      writeFileAtomic0600(tokenPath, `${rawToken}\n`);
      return rawToken;
    },

    signDelegation(input: SignDelegationInput): SignedDelegation {
      const verified = manager.verify(input.token);
      assertValidPluginName(input.plugin);

      let permissions: string[] | undefined;
      if (input.permissions !== undefined) {
        if (!Array.isArray(input.permissions) || input.permissions.length === 0) {
          throw new Error("Delegation permissions must be a non-empty array when provided.");
        }
        permissions = [];
        for (const node of input.permissions) {
          assertValidPermissionNode(node);
          permissions.push(node);
        }
      }

      const ttl = validateTtl(input.ttlMs);
      const issuedAt = now();
      let expiresAt = issuedAt + ttl;
      if (verified.expiresAt !== null) {
        expiresAt = Math.min(expiresAt, verified.expiresAt);
      }

      const claims: DelegationClaims = {
        v: 1,
        tokenId: verified.tokenId,
        id: `del_${randomBytes(16).toString("base64url")}`,
        userId: verified.userId,
        plugin: input.plugin,
        ...(permissions ? { permissions } : {}),
        issuedAt,
        expiresAt,
      };

      const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
      const signingInput = `${DELEGATION_PREFIX}.${payloadB64}`;
      const sigB64 = sign(null, Buffer.from(signingInput, "utf8"), privateKey).toString("base64url");
      const delegation = `${signingInput}.${sigB64}`;

      return {
        id: claims.id,
        delegation,
        userId: claims.userId,
        plugin: claims.plugin,
        ...(permissions ? { permissions: Object.freeze([...permissions]) } : {}),
        issuedAt: claims.issuedAt,
        expiresAt: claims.expiresAt,
      };
    },

    verifyDelegation(delegation: string, options?: VerifyDelegationOptions): VerifiedDelegation {
      if (typeof delegation !== "string") {
        throw new Error("Invalid delegation format.");
      }
      const parts = delegation.split(".");
      if (parts.length !== 3 || parts[0] !== DELEGATION_PREFIX || !parts[1] || !parts[2]) {
        throw new Error("Invalid delegation format.");
      }

      const signingInput = `${parts[0]}.${parts[1]}`;
      const sigBytes = Buffer.from(parts[2], "base64url");
      let validSig = false;
      try {
        validSig = verify(null, Buffer.from(signingInput, "utf8"), publicKey, sigBytes);
      } catch {
        validSig = false;
      }
      if (!validSig) {
        throw new Error("Invalid delegation signature.");
      }

      const claims = parseClaims(parts[1]);

      const timestamp = now();
      if (claims.issuedAt > timestamp) {
        throw new Error("Delegation is not yet valid.");
      }
      if (claims.expiresAt <= timestamp) {
        throw new Error("Delegation has expired.");
      }
      const parent = store.findTokenById(claims.tokenId);
      if (!parent || parent.userId !== claims.userId || parent.revokedAt !== null ||
          (parent.expiresAt !== null && parent.expiresAt < claims.expiresAt)) {
        throw new Error("Delegation signing token is invalid or revoked.");
      }
      if (store.isDelegationRevoked(claims.id)) {
        throw new Error("Delegation has been revoked.");
      }
      if (!store.getUser(claims.userId)) {
        throw new Error("Delegation user does not exist.");
      }

      if (options?.requireCallerMatch && options.expectedCaller === undefined && options.expectedPlugin === undefined) {
        throw new Error("Delegation requires an expected caller or plugin.");
      }
      if (options?.expectedPlugin !== undefined && claims.plugin !== options.expectedPlugin) {
        throw new Error(
          `Delegation plugin mismatch: expected ${JSON.stringify(options.expectedPlugin)}, got ${JSON.stringify(claims.plugin)}.`,
        );
      }

      if (options?.expectedCaller !== undefined) {
        const callerPlugin = extractPluginFromCaller(options.expectedCaller);
        if (callerPlugin !== claims.plugin) {
          throw new Error(
            `Delegation caller mismatch: caller plugin ${JSON.stringify(callerPlugin)} does not match ${JSON.stringify(claims.plugin)}.`,
          );
        }
      }

      const result = Object.create(null) as Record<string, unknown>;
      result.id = claims.id;
      result.userId = claims.userId;
      result.plugin = claims.plugin;
      if (claims.permissions) {
        result.permissions = Object.freeze([...claims.permissions]);
      }
      result.issuedAt = claims.issuedAt;
      result.expiresAt = claims.expiresAt;
      return Object.freeze(result) as unknown as VerifiedDelegation;
    },

    revokeDelegation(delegationId: string, userId: string): boolean {
      if (typeof delegationId !== "string" || delegationId.length === 0) {
        return false;
      }
      return store.revokeDelegation(delegationId, userId, now());
    },

    inspectDelegationUnverifiedOwner(
      delegationOrId: string,
    ): { delegationId: string; userId: string } | null {
      if (typeof delegationOrId !== "string" || !delegationOrId.startsWith(`${DELEGATION_PREFIX}.`)) {
        return null;
      }
      const parts = delegationOrId.split(".");
      if (parts.length !== 3 || !parts[1] || !parts[2]) {
        return null;
      }
      try {
        const signingInput = `${parts[0]}.${parts[1]}`;
        const sigBytes = Buffer.from(parts[2], "base64url");
        if (!verify(null, Buffer.from(signingInput, "utf8"), publicKey, sigBytes)) {
          return null;
        }
        const claims = parseClaims(parts[1]);
        return { delegationId: claims.id, userId: claims.userId };
      } catch {
        return null;
      }
    },
  };

  return manager;
}
