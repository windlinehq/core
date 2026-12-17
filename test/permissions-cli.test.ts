import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../src/cli";
import { startCore } from "../src/core";
import { withTempHome } from "./plugin-fixtures";

function commands(home: string) {
  return async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, { out: line => out.push(line), err: line => err.push(line) }, { home });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
}

test("permission edits preserve other rules and immediately affect a running Core", async () => {
  await withTempHome(async (home) => {
    const run = commands(home);
    const core = await startCore({ home });
    try {
      core.permissions.createUser("alice");
      const { token } = core.tokens.mint({ userId: "alice" });
      const canRead = () => core.permissions.check({ token, permission: "files.read" }).allowed;
      expect(canRead()).toBe(false);
      expect((await run("permission", "grant", "alice", "files.read", "files.write")).code).toBe(0);
      expect(canRead()).toBe(true);
      expect((await run("permission", "deny", "alice", "files.write")).code).toBe(0);
      expect(JSON.parse((await run("permission", "list", "alice")).out)).toEqual({
        allow: ["authentication.alice.mintToken", "files.read", "files.write"], deny: ["files.write"],
      });
      expect(await run("permission", "check", "alice", "files.read")).toEqual({ code: 0, out: "allowed", err: "" });
      expect(await run("permission", "check", "alice", "files.write")).toEqual({ code: 1, out: "denied", err: "" });
      expect((await run("permission", "undeny", "alice", "files.write")).code).toBe(0);
      expect((await run("permission", "check", "alice", "files.write")).code).toBe(0);
      expect((await run("permission", "revoke", "alice", "files.read", "files.write")).code).toBe(0);
      expect(canRead()).toBe(false);
      expect(JSON.parse((await run("permission", "list", "alice")).out)).toEqual({
        allow: ["authentication.alice.mintToken"], deny: [],
      });
    } finally {
      await core.stop();
    }
  });
});

test("group membership and deny rules affect effective checks without copying grants", async () => {
  await withTempHome(async (home) => {
    const run = commands(home);
    await run("user", "create", "alice");
    expect((await run("group", "create", "readers")).code).toBe(0);
    expect((await run("group", "list")).out).toBe("readers");
    expect((await run("group", "add", "readers", "alice")).code).toBe(0);
    expect((await run("group", "grant", "readers", "docs.*")).code).toBe(0);
    expect((await run("group", "deny", "readers", "docs.delete")).code).toBe(0);
    expect(JSON.parse((await run("group", "info", "readers")).out)).toMatchObject({
      members: ["alice"], permissions: { allow: ["docs.*"], deny: ["docs.delete"] },
    });
    expect((await run("permission", "list", "alice")).out).not.toContain("docs.");
    expect((await run("permission", "check", "alice", "docs.read")).out).toBe("allowed");
    await run("permission", "grant", "alice", "docs.delete");
    expect((await run("permission", "check", "alice", "docs.delete")).out).toBe("denied");
    await run("group", "undeny", "readers", "docs.delete");
    expect((await run("permission", "check", "alice", "docs.delete")).out).toBe("allowed");
    await run("group", "revoke", "readers", "docs.*");
    expect((await run("permission", "check", "alice", "docs.read")).out).toBe("denied");
    await run("group", "remove", "readers", "alice");
    expect(JSON.parse((await run("user", "info", "alice")).out).groups).toEqual([]);
    expect((await run("group", "delete", "readers")).code).toBe(0);
    expect((await run("group", "list")).out).toBe("");
  });
});

test("principal bindings cannot silently move to a different user", async () => {
  await withTempHome(async (home) => {
    const run = commands(home);
    await run("user", "create", "service");
    const principal = "plugin:agent";
    expect((await run("principal", "attach", principal, "service")).code).toBe(0);
    expect((await run("principal", "attach", principal, "root")).code).toBe(1);
    expect((await run("principal", "resolve", principal)).out).toBe("service");
    expect((await run("principal", "detach", principal)).code).toBe(0);
    expect((await run("principal", "resolve", principal)).code).toBe(1);
    expect(existsSync(join(home, "data", "root-cli.token"))).toBe(false);
    expect(existsSync(join(home, "plugins"))).toBe(false);
  });
});

test("invalid batches roll back, unknown targets fail, and root always has all permissions", async () => {
  await withTempHome(async (home) => {
    const run = commands(home);
    await run("user", "create", "alice");
    await run("group", "create", "team");
    for (const [command, id] of [["permission", "alice"], ["group", "team"]]) {
      expect((await run(command, "grant", id, "files.read", "a.*.b")).err).toContain("Invalid permission node");
      expect((await run(command, "revoke", "missing", "files.read")).code).toBe(1);
    }
    expect((await run("permission", "check", "alice", "files.read")).out).toBe("denied");
    expect((await run("group", "info", "team")).out).not.toContain("files.read");
    expect((await run("permission", "check", "missing", "files.read")).err).toContain("does not exist");
    for (const action of ["grant", "revoke", "deny", "undeny"]) {
      expect((await run("permission", action, "root", "*")).code).toBe(1);
    }
    expect((await run("permission", "check", "root", "*")).out).toBe("allowed");
  });
});

test("malformed admin commands return usage without opening a database", async () => {
  await withTempHome(async (home) => {
    const run = commands(home);
    for (const args of [
      ["permission", "grant", "alice"], ["permission", "check", "alice", "a", "b"],
      ["permission", "list"], ["group", "add", "team"], ["group", "grant", "team"],
      ["principal", "attach", "plugin:agent"], ["principal", "detach", "plugin:agent", "alice"],
    ]) expect((await run(...args)).code).toBe(2);
    expect(existsSync(join(home, "data"))).toBe(false);
  });
});

test("grants warn about missing issuer access without expanding the issuer's permissions", async () => {
  await withTempHome(async (home) => {
    const run = commands(home);
    const core = await startCore({ home });
    try {
      const p = core.permissions;
      p.createUser("alice");
      p.createUser("issuer");
      p.attachPrincipal("plugin:local", "issuer");
      p.grantUserPermission("issuer", p.mintTokenNode("alice"));
      p.attachAuth("alice", "local", "private-id");
      const grant = await run("permission", "grant", "alice", "docs.read");
      expect(grant.code).toBe(0);
      expect(grant.err).toContain('Issuer "issuer" lacks docs.read');
      expect(grant.err).not.toContain("private-id");
      expect(p.check({ userId: "issuer", permission: "docs.read" }).allowed).toBe(false);
      await run("permission", "grant", "issuer", "docs.*");
      expect((await run("permission", "grant", "alice", "docs.write")).err).toBe("");
      await run("group", "create", "team");
      await run("group", "grant", "team", "files.*");
      expect((await run("group", "add", "team", "alice")).err).toContain("files.*");
    } finally {
      await core.stop();
    }
  });
});
