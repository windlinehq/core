import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  AuthAttachment,
  CoreGroup,
  CoreUser,
  PermissionLists,
} from "@windline/sdk";
import { assertValidPermissionNode, evaluatePermission, mintTokenPermissionNode } from "./permissions-match";

export const ROOT_USER_ID = "root";

const ENTITY_ID_RE = /^[a-zA-Z0-9._:@-]+$/;

export interface TokenSource {
  readonly provider?: string;
  readonly externalId?: string;
  readonly parentTokenId?: string;
}

export interface TokenRow {
  readonly id: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly label: string | null;
  readonly createdAt: number;
  readonly expiresAt: number | null;
  readonly revokedAt: number | null;
}

export interface PermissionsStore {
  readonly dbPath: string;
  close(): void;
  transaction(edit: () => void): void;

  getUser(id: string): CoreUser | null;
  listUsers(): CoreUser[];
  createUser(id: string, displayName?: string): CoreUser;
  deleteUser(id: string): boolean;

  getGroup(id: string): CoreGroup | null;
  listGroups(): CoreGroup[];
  createGroup(id: string, displayName?: string): CoreGroup;
  deleteGroup(id: string): boolean;
  getGroupMembers(groupId: string): string[];

  addUserToGroup(userId: string, groupId: string): void;
  removeUserFromGroup(userId: string, groupId: string): void;
  getUserGroups(userId: string): string[];

  attachPrincipal(principal: string, userId: string): void;
  detachPrincipal(principal: string): boolean;
  resolvePrincipal(principal: string): string | null;

  attachAuth(userId: string, provider: string, externalId: string): AuthAttachment;
  detachAuth(provider: string, externalId: string): boolean;
  resolveAuthAttachment(provider: string, externalId: string): string | null;
  listAuthAttachments(userId: string): AuthAttachment[];

  getUserPermissions(userId: string): PermissionLists;
  getGroupPermissions(groupId: string): PermissionLists;
  grantUserPermission(userId: string, node: string): void;
  revokeUserPermission(userId: string, node: string): void;
  denyUserPermission(userId: string, node: string): void;
  removeUserDeny(userId: string, node: string): void;
  grantGroupPermission(groupId: string, node: string): void;
  revokeGroupPermission(groupId: string, node: string): void;
  denyGroupPermission(groupId: string, node: string): void;
  removeGroupDeny(groupId: string, node: string): void;

  getEffectiveLists(userId: string): { allow: string[]; deny: string[] };
  hasPermission(userId: string, node: string): boolean;

  insertToken(row: TokenRow, source?: TokenSource): void;
  revokeProviderTokens(userId: string, provider: string, externalId: string | undefined, now: number): number;
  findTokenByHash(hash: string): TokenRow | null;
  findTokenById(id: string): TokenRow | null;
  revokeTokenById(id: string, now: number): boolean;
  revokeTokenByHash(hash: string, now: number): boolean;
  isDelegationRevoked(delegationId: string): boolean;
  revokeDelegation(delegationId: string, userId: string, now: number): boolean;
}

export function coreDbPath(home: string): string {
  return join(home, "data", "core.sqlite");
}

function assertValidEntityId(id: string, kind: "user" | "group"): void {
  if (typeof id !== "string" || !ENTITY_ID_RE.test(id)) {
    throw new Error(`Invalid ${kind} id ${JSON.stringify(id)}.`);
  }
}

function assertNonEmptyString(value: string, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim()) {
    throw new Error(`Invalid ${label}: must be a non-empty trimmed string.`);
  }
}

interface RawUserRow {
  id: string;
  display_name: string | null;
  created_at: number;
}

interface RawAuthAttachmentRow {
  user_id: string;
  provider: string;
  external_id: string;
  created_at: number;
}

interface RawPermissionRow {
  node: string;
  effect: string;
}

interface RawTokenRow {
  id: string;
  user_id: string;
  token_hash: string;
  label: string | null;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
}

function toCoreUser(row: RawUserRow): CoreUser {
  return {
    id: row.id,
    displayName: row.display_name,
    createdAt: row.created_at,
  };
}

function toCoreGroup(row: RawUserRow): CoreGroup {
  return {
    id: row.id,
    displayName: row.display_name,
    createdAt: row.created_at,
  };
}

function toAuthAttachment(row: RawAuthAttachmentRow): AuthAttachment {
  return {
    userId: row.user_id,
    provider: row.provider,
    externalId: row.external_id,
    createdAt: row.created_at,
  };
}

function toTokenRow(row: RawTokenRow): TokenRow {
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    label: row.label,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

function splitPermissionRows(rows: readonly RawPermissionRow[]): { allow: string[]; deny: string[] } {
  const allow: string[] = [];
  const deny: string[] = [];
  for (const row of rows) {
    if (row.effect === "allow") {
      allow.push(row.node);
    } else if (row.effect === "deny") {
      deny.push(row.node);
    }
  }
  return { allow, deny };
}

export function openPermissionsStore(home: string): PermissionsStore {
  const dbPath = coreDbPath(home);
  mkdirSync(dirname(dbPath), { recursive: true });
  if (!lstatSync(dirname(dbPath)).isDirectory()) throw new Error("Expected data/ to be a directory.");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = lstatSync(dbPath + suffix, { throwIfNoEntry: false });
    if (file && !file.isFile()) throw new Error(`Expected a regular file at ${dbPath + suffix}.`);
  }

  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA journal_mode = WAL;");
  // Persist permission changes and revocations before acknowledging the commit.
  db.exec("PRAGMA synchronous = FULL;");

  db.transaction(() => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      display_name TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY,
      display_name TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_groups (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, group_id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_groups_group_id ON user_groups(group_id);

    CREATE TABLE IF NOT EXISTS principals (
      principal TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auth_attachments (
      provider TEXT NOT NULL,
      external_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (provider, external_id)
    );
    CREATE INDEX IF NOT EXISTS idx_auth_attachments_user_id ON auth_attachments(user_id);

    CREATE TABLE IF NOT EXISTS user_permissions (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      node TEXT NOT NULL,
      effect TEXT NOT NULL CHECK (effect IN ('allow', 'deny')),
      PRIMARY KEY (user_id, node, effect)
    );

    CREATE TABLE IF NOT EXISTS group_permissions (
      group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      node TEXT NOT NULL,
      effect TEXT NOT NULL CHECK (effect IN ('allow', 'deny')),
      PRIMARY KEY (group_id, node, effect)
    );

    CREATE TABLE IF NOT EXISTS tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      label TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_tokens_user_id ON tokens(user_id);

    CREATE TABLE IF NOT EXISTS token_auth (
      token_id TEXT PRIMARY KEY REFERENCES tokens(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      external_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_token_auth_identity ON token_auth(provider, external_id);

    CREATE TABLE IF NOT EXISTS revoked_delegations (
      delegation_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      revoked_at INTEGER NOT NULL
    );
    `);

    const now = Date.now();
    db.query("INSERT OR IGNORE INTO users (id, display_name, created_at) VALUES (?, ?, ?)").run(
      ROOT_USER_ID,
      "Root",
      now,
    );
    db.query("INSERT OR IGNORE INTO user_permissions (user_id, node, effect) VALUES (?, ?, ?)").run(
      ROOT_USER_ID,
      "*",
      "allow",
    );

    const USER_MINT_TOKEN_MIGRATION_VERSION = 1;
    const versionRow = db.query("PRAGMA user_version").get() as { user_version: number } | null;
    if ((versionRow?.user_version ?? 0) < USER_MINT_TOKEN_MIGRATION_VERSION) {
      const users = db.query("SELECT id FROM users").all() as { id: string }[];
      const grant = db.query(
        "INSERT OR IGNORE INTO user_permissions (user_id, node, effect) VALUES (?, ?, 'allow')",
      );
      for (const { id } of users) {
        grant.run(id, mintTokenPermissionNode(id));
      }
      db.exec(`PRAGMA user_version = ${USER_MINT_TOKEN_MIGRATION_VERSION};`);
    }
  }).immediate();

  function requireUser(userId: string): void {
    const row = db.query("SELECT id FROM users WHERE id = ?").get(userId);
    if (!row) {
      throw new Error(`User ${JSON.stringify(userId)} does not exist.`);
    }
  }

  function requireGroup(groupId: string): void {
    const row = db.query("SELECT id FROM groups WHERE id = ?").get(groupId);
    if (!row) {
      throw new Error(`Group ${JSON.stringify(groupId)} does not exist.`);
    }
  }

  // The binding and the token must commit together, serialized with detach and revocation.
  const insertToken = db.transaction((row: TokenRow, source?: TokenSource) => {
    let { provider, externalId } = source ?? {};
    if (source?.parentTokenId) {
      const parent = db.query(
        `SELECT a.provider, a.external_id FROM tokens t LEFT JOIN token_auth a ON t.id = a.token_id
         WHERE t.id = ? AND t.user_id = ? AND t.revoked_at IS NULL`,
      ).get(source.parentTokenId, row.userId) as { provider: string | null; external_id: string | null } | null;
      if (!parent) throw new Error("Minting token is invalid or revoked.");
      // A user can mint another token for themselves. It must keep the same login origin.
      if (parent.provider !== null) {
        if ((provider !== undefined && provider !== parent.provider) ||
            (externalId !== undefined && externalId !== parent.external_id)) {
          throw new Error("Cannot change the login identity of a derived token.");
        }
        provider = parent.provider;
        externalId = parent.external_id!;
      }
    }

    if (provider !== undefined) {
      if (externalId === undefined) {
        const matches = db.query(
          "SELECT external_id FROM auth_attachments WHERE user_id = ? AND provider = ? LIMIT 2",
        ).all(row.userId, provider) as { external_id: string }[];
        if (matches.length !== 1) throw new Error("Expected one attached identity. Supply a verified externalId.");
        externalId = matches[0].external_id;
      } else {
        assertNonEmptyString(externalId, "external id");
        if (store.resolveAuthAttachment(provider, externalId) !== row.userId) {
          throw new Error("Auth identity is not attached to this user.");
        }
      }
    }

    db.query(
      `INSERT INTO tokens (id, user_id, token_hash, label, created_at, expires_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.id, row.userId, row.tokenHash, row.label, row.createdAt, row.expiresAt, row.revokedAt);
    if (provider !== undefined) {
      db.query("INSERT INTO token_auth (token_id, provider, external_id) VALUES (?, ?, ?)")
        .run(row.id, provider, externalId!);
    }
  });

  const detachAuth = db.transaction((provider: string, externalId: string) => {
    const userId = store.resolveAuthAttachment(provider, externalId);
    if (userId === null) return false;
    store.revokeProviderTokens(userId, provider, externalId, Date.now());
    db.query("DELETE FROM auth_attachments WHERE provider = ? AND external_id = ?").run(provider, externalId);
    return true;
  });

  const store: PermissionsStore = {
    dbPath,

    close() {
      db.close();
    },

    transaction(edit) {
      db.transaction(edit).immediate();
    },

    getUser(id: string): CoreUser | null {
      const row = db
        .query("SELECT id, display_name, created_at FROM users WHERE id = ?")
        .get(id) as RawUserRow | null;
      return row ? toCoreUser(row) : null;
    },

    listUsers(): CoreUser[] {
      const rows = db
        .query("SELECT id, display_name, created_at FROM users ORDER BY id ASC")
        .all() as RawUserRow[];
      return rows.map(toCoreUser);
    },

    createUser(id: string, displayName?: string): CoreUser {
      assertValidEntityId(id, "user");
      const existing = db.query("SELECT id FROM users WHERE id = ?").get(id);
      if (existing) {
        throw new Error(`User ${JSON.stringify(id)} already exists.`);
      }
      const createdAt = Date.now();
      const name = displayName ?? null;
      const insertUserAndGrant = db.transaction(() => {
        db.query("INSERT INTO users (id, display_name, created_at) VALUES (?, ?, ?)").run(
          id,
          name,
          createdAt,
        );
        db.query(
          "INSERT OR IGNORE INTO user_permissions (user_id, node, effect) VALUES (?, ?, 'allow')",
        ).run(id, mintTokenPermissionNode(id));
      });
      insertUserAndGrant();
      return { id, displayName: name, createdAt };
    },

    deleteUser(id: string): boolean {
      if (id === ROOT_USER_ID) {
        throw new Error(`Cannot delete built-in user ${JSON.stringify(ROOT_USER_ID)}.`);
      }
      const result = db.query("DELETE FROM users WHERE id = ?").run(id);
      return result.changes > 0;
    },

    getGroup(id: string): CoreGroup | null {
      const row = db
        .query("SELECT id, display_name, created_at FROM groups WHERE id = ?")
        .get(id) as RawUserRow | null;
      return row ? toCoreGroup(row) : null;
    },

    listGroups(): CoreGroup[] {
      const rows = db
        .query("SELECT id, display_name, created_at FROM groups ORDER BY id ASC")
        .all() as RawUserRow[];
      return rows.map(toCoreGroup);
    },

    createGroup(id: string, displayName?: string): CoreGroup {
      assertValidEntityId(id, "group");
      const existing = db.query("SELECT id FROM groups WHERE id = ?").get(id);
      if (existing) {
        throw new Error(`Group ${JSON.stringify(id)} already exists.`);
      }
      const createdAt = Date.now();
      const name = displayName ?? null;
      db.query("INSERT INTO groups (id, display_name, created_at) VALUES (?, ?, ?)").run(
        id,
        name,
        createdAt,
      );
      return { id, displayName: name, createdAt };
    },

    deleteGroup(id: string): boolean {
      const result = db.query("DELETE FROM groups WHERE id = ?").run(id);
      return result.changes > 0;
    },

    getGroupMembers(groupId: string): string[] {
      const rows = db
        .query("SELECT user_id FROM user_groups WHERE group_id = ? ORDER BY user_id ASC")
        .all(groupId) as { user_id: string }[];
      return rows.map((r) => r.user_id);
    },

    addUserToGroup(userId: string, groupId: string): void {
      requireUser(userId);
      requireGroup(groupId);
      db.query("INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (?, ?)").run(
        userId,
        groupId,
      );
    },

    removeUserFromGroup(userId: string, groupId: string): void {
      db.query("DELETE FROM user_groups WHERE user_id = ? AND group_id = ?").run(userId, groupId);
    },

    getUserGroups(userId: string): string[] {
      const rows = db
        .query("SELECT group_id FROM user_groups WHERE user_id = ? ORDER BY group_id ASC")
        .all(userId) as { group_id: string }[];
      return rows.map((r) => r.group_id);
    },

    attachPrincipal(principal: string, userId: string): void {
      assertNonEmptyString(principal, "principal");
      requireUser(userId);
      const existing = db
        .query("SELECT user_id FROM principals WHERE principal = ?")
        .get(principal) as { user_id: string } | null;
      if (existing) {
        if (existing.user_id === userId) {
          return;
        }
        throw new Error(
          `Principal ${JSON.stringify(principal)} is already attached to user ${JSON.stringify(existing.user_id)}.`,
        );
      }
      db.query("INSERT INTO principals (principal, user_id, created_at) VALUES (?, ?, ?)").run(
        principal,
        userId,
        Date.now(),
      );
    },

    detachPrincipal(principal: string): boolean {
      const result = db.query("DELETE FROM principals WHERE principal = ?").run(principal);
      return result.changes > 0;
    },

    resolvePrincipal(principal: string): string | null {
      const row = db
        .query("SELECT user_id FROM principals WHERE principal = ?")
        .get(principal) as { user_id: string } | null;
      return row ? row.user_id : null;
    },

    attachAuth(userId: string, provider: string, externalId: string): AuthAttachment {
      requireUser(userId);
      assertNonEmptyString(provider, "auth provider");
      assertNonEmptyString(externalId, "external id");
      const existing = db
        .query("SELECT user_id FROM auth_attachments WHERE provider = ? AND external_id = ?")
        .get(provider, externalId) as { user_id: string } | null;
      if (existing) {
        throw new Error(
          `Auth attachment (${JSON.stringify(provider)}, ${JSON.stringify(externalId)}) is already attached to user ${JSON.stringify(existing.user_id)}.`,
        );
      }
      const createdAt = Date.now();
      db.query(
        "INSERT INTO auth_attachments (provider, external_id, user_id, created_at) VALUES (?, ?, ?, ?)",
      ).run(provider, externalId, userId, createdAt);
      return { userId, provider, externalId, createdAt };
    },

    detachAuth(provider, externalId) {
      return detachAuth.immediate(provider, externalId);
    },

    resolveAuthAttachment(provider: string, externalId: string): string | null {
      const row = db
        .query("SELECT user_id FROM auth_attachments WHERE provider = ? AND external_id = ?")
        .get(provider, externalId) as { user_id: string } | null;
      return row ? row.user_id : null;
    },

    listAuthAttachments(userId: string): AuthAttachment[] {
      const rows = db
        .query(
          "SELECT user_id, provider, external_id, created_at FROM auth_attachments WHERE user_id = ? ORDER BY provider ASC, external_id ASC",
        )
        .all(userId) as RawAuthAttachmentRow[];
      return rows.map(toAuthAttachment);
    },

    getUserPermissions(userId: string): PermissionLists {
      const rows = db
        .query(
          "SELECT node, effect FROM user_permissions WHERE user_id = ? ORDER BY node ASC",
        )
        .all(userId) as RawPermissionRow[];
      return splitPermissionRows(rows);
    },

    getGroupPermissions(groupId: string): PermissionLists {
      const rows = db
        .query(
          "SELECT node, effect FROM group_permissions WHERE group_id = ? ORDER BY node ASC",
        )
        .all(groupId) as RawPermissionRow[];
      return splitPermissionRows(rows);
    },

    grantUserPermission(userId: string, node: string): void {
      requireUser(userId);
      assertValidPermissionNode(node);
      db.query(
        "INSERT OR IGNORE INTO user_permissions (user_id, node, effect) VALUES (?, ?, 'allow')",
      ).run(userId, node);
    },

    revokeUserPermission(userId: string, node: string): void {
      assertValidPermissionNode(node);
      db.query(
        "DELETE FROM user_permissions WHERE user_id = ? AND node = ? AND effect = 'allow'",
      ).run(userId, node);
    },

    denyUserPermission(userId: string, node: string): void {
      if (userId === ROOT_USER_ID) {
        throw new Error(`Cannot deny permissions on built-in user ${JSON.stringify(ROOT_USER_ID)}.`);
      }
      requireUser(userId);
      assertValidPermissionNode(node);
      db.query(
        "INSERT OR IGNORE INTO user_permissions (user_id, node, effect) VALUES (?, ?, 'deny')",
      ).run(userId, node);
    },

    removeUserDeny(userId: string, node: string): void {
      assertValidPermissionNode(node);
      db.query(
        "DELETE FROM user_permissions WHERE user_id = ? AND node = ? AND effect = 'deny'",
      ).run(userId, node);
    },

    grantGroupPermission(groupId: string, node: string): void {
      requireGroup(groupId);
      assertValidPermissionNode(node);
      db.query(
        "INSERT OR IGNORE INTO group_permissions (group_id, node, effect) VALUES (?, ?, 'allow')",
      ).run(groupId, node);
    },

    revokeGroupPermission(groupId: string, node: string): void {
      assertValidPermissionNode(node);
      db.query(
        "DELETE FROM group_permissions WHERE group_id = ? AND node = ? AND effect = 'allow'",
      ).run(groupId, node);
    },

    denyGroupPermission(groupId: string, node: string): void {
      requireGroup(groupId);
      assertValidPermissionNode(node);
      db.query(
        "INSERT OR IGNORE INTO group_permissions (group_id, node, effect) VALUES (?, ?, 'deny')",
      ).run(groupId, node);
    },

    removeGroupDeny(groupId: string, node: string): void {
      assertValidPermissionNode(node);
      db.query(
        "DELETE FROM group_permissions WHERE group_id = ? AND node = ? AND effect = 'deny'",
      ).run(groupId, node);
    },

    getEffectiveLists(userId: string): { allow: string[]; deny: string[] } {
      const userRows = db
        .query("SELECT node, effect FROM user_permissions WHERE user_id = ?")
        .all(userId) as RawPermissionRow[];
      const groupRows = db
        .query(
          `SELECT gp.node, gp.effect
           FROM group_permissions gp
           INNER JOIN user_groups ug ON ug.group_id = gp.group_id
           WHERE ug.user_id = ?`,
        )
        .all(userId) as RawPermissionRow[];

      const allowSet = new Set<string>();
      const denySet = new Set<string>();

      for (const row of [...userRows, ...groupRows]) {
        if (row.effect === "allow") {
          allowSet.add(row.node);
        } else if (row.effect === "deny") {
          denySet.add(row.node);
        }
      }

      return {
        allow: [...allowSet].sort(),
        deny: [...denySet].sort(),
      };
    },

    hasPermission(userId: string, node: string): boolean {
      assertValidPermissionNode(node);
      const user = db.query("SELECT id FROM users WHERE id = ?").get(userId);
      if (!user) {
        return false;
      }
      if (userId === ROOT_USER_ID) {
        return true;
      }
      const { allow, deny } = store.getEffectiveLists(userId);
      return evaluatePermission(userId, node, allow, deny);
    },

    insertToken(row, source) {
      insertToken.immediate(row, source);
    },

    revokeProviderTokens(userId, provider, externalId, timestamp) {
      assertNonEmptyString(provider, "auth provider");
      if (externalId !== undefined) assertNonEmptyString(externalId, "external id");
      return db.query(
        `UPDATE tokens SET revoked_at = ?
         WHERE user_id = ? AND revoked_at IS NULL AND id IN (
           SELECT token_id FROM token_auth WHERE provider = ? AND (? IS NULL OR external_id = ?)
         )`,
      ).run(timestamp, userId, provider, externalId ?? null, externalId ?? null).changes;
    },

    findTokenByHash(hash: string): TokenRow | null {
      const row = db
        .query(
          "SELECT id, user_id, token_hash, label, created_at, expires_at, revoked_at FROM tokens WHERE token_hash = ?",
        )
        .get(hash) as RawTokenRow | null;
      return row ? toTokenRow(row) : null;
    },

    findTokenById(id: string): TokenRow | null {
      const row = db
        .query(
          "SELECT id, user_id, token_hash, label, created_at, expires_at, revoked_at FROM tokens WHERE id = ?",
        )
        .get(id) as RawTokenRow | null;
      return row ? toTokenRow(row) : null;
    },

    revokeTokenById(id: string, now: number): boolean {
      const result = db
        .query("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
        .run(now, id);
      return result.changes > 0;
    },

    revokeTokenByHash(hash: string, now: number): boolean {
      const result = db
        .query("UPDATE tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
        .run(now, hash);
      return result.changes > 0;
    },

    isDelegationRevoked(delegationId: string): boolean {
      const row = db
        .query("SELECT delegation_id FROM revoked_delegations WHERE delegation_id = ?")
        .get(delegationId);
      return row !== null;
    },

    revokeDelegation(delegationId: string, userId: string, now: number): boolean {
      requireUser(userId);
      const result = db
        .query(
          "INSERT OR IGNORE INTO revoked_delegations (delegation_id, user_id, revoked_at) VALUES (?, ?, ?)",
        )
        .run(delegationId, userId, now);
      return result.changes > 0;
    },
  };

  return store;
}
