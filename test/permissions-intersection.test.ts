import { expect, test } from "bun:test";
import type { PluginContext } from "@windline/sdk";
import { startCore, type StartCoreOptions } from "../src/core";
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

test("checkBoth allows when both users hold all nodes and reports which user and node failed", async () => {
  await withTempHome(async (home) => {
    await withCore({ home }, ({ permissions: p }) => {
      p.createUser("trigger-owner");
      p.createUser("session-owner");
      p.grantUserPermission("trigger-owner", "agent.session.write");
      p.grantUserPermission("trigger-owner", "tools.exec");
      p.grantUserPermission("session-owner", "agent.session.write");
      p.grantUserPermission("session-owner", "tools.exec");

      const allowed = p.checkBoth({
        permissions: ["agent.session.write", "tools.exec"],
        first: { userId: "trigger-owner" },
        second: { userId: "session-owner" },
      });
      expect(allowed).toEqual({
        allowed: true,
        userIds: ["trigger-owner", "session-owner"],
      });
      expect(Object.isFrozen(allowed)).toBe(true);
      expect(Object.isFrozen(allowed.userIds)).toBe(true);

      // Session owner lacks the session write node.
      p.revokeUserPermission("session-owner", "agent.session.write");
      const missingSessionWrite = p.checkBoth({
        permissions: ["agent.session.write", "tools.exec"],
        first: { userId: "trigger-owner" },
        second: { userId: "session-owner" },
      });
      expect(missingSessionWrite).toEqual({
        allowed: false,
        reason: "Denied by user permissions.",
        userIds: ["trigger-owner", "session-owner"],
        deniedUserId: "session-owner",
        deniedPermission: "agent.session.write",
      });
      expect(Object.isFrozen(missingSessionWrite)).toBe(true);

      // Restore session write, revoke action node from trigger owner.
      p.grantUserPermission("session-owner", "agent.session.write");
      p.revokeUserPermission("trigger-owner", "tools.exec");
      const missingAction = p.checkBoth({
        permissions: ["agent.session.write", "tools.exec"],
        first: { userId: "trigger-owner" },
        second: { userId: "session-owner" },
      });
      expect(missingAction).toEqual({
        allowed: false,
        reason: "Denied by user permissions.",
        userIds: ["trigger-owner", "session-owner"],
        deniedUserId: "trigger-owner",
        deniedPermission: "tools.exec",
      });
    });
  });
});

test("checkBoth evaluates wildcards, exact grants, group grants, and deny lists on either side", async () => {
  await withTempHome(async (home) => {
    await withCore({ home }, ({ permissions: p }) => {
      p.createUser("user-a");
      p.createUser("user-b");
      p.createGroup("operators");
      p.createGroup("blocked-exec");

      // Wildcard grant on user-a, exact grant on user-b, and group-granted permission.
      p.grantUserPermission("user-a", "tools.*");
      p.grantGroupPermission("operators", "agent.session.write");
      p.addUserToGroup("user-a", "operators");
      p.addUserToGroup("user-b", "operators");
      p.grantUserPermission("user-b", "tools.exec");

      expect(p.checkBoth({
        permissions: ["agent.session.write", "tools.exec"],
        first: { userId: "user-a" },
        second: { userId: "user-b" },
      })).toEqual({
        allowed: true,
        userIds: ["user-a", "user-b"],
      });

      // User-b does not have tools.delete even though user-a has tools.*.
      expect(p.checkBoth({
        permissions: ["agent.session.write", "tools.delete"],
        first: { userId: "user-a" },
        second: { userId: "user-b" },
      })).toEqual({
        allowed: false,
        reason: "Denied by user permissions.",
        userIds: ["user-a", "user-b"],
        deniedUserId: "user-b",
        deniedPermission: "tools.delete",
      });

      // Direct deny on user-a overrides wildcard grant.
      p.denyUserPermission("user-a", "tools.exec");
      expect(p.checkBoth({
        permissions: ["agent.session.write", "tools.exec"],
        first: { userId: "user-a" },
        second: { userId: "user-b" },
      })).toEqual({
        allowed: false,
        reason: "Denied by user permissions.",
        userIds: ["user-a", "user-b"],
        deniedUserId: "user-a",
        deniedPermission: "tools.exec",
      });

      // Group deny on user-b overrides direct grant.
      p.removeUserDeny("user-a", "tools.exec");
      p.denyGroupPermission("blocked-exec", "tools.exec");
      p.addUserToGroup("user-b", "blocked-exec");
      expect(p.checkBoth({
        permissions: ["agent.session.write", "tools.exec"],
        first: { userId: "user-a" },
        second: { userId: "user-b" },
      })).toEqual({
        allowed: false,
        reason: "Denied by user permissions.",
        userIds: ["user-a", "user-b"],
        deniedUserId: "user-b",
        deniedPermission: "tools.exec",
      });
    });
  });
});

test("checkBoth supports token, delegation, and principal subjects on both plugin and host handles", async () => {
  await withTempHome(async (home) => {
    const triggerDir = await writePlugin(home, "triggers", {}, contextPlugin);
    let clock = 50_000;
    await withCore({ home, now: () => clock, tokenDefaultTtlMs: 2000, tokenMaxTtlMs: 5000 }, async (core) => {
      const { permissions: hostPermissions, tokens: hostTokens } = core;
      const { permissions: pluginPermissions, tokens: pluginTokens } = await pluginContext(triggerDir);

      hostPermissions.createUser("user-a");
      hostPermissions.createUser("user-b");
      hostPermissions.grantUserPermission("user-a", "agent.session.write");
      hostPermissions.grantUserPermission("user-a", "tools.read");
      hostPermissions.grantUserPermission("user-a", "tools.exec");
      hostPermissions.grantUserPermission("user-b", "agent.session.write");
      hostPermissions.grantUserPermission("user-b", "tools.read");
      hostPermissions.grantUserPermission("user-b", "tools.exec");
      hostPermissions.attachPrincipal("plugin:worker", "user-b");

      const tokenA = hostTokens.mint({ userId: "user-a" });
      const tokenB = hostTokens.mint({ userId: "user-b" });
      const restrictedDelegation = pluginTokens.signDelegation({
        token: tokenA.token,
        plugin: "triggers",
        permissions: ["agent.session.write", "tools.read"],
        ttlMs: 1000,
      });

      // Token + principal works on both host and plugin handles.
      for (const handle of [hostPermissions, pluginPermissions]) {
        expect(handle.checkBoth({
          permissions: ["agent.session.write", "tools.read"],
          first: { token: tokenA.token },
          second: { principal: "plugin:worker" },
        })).toEqual({
          allowed: true,
          userIds: ["user-a", "user-b"],
        });
      }

      // Delegation + token works on plugin handle (implicit caller) and host handle (explicit caller).
      expect(pluginPermissions.checkBoth({
        permissions: ["agent.session.write", "tools.read"],
        first: { delegation: restrictedDelegation.delegation },
        second: { token: tokenB.token },
      })).toEqual({
        allowed: true,
        userIds: ["user-a", "user-b"],
      });

      expect(hostPermissions.checkBoth({
        permissions: ["agent.session.write", "tools.read"],
        first: { delegation: restrictedDelegation.delegation, caller: "plugin:triggers" },
        second: { token: tokenB.token },
      })).toEqual({
        allowed: true,
        userIds: ["user-a", "user-b"],
      });

      // Delegation subset restricts even when both users hold the node directly.
      expect(pluginPermissions.checkBoth({
        permissions: ["agent.session.write", "tools.exec"],
        first: { delegation: restrictedDelegation.delegation },
        second: { token: tokenB.token },
      })).toEqual({
        allowed: false,
        reason: "Permission is outside the delegation subset.",
        userIds: ["user-a", "user-b"],
        deniedUserId: "user-a",
        deniedPermission: "tools.exec",
      });

      // Calling plugin principal restriction applies on plugin handle.
      hostPermissions.createUser("restricted-triggers");
      hostPermissions.grantUserPermission("restricted-triggers", "agent.session.write");
      hostPermissions.attachPrincipal("plugin:triggers", "restricted-triggers");
      expect(pluginPermissions.checkBoth({
        permissions: ["agent.session.write", "tools.read"],
        first: { token: tokenA.token },
        second: { userId: "user-b" },
      })).toEqual({
        allowed: false,
        reason: "Denied by calling plugin permissions.",
        userIds: ["user-a", "user-b"],
        deniedUserId: "user-a",
        deniedPermission: "tools.read",
      });

      // Revoked token returns denied with reason and never throws.
      hostTokens.revoke(tokenB.tokenId);
      const revoked = hostPermissions.checkBoth({
        permissions: ["agent.session.write"],
        first: { userId: "user-a" },
        second: { token: tokenB.token },
      });
      expect(revoked.allowed).toBe(false);
      expect(revoked.reason).toMatch(/revoked/i);
      expect(revoked.userIds).toBeUndefined();
      expect(revoked.deniedUserId).toBeUndefined();

      // Bad delegation (wrong plugin or missing caller on host) returns denied with reason.
      const wrongCaller = hostPermissions.checkBoth({
        permissions: ["agent.session.write"],
        first: { delegation: restrictedDelegation.delegation, caller: "plugin:other" },
        second: { userId: "user-b" },
      });
      expect(wrongCaller.allowed).toBe(false);
      expect(wrongCaller.reason).toMatch(/caller mismatch/i);

      const missingCaller = hostPermissions.checkBoth({
        permissions: ["agent.session.write"],
        first: { delegation: restrictedDelegation.delegation },
        second: { userId: "user-b" },
      });
      expect(missingCaller.allowed).toBe(false);
      expect(missingCaller.reason).toBe("Delegation requires a caller.");

      // Expired delegation returns denied with reason.
      clock = restrictedDelegation.expiresAt;
      const expired = hostPermissions.checkBoth({
        permissions: ["agent.session.write"],
        first: { delegation: restrictedDelegation.delegation, caller: "plugin:triggers" },
        second: { userId: "user-b" },
      });
      expect(expired.allowed).toBe(false);
      expect(expired.reason).toMatch(/expired/i);

      // Unattached principal and unknown user return denied with reason.
      const unattached = hostPermissions.checkBoth({
        permissions: ["agent.session.write"],
        first: { principal: "plugin:unattached" },
        second: { userId: "user-b" },
      });
      expect(unattached).toEqual({
        allowed: false,
        reason: "Principal is not attached to any user.",
      });

      const unknownUser = hostPermissions.checkBoth({
        permissions: ["agent.session.write"],
        first: { userId: "user-a" },
        second: { userId: "missing-user" },
      });
      expect(unknownUser).toEqual({
        allowed: false,
        reason: "User does not exist.",
      });
    });
  });
});

test("checkBoth behaves like a single check when both slots resolve to the same user", async () => {
  await withTempHome(async (home) => {
    await withCore({ home }, ({ permissions: p, tokens }) => {
      p.createUser("solo");
      p.grantUserPermission("solo", "agent.session.write");
      p.grantUserPermission("solo", "tools.read");
      const { token } = tokens.mint({ userId: "solo" });

      const allowed = p.checkBoth({
        permissions: ["agent.session.write", "tools.read"],
        first: { userId: "solo" },
        second: { token },
      });
      expect(allowed).toEqual({ allowed: true, userIds: ["solo", "solo"] });
      expect(p.check({ userId: "solo", permission: "agent.session.write" }).allowed).toBe(true);
      expect(p.check({ userId: "solo", permission: "tools.read" }).allowed).toBe(true);

      const denied = p.checkBoth({
        permissions: ["agent.session.write", "tools.exec"],
        first: { userId: "solo" },
        second: { userId: "solo" },
      });
      const singleDenied = p.check({ userId: "solo", permission: "tools.exec" });
      expect(denied).toEqual({
        allowed: false,
        reason: singleDenied.reason,
        userIds: ["solo", "solo"],
        deniedUserId: "solo",
        deniedPermission: "tools.exec",
      });
    });
  });
});

test("checkBoth throws on empty permissions array or invalid permission nodes", async () => {
  await withTempHome(async (home) => {
    const dir = await writePlugin(home, "checker", {}, contextPlugin);
    await withCore({ home }, async (core) => {
      const plugin = await pluginContext(dir);
      for (const handle of [core.permissions, plugin.permissions]) {
        expect(() => handle.checkBoth({
          permissions: [],
          first: { userId: "root" },
          second: { userId: "root" },
        })).toThrow(/non-empty permissions array/i);

        for (const badNode of ["a.*.b", "**", "foo*", ".*", "", ".a", "a."]) {
          expect(() => handle.checkBoth({
            permissions: ["agent.session.write", badNode],
            first: { userId: "root" },
            second: { userId: "root" },
          })).toThrow(`Invalid permission node ${JSON.stringify(badNode)}`);
        }
      }
    });
  });
});
