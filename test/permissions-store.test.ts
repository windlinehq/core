import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertValidPermissionNode,
  evaluatePermission,
  isValidPermissionNode,
  nodeMatches,
  nodesOverlap,
} from "../src/permissions-match";
import {
  ROOT_USER_ID,
  coreDbPath,
  openPermissionsStore,
  type PermissionsStore,
} from "../src/permissions-store";
import {
  DEFAULT_TOKEN_MAX_TTL_MS,
  DEFAULT_TOKEN_TTL_MS,
  createTokenManager,
} from "../src/tokens";

const tempDirs: string[] = [];
const openStores: PermissionsStore[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "windline-perms-test-"));
  tempDirs.push(dir);
  return dir;
}

function createStore(home: string): PermissionsStore {
  const store = openPermissionsStore(home);
  openStores.push(store);
  return store;
}

afterEach(() => {
  while (openStores.length > 0) {
    const store = openStores.pop();
    try {
      store?.close();
    } catch {
      // ignore already closed
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("permissions-match", () => {
  test("validates well-formed nodes and rejects malformed nodes", () => {
    const valid = [
      "*",
      "foo",
      "foo.bar",
      "foo.bar.baz",
      "foo.*",
      "foo.bar.*",
      "a_b.c-d.e1",
    ];
    for (const node of valid) {
      expect(isValidPermissionNode(node)).toBe(true);
      expect(() => assertValidPermissionNode(node)).not.toThrow();
    }

    const invalid = [
      "",
      ".foo",
      "foo.",
      "foo..bar",
      "foo.*.bar",
      "*.foo",
      "foo*",
      "**",
      ".*",
      "foo bar",
      "foo.bar ",
      " foo.bar",
    ];

    for (const node of invalid) {
      expect(isValidPermissionNode(node)).toBe(false);
      expect(() => assertValidPermissionNode(node)).toThrow();
    }
  });

  test("matches wildcards and exact nodes accurately", () => {
    expect(nodeMatches("*", "foo")).toBe(true);
    expect(nodeMatches("*", "foo.bar.baz")).toBe(true);
    expect(nodeMatches("*", "*")).toBe(true);

    expect(nodeMatches("foo.*", "foo.a")).toBe(true);
    expect(nodeMatches("foo.*", "foo.a.b")).toBe(true);
    expect(nodeMatches("foo.*", "foo.*")).toBe(true);
    expect(nodeMatches("foo.*", "foo.a.*")).toBe(true);

    expect(nodeMatches("foo.*", "foo")).toBe(false);
    expect(nodeMatches("foo.*", "foobar.a")).toBe(false);
    expect(nodeMatches("foo.*", "bar.a")).toBe(false);

    expect(nodeMatches("foo.bar", "foo.bar")).toBe(true);
    expect(nodeMatches("foo.bar", "foo.bar.baz")).toBe(false);
    expect(nodeMatches("foo.bar", "foo.*")).toBe(false);
  });

  test("nodesOverlap and evaluatePermission enforce deny-wins including wildcard queries", () => {
    expect(nodesOverlap("tools.exec", "tools.read")).toBe(false);
    expect(nodesOverlap("tools.*", "tools.read")).toBe(true);
    expect(nodesOverlap("tools.exec", "tools.*")).toBe(true);

    expect(evaluatePermission("member", "tools.read", ["tools.*"], ["tools.exec"])).toBe(true);
    expect(evaluatePermission("member", "tools.exec", ["tools.*"], ["tools.exec"])).toBe(false);
    // Specific deny prevents holding the broader wildcard
    expect(evaluatePermission("member", "tools.*", ["tools.*"], ["tools.exec"])).toBe(false);
    // Wildcard deny beats specific allow
    expect(evaluatePermission("member", "tools.read", ["tools.read"], ["tools.*"])).toBe(false);
    // Root is always allowed even if denies are passed
    expect(evaluatePermission("root", "tools.exec", [], ["*"])).toBe(true);
  });
});

describe("permissions-store", () => {
  test("hardcoded root user is always allowed, cannot be deleted or denied, and can attach auth", () => {
    const home = createTempHome();
    const store = createStore(home);

    const root = store.getUser(ROOT_USER_ID);
    expect(root).not.toBeNull();
    expect(root?.id).toBe("root");
    expect(store.hasPermission("root", "anything.at.all")).toBe(true);

    expect(() => store.deleteUser("root")).toThrow();
    expect(() => store.denyUserPermission("root", "tools.exec")).toThrow();

    // Even if placed in a group that denies "*", root is still allowed
    store.createGroup("blocked");
    store.denyGroupPermission("blocked", "*");
    store.addUserToGroup("root", "blocked");
    expect(store.hasPermission("root", "tools.exec")).toBe(true);

    // Root can attach to auth@1 providers
    const att = store.attachAuth("root", "github", "gh-root-1");
    expect(att.userId).toBe("root");
    expect(store.resolveAuthAttachment("github", "gh-root-1")).toBe("root");
    expect(store.listAuthAttachments("root")).toHaveLength(1);
  });

  test("enforces deny-wins across user and multiple groups", () => {
    const home = createTempHome();
    const store = createStore(home);

    store.createUser("member", "Member");
    store.createGroup("group-a");
    store.createGroup("group-b");
    store.addUserToGroup("member", "group-a");
    store.addUserToGroup("member", "group-b");

    // Group A allows, Group B denies -> deny
    store.grantGroupPermission("group-a", "tools.read");
    store.denyGroupPermission("group-b", "tools.read");
    expect(store.hasPermission("member", "tools.read")).toBe(false);

    // User allows, Group denies -> deny
    store.grantUserPermission("member", "tools.read");
    expect(store.hasPermission("member", "tools.read")).toBe(false);

    // Remove group deny -> allowed
    store.removeGroupDeny("group-b", "tools.read");
    expect(store.hasPermission("member", "tools.read")).toBe(true);

    // User denies, Group allows -> deny
    store.denyUserPermission("member", "tools.read");
    expect(store.hasPermission("member", "tools.read")).toBe(false);

    // Wildcard allow + specific deny blocks both the denied node and the wildcard itself
    store.grantGroupPermission("group-a", "fs.*");
    store.denyGroupPermission("group-b", "fs.write");
    expect(store.hasPermission("member", "fs.read")).toBe(true);
    expect(store.hasPermission("member", "fs.write")).toBe(false);
    expect(store.hasPermission("member", "fs.*")).toBe(false);

    // Non-existent user is denied
    expect(store.hasPermission("ghost", "fs.read")).toBe(false);
  });

  test("auth attachments allow multiple providers per user and reject duplicate (provider, externalId)", () => {
    const home = createTempHome();
    const store = createStore(home);

    store.createUser("member");
    store.createUser("alternate");

    store.attachAuth("member", "github", "1001");
    store.attachAuth("member", "discord", "9999");

    expect(store.resolveAuthAttachment("github", "1001")).toBe("member");
    expect(store.resolveAuthAttachment("discord", "9999")).toBe("member");
    expect(store.listAuthAttachments("member")).toHaveLength(2);

    // Duplicate (provider, externalId) rejected for same or different user
    expect(() => store.attachAuth("alternate", "github", "1001")).toThrow();
    expect(() => store.attachAuth("member", "github", "1001")).toThrow();

    expect(store.detachAuth("github", "1001")).toBe(true);
    expect(store.resolveAuthAttachment("github", "1001")).toBeNull();
  });

  test("principals reject attaching to a different user", () => {
    const home = createTempHome();
    const store = createStore(home);

    store.createUser("member");
    store.createUser("alternate");

    store.attachPrincipal("cli:member", "member");
    expect(store.resolvePrincipal("cli:member")).toBe("member");
    // Idempotent for same user
    store.attachPrincipal("cli:member", "member");
    // Rejected for different user
    expect(() => store.attachPrincipal("cli:member", "alternate")).toThrow();

    expect(store.detachPrincipal("cli:member")).toBe(true);
    expect(store.resolvePrincipal("cli:member")).toBeNull();
  });
});

describe("tokens and delegations", () => {
  test("mints, hashes in SQLite, verifies, expires, and revokes opaque tokens", () => {
    const home = createTempHome();
    const store = createStore(home);
    store.createUser("member");

    let currentTime = 1_700_000_000_000;
    const tokens = createTokenManager({
      home,
      store,
      now: () => currentTime,
    });

    const minted = tokens.mint({ userId: "member", ttlMs: 60_000, label: "test-tok" });
    expect(minted.token.startsWith("wlt_")).toBe(true);
    expect(minted.userId).toBe("member");
    expect(minted.expiresAt).toBe(currentTime + 60_000);

    // Ensure raw token is NOT stored in SQLite
    const rawDb = new Database(coreDbPath(home), { readonly: true });
    try {
      const row = rawDb
        .query("SELECT id, token_hash FROM tokens WHERE id = ?")
        .get(minted.tokenId) as { id: string; token_hash: string };
      expect(row.token_hash).not.toBe(minted.token);
      expect(row.token_hash).toHaveLength(64);
      expect(row.token_hash).toBe(createHash("sha256").update(minted.token).digest("hex"));
    } finally {
      rawDb.close();
    }

    const verified = tokens.verify(minted.token);
    expect(verified.userId).toBe("member");
    expect(verified.tokenId).toBe(minted.tokenId);

    // Reject invalid TTLs
    expect(() => tokens.mint({ userId: "member", ttlMs: 0 })).toThrow();
    expect(() => tokens.mint({ userId: "member", ttlMs: -100 })).toThrow();
    expect(() => tokens.mint({ userId: "member", ttlMs: DEFAULT_TOKEN_MAX_TTL_MS + 1 })).toThrow();

    // Expiry via injected clock
    currentTime += 60_000;
    expect(() => tokens.verify(minted.token)).toThrow(/expired/i);

    // Revoke by ID
    const minted2 = tokens.mint({ userId: "member", ttlMs: DEFAULT_TOKEN_TTL_MS });
    expect(tokens.findTokenOwner(minted2.tokenId)).toEqual({
      tokenId: minted2.tokenId,
      userId: "member",
    });
    expect(tokens.revoke(minted2.tokenId)).toBe(true);
    expect(() => tokens.verify(minted2.token)).toThrow(/revoked/i);

    // Revoke by raw token
    const minted3 = tokens.mint({ userId: "member", ttlMs: DEFAULT_TOKEN_TTL_MS });
    expect(tokens.revoke(minted3.token)).toBe(true);
    expect(() => tokens.verify(minted3.token)).toThrow(/revoked/i);
  });

  test("ensureRootCliToken persists across calls with 0600 mode on POSIX", () => {
    const home = createTempHome();
    const store = createStore(home);
    const tokens = createTokenManager({ home, store });

    const first = tokens.ensureRootCliToken();
    const second = tokens.ensureRootCliToken();
    expect(first).toBe(second);

    const verified = tokens.verify(first);
    expect(verified.userId).toBe("root");
    expect(verified.expiresAt).toBeNull();

    if (process.platform !== "win32") {
      const tokenPath = join(home, "data", "root-cli.token");
      const mode = statSync(tokenPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  test("signs, verifies, caps expiry, and revokes Ed25519 delegations", () => {
    const home = createTempHome();
    const store = createStore(home);
    store.createUser("member");

    let currentTime = 1_700_000_000_000;
    const tokens = createTokenManager({
      home,
      store,
      now: () => currentTime,
    });

    if (process.platform !== "win32") {
      const keyPath = join(home, "data", "core-delegation.key");
      const mode = statSync(keyPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const userToken = tokens.mint({ userId: "member", ttlMs: 120_000 });

    // Delegation expiry is capped to token expiry
    const signed = tokens.signDelegation({
      token: userToken.token,
      plugin: "agent",
      permissions: ["tools.read", "fs.*"],
      ttlMs: 300_000,
    });
    expect(signed.userId).toBe("member");
    expect(signed.plugin).toBe("agent");
    expect(signed.expiresAt).toBe(userToken.expiresAt);
    expect(signed.delegation.startsWith("wld1.")).toBe(true);

    // Verify with expectedPlugin and expectedCaller (including nested caller)
    const verified = tokens.verifyDelegation(signed.delegation, {
      expectedPlugin: "agent",
      expectedCaller: "plugin:agent:sub",
    });
    expect(verified.userId).toBe("member");
    expect(verified.plugin).toBe("agent");
    expect(verified.permissions).toEqual(["tools.read", "fs.*"]);
    expect(Object.getPrototypeOf(verified)).toBeNull();
    expect(Object.isFrozen(verified)).toBe(true);

    // Reject wrong plugin or caller
    expect(() =>
      tokens.verifyDelegation(signed.delegation, { expectedPlugin: "other" }),
    ).toThrow(/plugin mismatch/i);
    expect(() =>
      tokens.verifyDelegation(signed.delegation, { expectedCaller: "plugin:other:sub" }),
    ).toThrow(/caller mismatch/i);
    expect(() =>
      tokens.verifyDelegation(signed.delegation, { expectedCaller: "not-a-plugin" }),
    ).toThrow(/invalid caller/i);

    // Reject tampered payload
    const parts = signed.delegation.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        v: 1,
        id: signed.id,
        userId: "root",
        plugin: "agent",
        issuedAt: signed.issuedAt,
        expiresAt: signed.expiresAt,
      }),
      "utf8",
    ).toString("base64url");
    expect(() =>
      tokens.verifyDelegation(`${parts[0]}.${tamperedPayload}.${parts[2]}`),
    ).toThrow(/signature/i);

    // Reject forged signature
    expect(() =>
      tokens.verifyDelegation(`${parts[0]}.${parts[1]}.${Buffer.alloc(64, 1).toString("base64url")}`),
    ).toThrow(/signature/i);

    // Revoke delegation
    expect(tokens.revokeDelegation(signed.id, "member")).toBe(true);
    expect(() => tokens.verifyDelegation(signed.delegation)).toThrow(/revoked/i);

    // Sign a second delegation and let it expire
    const signed2 = tokens.signDelegation({
      token: userToken.token,
      plugin: "agent",
      ttlMs: 10_000,
    });
    currentTime += 10_000;
    expect(() => tokens.verifyDelegation(signed2.delegation)).toThrow(/expired/i);

    // Reject signing with revoked user token
    tokens.revoke(userToken.tokenId);
    expect(() =>
      tokens.signDelegation({
        token: userToken.token,
        plugin: "agent",
      }),
    ).toThrow(/revoked/i);

    // Reject signing with invalid user token
    expect(() =>
      tokens.signDelegation({
        token: "wlt_invalid",
        plugin: "agent",
      }),
    ).toThrow(/invalid token/i);
  });
});

test("delegations stay bound to the original login throughout their lifetime", () => {
  const home = createTempHome();
  const store = createStore(home);
  const userId = "member";
  store.createUser(userId);
  let time = 100;
  const tokens = createTokenManager({ home, store, now: () => time });
  const login = tokens.mint({ userId });
  const { delegation } = tokens.signDelegation({ token: login.token, plugin: "agent" });
  time--;
  expect(() => tokens.verifyDelegation(delegation)).toThrow(/not yet valid/);
  time++;
  expect(tokens.verifyDelegation(delegation).userId).toBe(userId);
  tokens.revoke(login.tokenId);
  expect(() => tokens.verifyDelegation(delegation)).toThrow(/revoked/);

  const replacement = tokens.mint({ userId });
  const next = tokens.signDelegation({ token: replacement.token, plugin: "agent" });
  expect(tokens.verifyDelegation(next.delegation).userId).toBe(userId);
  store.deleteUser(userId);
  store.createUser(userId);
  expect(() => tokens.verifyDelegation(next.delegation)).toThrow(/signing token/);
});

test("refuses a signing key for another algorithm", () => {
  const home = createTempHome();
  const store = createStore(home);
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
  writeFileSync(join(home, "data", "core-delegation.key"), key.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  expect(() => createTokenManager({ home, store })).toThrow(/Ed25519/);
});

test("refuses linked secrets on disk and checks owner-only modes on Unix", () => {
  const home = createTempHome();
  const store = createStore(home);
  const tokens = createTokenManager({ home, store });
  tokens.ensureRootCliToken();
  for (const [file, load] of [
    ["core-delegation.key", () => createTokenManager({ home, store })],
    ["root-cli.token", () => tokens.ensureRootCliToken()],
  ] as const) {
    const path = join(home, "data", file);
    if (process.platform !== "win32") {
      chmodSync(path, 0o644);
      expect(load).toThrow(/owner-only/);
    }
    rmSync(path);
    symlinkSync("missing", path);
    expect(load).toThrow();
  }
});

test("verification and revocation reject noncanonical delegation signatures", () => {
  const home = createTempHome();
  const store = createStore(home);
  const tokens = createTokenManager({ home, store });
  const { token } = tokens.mint({ userId: "root" });
  const { delegation } = tokens.signDelegation({ token, plugin: "agent" });
  const padded = delegation + "==";
  expect(() => tokens.verifyDelegation(padded)).toThrow(/signature/);
  expect(tokens.inspectDelegationUnverifiedOwner(padded)).toBeNull();
  expect(tokens.revokeDelegation(padded, "root")).toBe(false);
  expect(tokens.verifyDelegation(delegation).plugin).toBe("agent");
});

test("invalid clock readings cannot bypass token or delegation expiry", () => {
  const home = createTempHome();
  const store = createStore(home);
  let time = 100;
  const tokens = createTokenManager({ home, store, now: () => time });
  const { token } = tokens.mint({ userId: "root" });
  const { delegation } = tokens.signDelegation({ token, plugin: "agent" });
  time = 99;
  expect(() => tokens.verify(token)).toThrow(/not yet valid/);
  time = NaN;
  expect(() => tokens.verify(token)).toThrow(/clock/);
  expect(() => tokens.verifyDelegation(delegation)).toThrow(/clock/);
  expect(() => tokens.mint({ userId: "root" })).toThrow(/clock/);
});

test("opening an older store keeps unattributed logins separate from new provider logins", () => {
  const home = createTempHome();
  const original = openPermissionsStore(home);
  const login = { userId: "member", label: "local" };
  let legacy;
  try {
    original.createUser(login.userId);
    original.attachAuth(login.userId, "local", "alice");
    legacy = createTokenManager({ home, store: original }).mint(login);
  } finally {
    original.close();
  }
  const old = new Database(coreDbPath(home));
  old.exec("DROP TABLE token_auth");
  old.close();

  const store = createStore(home);
  const tokens = createTokenManager({ home, store });
  const current = tokens.mint(login, { provider: "local", externalId: "alice" });
  expect(store.detachAuth("local", "alice")).toBe(true);
  expect(() => tokens.verify(current.token)).toThrow(/revoked/);
  expect(tokens.verify(legacy.token).userId).toBe("member");
  expect(() => tokens.mint(login, { provider: "local", externalId: "alice" })).toThrow(/not attached/);
});

test("an interrupted detach rolls back its token revocations", () => {
  const home = createTempHome();
  const store = createStore(home);
  store.createUser("member");
  store.attachAuth("member", "local", "alice");
  const tokens = createTokenManager({ home, store });
  const { token } = tokens.mint({ userId: "member" }, { provider: "local", externalId: "alice" });
  const db = new Database(coreDbPath(home));
  try {
    db.exec(`CREATE TRIGGER abort_detach BEFORE DELETE ON auth_attachments
      BEGIN SELECT RAISE(ABORT, 'detach failed'); END;`);
    expect(() => store.detachAuth("local", "alice")).toThrow(/detach failed/);
    expect(store.resolveAuthAttachment("local", "alice")).toBe("member");
    expect(tokens.verify(token).userId).toBe("member");
  } finally {
    db.close();
  }
});
