import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MintedToken, PluginContext } from "@windline/sdk";
import { runCli } from "../src/cli";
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

async function cli(home: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  }, { home });
  return { code, out, err: err.join("\n") };
}

test("persists SQLite permissions, tokens, and the signing key across restarts", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "oidc", { provides: ["auth@1"] }, `
      export default { init() {}, scopes: { "auth@1": { login() {} } } };
    `);
    const dbPath = join(home, "data", "core.sqlite");
    const keyPath = join(home, "data", "core-delegation.key");
    const previousHome = process.env.WINDLINE_HOME;
    process.env.WINDLINE_HOME = home;
    const now = () => 10_000;
    const saved = await (async () => {
      try {
        return await withCore({ now }, async (core) => {
          expect(core.home).toBe(home);
          expect(core.dbPath).toBe(dbPath);
          const { permissions, tokens } = core;
          const user = permissions.createUser("member", { displayName: "Member" });
          const group = permissions.createGroup("readers", { displayName: "Readers" });
          permissions.addUserToGroup(user.id, group.id);
          permissions.attachPrincipal("plugin:agent", user.id);
          const attachment = permissions.attachAuth(user.id, "oidc", "sub-member");
          permissions.grantUserPermission(user.id, "notes.read");
          permissions.denyUserPermission(user.id, "tools.exec");
          permissions.grantGroupPermission(group.id, "tools.*");
          permissions.denyGroupPermission(group.id, "tools.delete");
          const token = tokens.mint({ userId: user.id });
          const signed = tokens.signDelegation({
            token: token.token, plugin: "agent", permissions: ["tools.read"],
          });
          const revokedToken = tokens.mint({ userId: user.id });
          expect(tokens.revoke(revokedToken.tokenId)).toBe(true);
          const revokedDelegation = tokens.signDelegation({ token: token.token, plugin: "agent" });
          expect(tokens.revokeDelegation(revokedDelegation.delegation)).toBe(true);
          return {
            user, group, attachment, token, signed, revokedToken, revokedDelegation,
            key: await readFile(keyPath, "utf8"),
          };
        });
      } finally {
        if (previousHome === undefined) delete process.env.WINDLINE_HOME;
        else process.env.WINDLINE_HOME = previousHome;
      }
    })();

    expect((await readFile(dbPath)).subarray(0, 16).toString()).toBe("SQLite format 3\0");
    await withCore({ home, now }, async ({ permissions, tokens }) => {
      expect(permissions.getUser("member")).toEqual(saved.user);
      expect(permissions.getGroup("readers")).toEqual(saved.group);
      expect(permissions.getUserGroups("member")).toEqual(["readers"]);
      expect(permissions.resolvePrincipal("plugin:agent")).toBe("member");
      expect(permissions.resolveAuthAttachment("oidc", "sub-member")).toBe("member");
      expect(permissions.listAuthAttachments("member")).toEqual([saved.attachment]);
      expect(permissions.getUserPermissions("member")).toEqual({
        allow: ["authentication.member.mintToken", "notes.read"],
        deny: ["tools.exec"],
      });
      expect(permissions.getGroupPermissions("readers")).toEqual({ allow: ["tools.*"], deny: ["tools.delete"] });
      expect(permissions.check({ principal: "plugin:agent", permission: "tools.read" }).allowed).toBe(true);
      expect(permissions.check({ userId: "member", permission: "tools.exec" }).allowed).toBe(false);
      expect(tokens.verify(saved.token.token)).toEqual({
        userId: "member", tokenId: saved.token.tokenId, expiresAt: saved.token.expiresAt,
      });
      expect(() => tokens.verify(saved.revokedToken.token)).toThrow(/revoked/i);
      expect(await readFile(keyPath, "utf8")).toBe(saved.key);
      const { delegation, ...claims } = saved.signed;
      expect(tokens.verifyDelegation(delegation, { expectedCaller: "plugin:agent" })).toEqual(claims);
      expect(() => tokens.verifyDelegation(saved.revokedDelegation.delegation)).toThrow(/revoked/i);
    });
  });
});

test("protects root, attaches multiple auth identities, and applies deny precedence", async () => {
  await withTempHome(async (home) => {
    for (const provider of ["oidc", "sso"]) {
      await writePlugin(home, provider, { provides: ["auth@1"] }, `
        export default { init() {}, scopes: { "auth@1": { login() {} } } };
      `);
    }
    await withCore({ home }, ({ permissions: p, providers }) => {
      expect(providers("auth@1")).toEqual(["oidc", "sso"]);
      expect(p.getUser("root")?.id).toBe("root");
      expect(p.check({ userId: "root", permission: "arbitrary.node" }).allowed).toBe(true);
      expect(() => p.deleteUser("root")).toThrow(/built-in user "root"/);
      expect(() => p.denyUserPermission("root", "*")).toThrow(/built-in user "root"/);

      for (const userId of ["root", "member"]) {
        if (userId === "member") p.createUser(userId);
        for (const provider of ["oidc", "sso"]) {
          expect(p.attachAuth(userId, provider, `sub-${userId}`)).toMatchObject({
            userId, provider, externalId: `sub-${userId}`,
          });
          expect(p.resolveAuthAttachment(provider, `sub-${userId}`)).toBe(userId);
        }
        expect(p.listAuthAttachments(userId)).toHaveLength(2);
      }
      expect(() => p.attachAuth("member", "oidc", "sub-root")).toThrow(/already attached/i);
      expect(p.resolveAuthAttachment("oidc", "sub-root")).toBe("root");

      p.createGroup("blocked");
      p.denyGroupPermission("blocked", "*");
      p.addUserToGroup("root", "blocked");
      expect(p.getUserGroups("root")).toEqual(["blocked"]);
      for (const permission of ["arbitrary.node", "tools.*", "*"]) {
        expect(p.check({ userId: "root", permission })).toEqual({ userId: "root", allowed: true });
      }

      p.createGroup("allow-tools");
      p.createGroup("deny-tools");
      expect(() => p.addUserToGroup("allow-tools", "deny-tools")).toThrow(/User "allow-tools" does not exist/);
      p.grantGroupPermission("allow-tools", "tools.*");
      p.denyGroupPermission("deny-tools", "tools.exec");
      p.denyGroupPermission("deny-tools", "notes.write");
      p.addUserToGroup("member", "allow-tools");
      p.addUserToGroup("member", "deny-tools");
      p.grantUserPermission("member", "notes.write");
      p.denyUserPermission("member", "tools.delete");
      expect(p.check({ userId: "member", permission: "tools.read" }).allowed).toBe(true);
      for (const permission of ["tools.exec", "notes.write", "tools.delete"]) {
        expect(p.check({ userId: "member", permission })).toEqual({
          userId: "member", allowed: false, reason: "Denied by user permissions.",
        });
      }
    });
  });
});

test("rejects malformed permission nodes in users, groups, checks, and delegations", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "agent", {}, contextPlugin);
    await withCore({ home }, async (core) => {
      const { permissions: p, tokens } = await pluginContext(directory);
      core.permissions.createGroup("readers");
      const { token } = core.tokens.mint({ userId: "root" });
      const actor = { token };
      for (const node of ["a.*.b", "**", "foo*", ".*", "", ".a", "a."]) {
        for (const edit of [
          () => p.grantUserPermission("root", node, actor),
          () => p.denyUserPermission("root", node, actor),
          () => p.grantGroupPermission("readers", node, actor),
          () => p.denyGroupPermission("readers", node, actor),
          () => p.check({ userId: "root", permission: node }),
          () => tokens.signDelegation({ token, plugin: "agent", permissions: [node] }),
        ]) {
          expect(edit).toThrow(`Invalid permission node ${JSON.stringify(node)}`);
        }
      }
    });
  });
});

test("gates plugin administration and limits editors to permissions they hold", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "editor", {}, contextPlugin);
    await withCore({ home }, async (core) => {
      const { permissions: admin } = core;
      const { permissions: p, tokens } = await pluginContext(directory);
      for (const userId of ["editor", "member", "wildcard-editor"]) admin.createUser(userId);
      for (const groupId of ["readers", "exec-allowed", "exec-denied"]) admin.createGroup(groupId);
      for (const action of [
        () => p.createUser("unauthorized"),
        () => p.createGroup("unauthorized"),
        () => p.grantUserPermission("member", "tools.read"),
        () => tokens.mint({ userId: "member" }),
      ]) {
        expect(action).toThrow(/not attached to a user and no actor credentials/);
      }
      expect(() => p.createUser("unauthorized", { actor: { token: "wlt_invalid" } })).toThrow(/Invalid token/);
      expect(admin.getUser("unauthorized")).toBeNull();
      expect(admin.getGroup("unauthorized")).toBeNull();
      expect(admin.getUserPermissions("member").allow).toEqual(["authentication.member.mintToken"]);

      admin.attachPrincipal("plugin:editor", "editor");
      admin.grantUserPermission("editor", "permissions.edit");
      admin.grantUserPermission("editor", "tools.read");
      admin.denyUserPermission("member", "tools.exec");
      admin.grantGroupPermission("exec-allowed", "tools.exec");
      admin.denyGroupPermission("exec-denied", "tools.exec");
      admin.addUserToGroup("member", "exec-denied");

      p.grantUserPermission("member", "tools.read");
      p.grantGroupPermission("readers", "tools.read");
      expect(admin.getUserPermissions("member").allow).toEqual(["authentication.member.mintToken", "tools.read"]);
      expect(admin.getGroupPermissions("readers").allow).toEqual(["tools.read"]);
      for (const action of [
        () => p.grantUserPermission("member", "tools.exec"),
        () => p.grantGroupPermission("readers", "tools.exec"),
        () => p.removeUserDeny("member", "tools.exec"),
        () => p.removeGroupDeny("exec-denied", "tools.exec"),
        () => p.addUserToGroup("member", "exec-allowed"),
        () => p.removeUserFromGroup("member", "exec-denied"),
        () => p.deleteGroup("exec-denied"),
      ]) {
        expect(action).toThrow(/missing "tools.exec"/);
      }
      expect(admin.getUserPermissions("member")).toEqual({
        allow: ["authentication.member.mintToken", "tools.read"],
        deny: ["tools.exec"],
      });
      expect(admin.getGroupPermissions("readers").allow).toEqual(["tools.read"]);
      expect(admin.getGroupPermissions("exec-denied").deny).toEqual(["tools.exec"]);
      expect(admin.getUserGroups("member")).toEqual(["exec-denied"]);

      admin.grantUserPermission("wildcard-editor", "permissions.edit");
      admin.grantUserPermission("wildcard-editor", "tools.*");
      admin.denyUserPermission("wildcard-editor", "tools.exec");
      const actor = { token: core.tokens.mint({ userId: "wildcard-editor" }).token };
      p.grantUserPermission("member", "tools.list", actor);
      expect(() => p.grantUserPermission("member", "tools.*", actor)).toThrow(/missing "tools\.\*"/);
      expect(() => p.grantGroupPermission("readers", "tools.*", actor)).toThrow(/missing "tools\.\*"/);
    });
  });
});

test("lets an attached auth provider provision a user and issue a login token", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "oidc", { provides: ["auth@1"] }, `
      let context;
      function login(externalId) {
        const { permissions, tokens } = context;
        let userId = permissions.resolveAuthAttachment("oidc", externalId);
        if (userId === null) {
          userId = permissions.createUser("member").id;
          permissions.attachAuth(userId, "oidc", externalId);
        }
        return tokens.mint({ userId });
      }
      export default {
        init(value) { context = value; },
        scopes: { "auth@1": { login(_call, externalId) { return login(externalId); } } },
      };
    `);
    const client = await writePlugin(home, "login-client", { require: ["auth@1"] }, contextPlugin);
    await withCore({ home }, async ({ permissions, tokens, providers }) => {
      expect(providers("auth@1")).toEqual(["oidc"]);
      permissions.createUser("oidc-service");
      permissions.attachPrincipal("plugin:oidc", "oidc-service");
      permissions.grantUserPermission("oidc-service", "users.manage");
      permissions.grantUserPermission("oidc-service", "authentication.*");
      const { scopes } = await pluginContext(client);
      const first = await scopes.call("auth@1", "oidc", "login", "sub-member") as MintedToken;
      const second = await scopes.call("auth@1", "oidc", "login", "sub-member") as MintedToken;
      expect(permissions.getUser("member")?.id).toBe("member");
      expect(permissions.resolveAuthAttachment("oidc", "sub-member")).toBe("member");
      expect(permissions.listAuthAttachments("member")).toHaveLength(1);
      expect(second.tokenId).not.toBe(first.tokenId);
      for (const minted of [first, second]) {
        expect(tokens.verify(minted.token)).toEqual({
          userId: "member", tokenId: minted.tokenId, expiresAt: minted.expiresAt,
        });
      }
    });
  });
});

test("mints plugin tokens with bounded TTLs and supports self and admin revocation", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "issuer", {}, contextPlugin);
    let clock = 20_000;
    await withCore({ home, now: () => clock, tokenDefaultTtlMs: 1000, tokenMaxTtlMs: 5000 }, async (core) => {
      const { permissions: p } = core;
      const { tokens } = await pluginContext(directory);
      for (const userId of ["issuer", "member", "revoker"]) p.createUser(userId);
      p.attachPrincipal("plugin:issuer", "issuer");
      p.grantUserPermission("issuer", "authentication.*");
      p.grantUserPermission("revoker", "tokens.revoke");
      const standard = tokens.mint({ userId: "member" });
      const custom = tokens.mint({ userId: "member", ttlMs: 5000 });
      expect(standard.expiresAt).toBe(clock + 1000);
      expect(custom.expiresAt).toBe(clock + 5000);
      for (const minted of [standard, custom]) {
        expect(tokens.verify(minted.token)).toEqual({
          userId: "member", tokenId: minted.tokenId, expiresAt: minted.expiresAt,
        });
      }
      expect(() => tokens.mint({ userId: "member", ttlMs: 5001 })).toThrow(/exceeds maximum allowed TTL 5000/);

      const self = tokens.mint({ userId: "member" });
      const removedByAdmin = tokens.mint({ userId: "member" });
      expect(() => tokens.mint({ userId: "revoker" })).toThrow(/missing "tokens.revoke"/);
      const admin = core.tokens.mint({ userId: "revoker" });
      expect(() => tokens.revoke(self.tokenId, { token: "wlt_invalid" })).toThrow(/Invalid token/);
      expect(() => tokens.revoke(admin.tokenId, { token: self.token })).toThrow(/missing "tokens.revoke"/);
      expect(tokens.revoke(self.tokenId, { token: self.token })).toBe(true);
      expect(() => tokens.verify(self.token)).toThrow(/revoked/i);
      expect(tokens.revoke(removedByAdmin.token, { token: admin.token })).toBe(true);
      expect(() => tokens.verify(removedByAdmin.token)).toThrow(/revoked/i);
      clock = standard.expiresAt;
      expect(() => tokens.verify(standard.token)).toThrow(/expired/i);
      expect(tokens.verify(custom.token).expiresAt).toBe(custom.expiresAt);
    });
  });
});

test("verifies signed delegations across plugin calls and applies both users' permissions", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "tools", { provides: ["tools@1"] }, `
      let context;
      export default {
        init(value) { context = value; },
        scopes: { "tools@1": {
          access(call, permission, delegation, ownerUserId) {
            const verified = context.tokens.verifyDelegation(delegation, { expectedCaller: call.caller });
            const result = context.permissions.check({ permission, delegation, caller: call.caller, userId: ownerUserId });
            return { caller: call.caller, verified, result };
          },
        } },
      };
    `);
    const callers = new Map<string, string>();
    for (const name of ["agent", "other"]) {
      callers.set(name, await writePlugin(home, name, { require: ["tools@1"] }, `
        export let context;
        export function access(...args) {
          return context.scopes.call("tools@1", "tools", "access", ...args);
        }
        export default { init(value) { context = value; } };
      `));
    }

    let clock = 30_000;
    await withCore({ home, now: () => clock, tokenDefaultTtlMs: 1000, tokenMaxTtlMs: 5000 }, async (core) => {
      const { permissions: p } = core;
      const agent = await loadPlugin(callers.get("agent")!);
      const other = await loadPlugin(callers.get("other")!);
      const { tokens }: PluginContext = agent.context;
      p.createUser("member");
      p.grantUserPermission("member", "tools.read");
      p.grantUserPermission("member", "tools.list");
      const member = core.tokens.mint({ userId: "member", ttlMs: 5000 });
      const signed = tokens.signDelegation({
        token: member.token, plugin: "agent", permissions: ["tools.read"], ttlMs: 500,
      });
      const { delegation, ...claims } = signed;
      expect(claims).toEqual({
        id: expect.stringMatching(/^del_[A-Za-z0-9_-]{22}$/), userId: "member", plugin: "agent", permissions: ["tools.read"],
        issuedAt: clock, expiresAt: clock + 500,
      });
      expect(p.resolvePrincipal("plugin:agent")).toBeNull();
      expect(await agent.access("tools.read", delegation, "member")).toEqual({
        caller: "plugin:agent", verified: claims, result: { allowed: true, userId: "member" },
      });
      expect((await agent.access("tools.list", delegation, "member")).result).toEqual({
        allowed: false, userId: "member", reason: "Permission is outside the delegation subset.",
      });
      expect((await agent.access("tools.read", delegation, "root")).result).toEqual({
        allowed: false, reason: "Delegation user does not match requested userId.",
      });
      await expect(other.access("tools.read", delegation, "member")).rejects.toThrow(/caller mismatch/i);
      expect(() => tokens.verifyDelegation(delegation, { expectedPlugin: "other" })).toThrow(/plugin mismatch/i);
      expect(() => tokens.signDelegation({ token: "wlt_invalid", plugin: "agent" })).toThrow(/Invalid token/);

      const [version, payload, signature] = delegation.split(".") as [string, string, string];
      const forgedSignature = Buffer.from(signature, "base64url");
      forgedSignature[0] = forgedSignature[0]! ^ 1;
      const tamperedClaims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      tamperedClaims.userId = "root";
      const tamperedPayload = Buffer.from(JSON.stringify(tamperedClaims)).toString("base64url");
      for (const invalid of [
        `${version}.${payload}.${forgedSignature.toString("base64url")}`,
        `${version}.${tamperedPayload}.${signature}`,
      ]) {
        await expect(agent.access("tools.read", invalid, "member")).rejects.toThrow(/invalid delegation signature/i);
      }

      const unrestricted = tokens.signDelegation({ token: member.token, plugin: "agent" });
      expect(unrestricted.id).not.toBe(signed.id);
      expect(unrestricted.expiresAt).toBe(clock + 1000);
      expect(unrestricted.permissions).toBeUndefined();
      expect((await agent.access("tools.list", unrestricted.delegation, "member")).result.allowed).toBe(true);
      expect((await agent.access("tools.exec", unrestricted.delegation, "member")).result).toEqual({
        allowed: false, userId: "member", reason: "Denied by user permissions.",
      });
      expect(tokens.revokeDelegation(unrestricted.delegation, { token: member.token })).toBe(true);
      await expect(agent.access("tools.list", unrestricted.delegation, "member")).rejects.toThrow(/revoked/i);
      clock = signed.expiresAt;
      await expect(agent.access("tools.read", delegation, "member")).rejects.toThrow(/expired/i);

      const root = core.tokens.mint({ userId: "root" });
      const rootDelegation = tokens.signDelegation({
        token: root.token, plugin: "agent", permissions: ["tools.*"],
      });
      expect(rootDelegation.userId).toBe("root");
      expect((await agent.access("tools.exec", rootDelegation.delegation)).result.allowed).toBe(true);
      p.createUser("restricted-agent");
      p.grantUserPermission("restricted-agent", "tools.*");
      p.denyUserPermission("restricted-agent", "tools.exec");
      p.attachPrincipal("plugin:agent", "restricted-agent");
      expect((await agent.access("tools.read", rootDelegation.delegation)).result.allowed).toBe(true);
      expect((await agent.access("tools.exec", rootDelegation.delegation)).result).toEqual({
        allowed: false, userId: "root", reason: "Denied by calling plugin permissions.",
      });
    });
  });
});

test("plugin run receives and reuses a persisted root CLI token", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "admin-tool", {}, `
      export const initStates = [];
      export const runs = [];
      export default {
        init(context) {
          initStates.push({ token: context.token, userId: context.userId, keys: Reflect.ownKeys(context) });
        },
        run({ args, userId, token, context }) {
          const verified = context.tokens.verify(token);
          const created = context.permissions.getUser("cli-created") ??
            context.permissions.createUser("cli-created", { actor: { token } });
          runs.push({ args, userId, token, verified, created });
        },
      };
    `);
    const tokenPath = join(home, "data", "root-cli.token");
    await withCore({ home }, (core) => {
      expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["admin-tool"]);
      expect(core.permissions.getUser("cli-created")).toBeNull();
    });
    expect(await Bun.file(tokenPath).exists()).toBe(false);
    expect((await cli(home, "plugin", "run", "admin-tool", "arg1", "arg2")).code).toBe(0);
    const persisted = (await readFile(tokenPath, "utf8")).trim();
    expect(persisted).toMatch(/^wlt_/);
    expect((await cli(home, "plugin", "run", "admin-tool", "arg1", "arg2")).code).toBe(0);
    expect((await readFile(tokenPath, "utf8")).trim()).toBe(persisted);
    const { initStates, runs } = await loadPlugin(directory);
    expect(initStates).toHaveLength(3);
    for (const state of initStates) {
      expect(state.token).toBeUndefined();
      expect(state.userId).toBeUndefined();
      expect(state.keys).not.toContain("token");
      expect(state.keys).not.toContain("getRootCliToken");
    }
    expect(runs).toHaveLength(2);
    for (const run of runs) {
      expect(run).toMatchObject({
        args: ["arg1", "arg2"], userId: "root", token: persisted,
        verified: { userId: "root", expiresAt: null },
        created: { id: "cli-created" },
      });
    }
    expect(runs[1].verified.tokenId).toBe(runs[0].verified.tokenId);
    await withCore({ home }, ({ permissions }) => {
      expect(permissions.getUser("cli-created")).toEqual(runs[0].created);
    });
  });
});

test("plugin run reports missing run handlers and unknown plugins", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "no-run");
    const noRun = await cli(home, "plugin", "run", "no-run");
    expect(noRun.code).toBe(1);
    expect(noRun.err).toContain('Plugin "no-run" does not define a run command');
    const unknown = await cli(home, "plugin", "run", "unknown");
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('No started plugin named "unknown"');
    expect(await Bun.file(join(home, "data", "root-cli.token")).exists()).toBe(false);
  });
});

const configSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  required: ["endpoint"],
  properties: { endpoint: { type: "string" } },
  additionalProperties: false,
};

async function writeConfigPlugins(home: string) {
  await writePlugin(home, "configured", { config: configSchema, provides: ["configured@1"] }, `
    export let initialized = false;
    export let config;
    export default {
      init(context) { initialized = true; config = context.config.get(); },
      scopes: { "configured@1": { ping() {} } },
    };
  `);
  await writePlugin(home, "dependent", { require: ["configured@1"] }, contextPlugin);
  await writePlugin(home, "healthy", { config: configSchema }, contextPlugin);
}

async function writeConfig(home: string, slice: string) {
  await writeFile(join(home, "config.toml"), `[configured]\n${slice}\n[healthy]\nendpoint = "local"\n`);
}

test("accepts valid JSON Schema 2020-12 config at boot and in the CLI", async () => {
  await withTempHome(async (home) => {
    await writeConfigPlugins(home);
    await writeConfig(home, 'endpoint = "service"');
    await withCore({ home }, async (core) => {
      expect(core.rejected).toEqual([]);
      expect(core.plugins.map(({ manifest }) => manifest.name).sort()).toEqual(["configured", "dependent", "healthy"]);
      const configured = await loadPlugin(join(home, "plugins", "configured"));
      expect(configured.initialized).toBe(true);
      expect(configured.config).toEqual({ endpoint: "service" });
    });
    expect(await cli(home, "config", "validate")).toEqual({ code: 0, out: ["ok."], err: "" });
  });
});

for (const { label, slice, key } of [
  { label: "a missing required key", slice: "", key: "endpoint" },
  { label: "a wrong value type", slice: "endpoint = 42", key: "endpoint" },
  { label: "an additional property", slice: 'endpoint = "service"\nextra = true', key: "extra" },
]) {
  test(`rejects config with ${label} at boot and in the CLI`, async () => {
    await withTempHome(async (home) => {
      await writeConfigPlugins(home);
      await writeConfig(home, slice);
      await withCore({ home, log: () => {} }, async (core) => {
        expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["healthy"]);
        const configured = core.rejected.find(({ name }) => name === "configured");
        expect(configured?.reason).toContain('Invalid config for plugin "configured"');
        expect(configured?.reason).toContain(key);
        expect(core.rejected.find(({ name }) => name === "dependent")?.reason).toContain(
          "No started provider for required scopes configured@1",
        );
        expect(core.providers("configured@1")).toEqual([]);
        const rejectedModule = await loadPlugin(join(home, "plugins", "configured"));
        const dependentModule = await loadPlugin(join(home, "plugins", "dependent"));
        expect(rejectedModule.initialized).toBe(false);
        expect(dependentModule.context).toBeUndefined();
        expect((await pluginContext(join(home, "plugins", "healthy"))).config.get()).toEqual({ endpoint: "local" });
      });
      const result = await cli(home, "config", "validate");
      expect(result.code).toBe(1);
      expect(result.err).toContain('Invalid config for plugin "configured"');
      expect(result.err).toContain(key);
    });
  });
}

test("revocation by delegation id survives removal of the revoking administrator", async () => {
  await withTempHome(async (home) => {
    await withCore({ home }, ({ permissions, tokens }) => {
      permissions.createUser("revoker");
      permissions.grantUserPermission("revoker", "tokens.revoke");
      const actor = tokens.mint({ userId: "revoker" });
      const { token } = tokens.mint({ userId: "root" });
      const signed = tokens.signDelegation({ token, plugin: "agent" });
      expect(tokens.revokeDelegation(signed.id, actor)).toBe(true);
      permissions.deleteUser("revoker");
      expect(() => tokens.verifyDelegation(signed.delegation)).toThrow(/revoked/);
    });
  });
});

test("checks require consistent identities, an audience and all parent caller permissions", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "agent", {}, contextPlugin);
    await withCore({ home }, async ({ tokens, permissions: p }) => {
      const plugin = await pluginContext(directory);
      const { token } = tokens.mint({ userId: "root" });
      const { delegation } = tokens.signDelegation({ token, plugin: "other" });
      const permission = "tools.read";
      expect(() => plugin.tokens.verifyDelegation(delegation)).toThrow(/plugin mismatch/);
      expect(() => plugin.tokens.verifyDelegation(delegation, {
        expectedPlugin: "other", requireCallerMatch: true,
      })).toThrow(/plugin mismatch/);
      expect(() => tokens.verifyDelegation(delegation, { requireCallerMatch: true })).toThrow(/expected caller/);
      expect(p.check({ permission, delegation }).allowed).toBe(false);
      expect(() => p.createGroup("group", { actor: { delegation } })).toThrow(/plugin context/);
      const caller = "plugin:other:team:task";
      expect(p.check({ permission, delegation, caller }).allowed).toBe(true);
      expect(p.check({ permission, delegation, caller, token }).allowed).toBe(false);
      p.createUser("restricted");
      p.attachPrincipal("plugin:other:team", "restricted");
      p.attachPrincipal(caller, "root");
      expect(p.check({ permission, delegation, caller }).allowed).toBe(false);
      expect(p.check({ permission, principal: caller }).allowed).toBe(false);
      expect(p.check({ permission, principal: caller, userId: "restricted" }).allowed).toBe(false);
      p.attachPrincipal("plugin:agent", "restricted");
      expect(plugin.permissions.check({ permission, token }).allowed).toBe(false);
      expect(plugin.permissions.check({ permission, token, caller: "" }).allowed).toBe(false);
    });
  });
});

test("issuing credentials and attaching identities respect the actor's grants", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "issuer", {}, contextPlugin);
    await withCore({ home }, async (core) => {
      const { permissions: p } = core;
      const { permissions, tokens } = await pluginContext(directory);
      p.createUser("issuer");
      p.attachPrincipal("plugin:issuer", "issuer");
      p.grantUserPermission("issuer", "users.manage");
      p.grantUserPermission("issuer", "authentication.*");
      p.createUser("member");
      p.createGroup("editors");
      p.grantGroupPermission("editors", "permissions.edit");
      p.addUserToGroup("member", "editors");
      for (const userId of ["root", "member"]) {
        expect(() => tokens.mint({ userId })).toThrow(/Permission denied/);
        expect(() => permissions.attachPrincipal("plugin:client", userId)).toThrow(/Permission denied/);
        expect(() => permissions.attachAuth(userId, "provider", "id")).toThrow(/Permission denied/);
      }
      expect(p.resolvePrincipal("plugin:client")).toBeNull();
      expect(p.resolveAuthAttachment("provider", "id")).toBeNull();
      const { token } = core.tokens.mint({ userId: "root" });
      const actor = core.tokens.signDelegation({ token, plugin: "issuer", permissions: ["authentication.*"] });
      expect(() => tokens.mint({ userId: "root", actor })).toThrow(/missing "\*"/);
      p.grantUserPermission("issuer", "permissions.edit");
      expect(tokens.mint({ userId: "member" }).userId).toBe("member");
    });
  });
});

const authContextPlugin = `
  export let context;
  export default { init(value) { context = value; }, scopes: { "auth@1": {} } };
`;

test("detach revokes just one login identity, including self-minted tokens and signed delegations", async () => {
  await withTempHome(async (home) => {
    const local = await writePlugin(home, "local", { provides: ["auth@1"] }, authContextPlugin);
    const oidc = await writePlugin(home, "oidc", { provides: ["auth@1"] }, authContextPlugin);
    const ui = await writePlugin(home, "ui", {}, contextPlugin);
    const saved = await withCore({ home }, async (core) => {
      const { permissions: p, tokens } = core;
      p.createUser("member");
      p.createUser("other");
      p.attachAuth("member", "local", "one");
      p.attachAuth("member", "local", "two");
      p.attachAuth("other", "local", "three");
      p.attachAuth("member", "oidc", "one");
      const issuer = (await pluginContext(local)).tokens;
      const client = (await pluginContext(ui)).tokens;
      const root = core.getRootCliToken();
      const actor = { token: root };
      const userId = "member";
      expect(() => issuer.mint({ userId, actor })).toThrow(/externalId/);
      expect(() => issuer.mint({ userId, externalId: "three", actor })).toThrow(/not attached/);
      expect(() => client.mint({ userId, externalId: "one", actor })).toThrow(/auth@1/);
      const a = issuer.mint({ userId, externalId: "one", actor });
      const b = issuer.mint({ userId, externalId: "two", actor });
      const other = issuer.mint({ userId: "other", actor });
      const sso = (await pluginContext(oidc)).tokens.mint({ userId, actor });
      const generic = tokens.mint({ userId, label: "local" });
      const child = client.mint({ userId, actor: { token: a.token } });
      const { delegation } = tokens.signDelegation({ token: a.token, plugin: "ui" });
      const delegated = client.mint({ userId, actor: { delegation } });
      expect(() => issuer.mint({ userId, externalId: "two", actor: { token: a.token } }))
        .toThrow(/change the login identity/);
      expect(p.detachAuth("local", "one")).toBe(true);
      expect(p.detachAuth("local", "one")).toBe(false);
      expect(p.resolveAuthAttachment("local", "two")).toBe(userId);
      expect(p.resolveAuthAttachment("oidc", "one")).toBe(userId);
      p.attachAuth(userId, "local", "one");
      const fresh = issuer.mint({ userId, externalId: "one", actor });
      return {
        invalid: [a.token, child.token, delegated.token], delegation,
        valid: [b.token, other.token, sso.token, generic.token, root, fresh.token],
      };
    });
    await withCore({ home }, (core) => {
      for (const token of saved.invalid) expect(() => core.tokens.verify(token)).toThrow(/revoked/);
      expect(() => core.tokens.verifyDelegation(saved.delegation)).toThrow(/revoked/);
      for (const token of saved.valid) expect(core.tokens.verify(token)).toBeDefined();
    });
  });
});

test("provider revocation is scoped, permission checked, and leaves credentials attached", async () => {
  await withTempHome(async (home) => {
    const local = await writePlugin(home, "local", { provides: ["auth@1"] }, authContextPlugin);
    const ui = await writePlugin(home, "ui", {}, contextPlugin);
    await withCore({ home }, async (core) => {
      const { permissions: p, tokens } = core;
      const issuer = (await pluginContext(local)).tokens;
      const client = (await pluginContext(ui)).tokens;
      const actor = { token: core.getRootCliToken() };
      const provider = "local";
      for (const id of ["alice", "bob"]) {
        p.createUser(id);
        p.attachAuth(id, provider, id);
      }
      const mint = (userId: string) => issuer.mint({ userId, actor }).token;
      const a = mint("alice"), b = mint("bob");
      const target = { userId: "alice", provider };
      expect(() => client.revokeProviderTokens(target)).toThrow(/not attached/);
      expect(() => issuer.revokeProviderTokens({ ...target, provider: "oidc" })).toThrow(/not attached/);
      expect(() => client.revokeProviderTokens({ ...target, actor: { token: b } })).toThrow(/tokens.revoke/);
      expect(tokens.verify(a).userId).toBe("alice");
      expect(issuer.revokeProviderTokens(target)).toBe(1);
      expect(issuer.revokeProviderTokens(target)).toBe(0);
      expect(() => tokens.verify(a)).toThrow(/revoked/);
      expect(tokens.verify(b).userId).toBe("bob");
      const fresh = mint("alice");
      expect(client.revokeProviderTokens({ ...target, actor: { token: fresh } })).toBe(1);
      expect(() => tokens.verify(fresh)).toThrow(/revoked/);
      expect(p.resolveAuthAttachment(provider, "alice")).toBe("alice");
      expect(tokens.revokeProviderTokens({ userId: "bob", provider })).toBe(1);
      expect(() => tokens.verify(b)).toThrow(/revoked/);
    });
  });
});

test("user revoke signs out one or all provider identities without affecting the root CLI", async () => {
  await withTempHome(async (home) => {
    const dir = await writePlugin(home, "local", { provides: ["auth@1"] }, authContextPlugin);
    await withCore({ home }, async (core) => {
      const { permissions, tokens } = core;
      const root = core.getRootCliToken();
      const issuer = (await pluginContext(dir)).tokens;
      const logins = ["one", "two"].map(externalId => {
        permissions.attachAuth("root", "local", externalId);
        return issuer.mint({ userId: "root", externalId, actor: { token: root } }).token;
      });
      expect((await cli(home, "user", "revoke", "root", "local", "one")).out).toEqual(["Revoked 1 token."]);
      expect(() => tokens.verify(logins[0])).toThrow(/revoked/);
      expect(tokens.verify(logins[1]).userId).toBe("root");
      expect((await cli(home, "user", "revoke", "root", "local")).out).toEqual(["Revoked 1 token."]);
      expect(() => tokens.verify(logins[1])).toThrow(/revoked/);
      expect(tokens.verify(root).userId).toBe("root");
      expect(permissions.listAuthAttachments("root")).toHaveLength(2);
    });
  });
});
