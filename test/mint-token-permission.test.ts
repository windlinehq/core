import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { PluginContext } from "@windline/sdk";
import {
  coreDbPath,
  decodeUserIdSegment,
  encodeUserIdSegment,
  isValidPermissionNode,
  mintTokenPermissionNode,
  nodeMatches,
  startCore,
  type StartCoreOptions,
} from "../src/index";
import { openPermissionsStore } from "../src/permissions-store";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

async function withCore<T>(
  options: StartCoreOptions,
  run: (core: Awaited<ReturnType<typeof startCore>>) => T | Promise<T>,
): Promise<T> {
  const core = await startCore(options);
  try {
    return await run(core);
  } finally {
    await core.stop();
  }
}

const contextPlugin = `
  export let context;
  export default { init(value) { context = value; } };
`;

async function pluginContext(directory: string): Promise<PluginContext> {
  const { context } = await loadPlugin(directory);
  expect(context).toBeDefined();
  return context;
}

test("encodes and decodes user id segments canonically and rejects invalid or non-canonical inputs", () => {
  expect(encodeUserIdSegment("a@b")).toBe("a_40b");
  expect(encodeUserIdSegment("a_b")).toBe("a_5Fb");
  expect(encodeUserIdSegment("user:1")).toBe("user_3A1");
  expect(encodeUserIdSegment("plain-user-123")).toBe("plain-user-123");
  expect(encodeUserIdSegment("a.b")).toBe("a_2Eb");

  const roundTripCases = [
    "root",
    "plain-123",
    "a@b",
    "a_b",
    "org:team:user@example.com",
    "mixed.id_1:2@3-4",
    "caf\u00e9",
    "\u4e2d\u6587",
    "astral-\u{1f680}-id",
    "with space",
  ];

  for (const userId of roundTripCases) {
    const segment = encodeUserIdSegment(userId);
    expect(decodeUserIdSegment(segment)).toBe(userId);
    const node = mintTokenPermissionNode(userId);
    expect(node).toBe(`authentication.${segment}.mintToken`);
    expect(isValidPermissionNode(node)).toBe(true);
    expect(nodeMatches("authentication.*", node)).toBe(true);
    expect(nodeMatches("*", node)).toBe(true);
  }

  expect(() => encodeUserIdSegment("")).toThrow(/non-empty/);
  expect(() => encodeUserIdSegment("\ud800")).toThrow(/surrogate/);
  expect(() => encodeUserIdSegment("a\udfffb")).toThrow(/surrogate/);
  expect(() => decodeUserIdSegment("")).toThrow(/non-empty/);

  const invalidSegments = [
    "a_5fb", // lowercase hex
    "a_4a", // lowercase hex
    "_61", // escaped literal 'a'
    "_41", // escaped literal 'A'
    "_30", // escaped literal '0'
    "_2D", // escaped literal '-'
    "a_", // truncated escape
    "a_4", // truncated escape
    "a_ZZ", // invalid hex
    "_FF", // invalid UTF-8
    "_C3", // truncated multi-byte UTF-8
    "_C0_AF", // overlong UTF-8
    "_ED_A0_80", // UTF-8 encoded surrogate
    "a@b", // unescaped disallowed char
    "a.b", // unescaped dot
  ];

  for (const segment of invalidSegments) {
    expect(() => decodeUserIdSegment(segment)).toThrow();
  }
});

test("auto-grants mintToken on user creation and backfills existing users once without resurrecting revocations", async () => {
  await withTempHome(async (home) => {
    // Simulate a pre-migration database (PRAGMA user_version = 0) with existing users lacking the grant.
    const dbPath = coreDbPath(home);
    mkdirSync(dirname(dbPath), { recursive: true });
    const raw = new Database(dbPath, { create: true });
    try {
      raw.exec(`
        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          display_name TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE user_permissions (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          node TEXT NOT NULL,
          effect TEXT NOT NULL CHECK (effect IN ('allow', 'deny')),
          PRIMARY KEY (user_id, node, effect)
        );
        INSERT INTO users (id, display_name, created_at) VALUES
          ('root', 'Root', 1),
          ('legacy-user', 'Legacy', 2),
          ('org:user@1', 'Special', 3);
        INSERT INTO user_permissions (user_id, node, effect) VALUES ('root', '*', 'allow');
      `);
    } finally {
      raw.close();
    }

    // First open runs the backfill migration for all existing users including root.
    const store1 = openPermissionsStore(home);
    try {
      expect(store1.getUserPermissions("root").allow).toContain("authentication.root.mintToken");
      expect(store1.getUserPermissions("legacy-user").allow).toEqual([
        "authentication.legacy-user.mintToken",
      ]);
      expect(store1.getUserGroups("legacy-user")).toEqual([]);
      expect(store1.getUserPermissions("org:user@1").allow).toEqual([
        "authentication.org_3Auser_401.mintToken",
      ]);

      // Creating a new user auto-grants its user-level node with no group.
      store1.createUser("new:user_2");
      expect(store1.getUserPermissions("new:user_2").allow).toEqual([
        "authentication.new_3Auser_5F2.mintToken",
      ]);
      expect(store1.getUserGroups("new:user_2")).toEqual([]);

      // Admin deliberately revokes the grant for legacy-user.
      store1.revokeUserPermission("legacy-user", "authentication.legacy-user.mintToken");
      expect(store1.getUserPermissions("legacy-user").allow).toEqual([]);
    } finally {
      store1.close();
    }

    // Reopening the store is idempotent and does not resurrect the revoked grant.
    const store2 = openPermissionsStore(home);
    try {
      expect(store2.getUserPermissions("legacy-user").allow).toEqual([]);
      expect(store2.getUserPermissions("root").allow).toContain("authentication.root.mintToken");
      expect(store2.getUserPermissions("org:user@1").allow).toEqual([
        "authentication.org_3Auser_401.mintToken",
      ]);
      expect(store2.getUserPermissions("new:user_2").allow).toEqual([
        "authentication.new_3Auser_5F2.mintToken",
      ]);
    } finally {
      store2.close();
    }
  });
});

test("enforces per-user mintToken permissions for self, others, wildcards, denies, and legacy tokens.mint", async () => {
  await withTempHome(async (home) => {
    const dir = await writePlugin(home, "auth-client", {}, contextPlugin);
    await withCore({ home }, async (core) => {
      const { permissions: admin, tokens: hostTokens } = core;
      const { permissions: p, tokens } = await pluginContext(dir);

      admin.createUser("user-a");
      admin.createUser("user-b");
      admin.createUser("broad-issuer");
      admin.createUser("legacy-holder");

      expect(p.mintTokenNode("user-a")).toBe("authentication.user-a.mintToken");
      expect(admin.mintTokenNode("org:user@1")).toBe("authentication.org_3Auser_401.mintToken");

      const tokenA = hostTokens.mint({ userId: "user-a" });
      const tokenBroad = hostTokens.mint({ userId: "broad-issuer" });
      const tokenLegacy = hostTokens.mint({ userId: "legacy-holder" });

      // A user can mint a token for self.
      const selfMinted = tokens.mint({ userId: "user-a", actor: { token: tokenA.token } });
      expect(selfMinted.userId).toBe("user-a");
      expect(tokens.verify(selfMinted.token).userId).toBe("user-a");

      // A user cannot mint for another user without a broader grant.
      expect(() =>
        tokens.mint({ userId: "user-b", actor: { token: tokenA.token } }),
      ).toThrow(/missing "authentication\.user-b\.mintToken"/);

      // A plain tokens.mint grant no longer allows minting for others or for self without the new node.
      admin.grantUserPermission("legacy-holder", "tokens.mint");
      expect(() =>
        tokens.mint({ userId: "user-b", actor: { token: tokenLegacy.token } }),
      ).toThrow(/missing "authentication\.user-b\.mintToken"/);

      admin.revokeUserPermission("legacy-holder", p.mintTokenNode("legacy-holder"));
      expect(() =>
        tokens.mint({ userId: "legacy-holder", actor: { token: tokenLegacy.token } }),
      ).toThrow(/missing "authentication\.legacy-holder\.mintToken"/);

      // A holder of authentication.* can mint for other users.
      admin.grantUserPermission("broad-issuer", "authentication.*");
      const mintedForB = tokens.mint({ userId: "user-b", actor: { token: tokenBroad.token } });
      expect(mintedForB.userId).toBe("user-b");

      // Account-access check still prevents broad-issuer from minting for a user with extra grants it lacks.
      admin.grantUserPermission("user-b", "tools.exec");
      expect(() =>
        tokens.mint({ userId: "user-b", actor: { token: tokenBroad.token } }),
      ).toThrow(/missing "tools\.exec"/);

      // Denying the node blocks self-minting.
      admin.denyUserPermission("user-a", p.mintTokenNode("user-a"));
      expect(() =>
        tokens.mint({ userId: "user-a", actor: { token: tokenA.token } }),
      ).toThrow(/missing "authentication\.user-a\.mintToken"/);
    });
  });
});

test("supports user ids containing colons, at signs, underscores, and dots end to end", async () => {
  await withTempHome(async (home) => {
    const dir = await writePlugin(home, "auth-client", {}, contextPlugin);
    await withCore({ home }, async (core) => {
      const { permissions: admin, tokens: hostTokens } = core;
      const { permissions: p, tokens } = await pluginContext(dir);

      const specialId = "tenant:user_1@example.org";
      const expectedNode = "authentication.tenant_3Auser_5F1_40example_2Eorg.mintToken";

      admin.createUser(specialId);
      admin.createUser("issuer");
      admin.grantUserPermission("issuer", "authentication.*");

      expect(p.mintTokenNode(specialId)).toBe(expectedNode);
      expect(admin.getUserPermissions(specialId).allow).toEqual([expectedNode]);

      // Self-minting works via attached principal and via token.
      admin.attachPrincipal("plugin:auth-client", specialId);
      const mintedViaPrincipal = tokens.mint({ userId: specialId });
      expect(mintedViaPrincipal.userId).toBe(specialId);
      expect(tokens.verify(mintedViaPrincipal.token).userId).toBe(specialId);

      const mintedViaToken = tokens.mint({
        userId: specialId,
        actor: { token: mintedViaPrincipal.token },
      });
      expect(mintedViaToken.userId).toBe(specialId);

      // Delegation subset with the exact encoded node works; subset without it fails.
      const allowedDelegation = tokens.signDelegation({
        token: mintedViaPrincipal.token,
        plugin: "auth-client",
        permissions: [expectedNode],
      });
      expect(
        tokens.mint({ userId: specialId, actor: { delegation: allowedDelegation.delegation } }).userId,
      ).toBe(specialId);

      const narrowDelegation = tokens.signDelegation({
        token: mintedViaPrincipal.token,
        plugin: "auth-client",
        permissions: ["tools.read"],
      });
      expect(() =>
        tokens.mint({ userId: specialId, actor: { delegation: narrowDelegation.delegation } }),
      ).toThrow(/Permission denied/);

      // Holder of authentication.* can mint for the special user id.
      const issuerToken = hostTokens.mint({ userId: "issuer" });
      expect(tokens.mint({ userId: specialId, actor: { token: issuerToken.token } }).userId).toBe(
        specialId,
      );

      // Denying the exact encoded node blocks self-minting.
      admin.denyUserPermission(specialId, expectedNode);
      expect(() => tokens.mint({ userId: specialId })).toThrow(/Permission denied/);
    });
  });
});
