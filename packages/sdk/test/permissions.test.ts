import { expect, test } from "bun:test";
import {
  SECRET_PERMISSION_OPERATIONS,
  agentPermissions,
  assertValidPermissionNode,
  authPermissions,
  contextPermissions,
  corePermissions,
  decodePermissionSegment,
  decodeUserIdSegment,
  encodePermissionSegment,
  encodeUserIdSegment,
  inferencePermissions,
  isValidPermissionNode,
  mintTokenPermissionNode,
  permissions,
  secretPermissions,
  configPermissions,
  toolsPermissions,
  triggersPermissions,
} from "../src/index.js";

test("canonical segment encoding preserves [a-zA-Z0-9-] and escapes other UTF-8 bytes", () => {
  expect(encodeUserIdSegment("alice")).toBe("alice");
  expect(encodeUserIdSegment("user-123")).toBe("user-123");
  expect(encodeUserIdSegment("a_b")).toBe("a_5Fb");
  expect(encodeUserIdSegment("a@b")).toBe("a_40b");
  expect(encodeUserIdSegment("oidc:alice@example.com")).toBe("oidc_3Aalice_40example_2Ecom");

  const samples = [
    "root",
    "alice",
    "a_b",
    "a@b",
    "oidc:alice@example.com",
    "windline.provider_v1",
    "user/name+tag",
    "café",
  ];
  for (const sample of samples) {
    const encoded = encodePermissionSegment(sample);
    expect(encoded).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(decodePermissionSegment(encoded)).toBe(sample);
    expect(decodeUserIdSegment(encoded)).toBe(sample);
  }
});

test("canonical segment encoder and decoder reject invalid inputs", () => {
  expect(() => encodePermissionSegment("")).toThrow();
  expect(() => encodePermissionSegment("\ud800")).toThrow(/surrogate/);
  expect(() => encodePermissionSegment("\udc00")).toThrow(/surrogate/);

  expect(() => decodePermissionSegment("")).toThrow();
  expect(() => decodePermissionSegment("abc_2")).toThrow(/truncated/);
  expect(() => decodePermissionSegment("abc_2e")).toThrow(/uppercase hex/);
  expect(() => decodePermissionSegment("abc_41")).toThrow(/Non-canonical/);
  expect(() => decodePermissionSegment("abc.def")).toThrow(/unexpected character/);
  expect(() => decodePermissionSegment("_FF")).toThrow(/UTF-8/);
});

test("permission node validation enforces Windline syntax", () => {
  expect(isValidPermissionNode("*")).toBe(true);
  expect(isValidPermissionNode("permissions.edit")).toBe(true);
  expect(isValidPermissionNode("agent.sessions.*")).toBe(true);
  expect(isValidPermissionNode("inference.native_tools.use")).toBe(true);

  expect(isValidPermissionNode("")).toBe(false);
  expect(isValidPermissionNode("agent.*.read")).toBe(false);
  expect(isValidPermissionNode("agent..read")).toBe(false);
  expect(isValidPermissionNode("agent.read.")).toBe(false);
  expect(isValidPermissionNode("a@b.read")).toBe(false);
  expect(() => assertValidPermissionNode("agent.*.read")).toThrow(/Invalid permission node/);
});

test("core and auth permission helpers build valid nodes", () => {
  expect(corePermissions.wildcard).toBe("*");
  expect(corePermissions.permissionsEdit).toBe("permissions.edit");
  expect(corePermissions.usersManage).toBe("users.manage");
  expect(corePermissions.tokensRevoke).toBe("tokens.revoke");
  expect(corePermissions.authenticationAll).toBe("authentication.*");
  expect(mintTokenPermissionNode("oidc:alice@example.com")).toBe(
    "authentication.oidc_3Aalice_40example_2Ecom.mintToken",
  );
  expect(corePermissions.mintToken("a_b")).toBe("authentication.a_5Fb.mintToken");
  expect(authPermissions.mintToken("alice")).toBe("authentication.alice.mintToken");
  expect(authPermissions.all).toBe("authentication.*");

  for (const node of [
    corePermissions.wildcard,
    corePermissions.permissionsEdit,
    corePermissions.usersManage,
    corePermissions.tokensRevoke,
    corePermissions.authenticationAll,
    corePermissions.mintToken("oidc:alice@example.com"),
    authPermissions.all,
    authPermissions.usersManage,
  ]) {
    expect(isValidPermissionNode(node)).toBe(true);
  }
});

test("scope permission node helpers produce valid nodes", () => {
  const generated = [
    agentPermissions.all,
    agentPermissions.projectsRead,
    agentPermissions.projectsWrite,
    agentPermissions.sessionsAll,
    agentPermissions.sessionsCreate,
    agentPermissions.triggersExecute,
    agentPermissions.subagentsSpawn,
    agentPermissions.messagesSearch,
    agentPermissions.sessionRead("sess_123-abc"),
    agentPermissions.sessionWrite("sess_123-abc"),
    agentPermissions.sessionAll("sess_123-abc"),

    contextPermissions.all,
    contextPermissions.promptRead,
    contextPermissions.skillsRead,
    contextPermissions.entriesWrite,
    contextPermissions.decoratorsWrite,
    contextPermissions.transformsWrite,

    inferencePermissions.all,
    inferencePermissions.modelsRead,
    inferencePermissions.run,
    inferencePermissions.nativeToolsUse,
    inferencePermissions.providersAll,
    inferencePermissions.providerRun("windline-codex"),
    inferencePermissions.providerRun("vendor.provider_1"),

    toolsPermissions.all,
    toolsPermissions.runsRead,
    toolsPermissions.runsManage,
    toolsPermissions.manage,

    triggersPermissions.all,
    triggersPermissions.create,
    triggersPermissions.read,
    triggersPermissions.manage,
    triggersPermissions.fire,
    triggersPermissions.externalDeliver,

    configPermissions.all,
    configPermissions.pluginsAll("windline-anthropic"),
    configPermissions.read("windline-anthropic"),
    configPermissions.write("windline-anthropic"),
    configPermissions.override("windline-anthropic"),
    configPermissions.action("windline-anthropic", "test-connection"),

    secretPermissions.all,
    secretPermissions.pluginAll("windline-anthropic"),
    secretPermissions.userAll("oidc:alice@example.com"),
    secretPermissions.pluginUserAll("windline-anthropic", "oidc:alice@example.com"),
  ];

  for (const op of SECRET_PERMISSION_OPERATIONS) {
    generated.push(
      secretPermissions.plugin("windline-anthropic", op),
      secretPermissions.user("alice@example.com", op),
      secretPermissions.pluginUser("windline-anthropic", "alice@example.com", op),
    );
  }

  for (const node of generated) {
    expect(isValidPermissionNode(node)).toBe(true);
  }

  expect(agentPermissions.sessionWrite("sess_1")).toBe("agent.sessions.sess_1.write");
  expect(() => agentPermissions.sessionRead("bad.session")).toThrow(/Invalid sessionId/);
  expect(inferencePermissions.providerRun("windline-codex")).toBe("inference.providers.windline-codex.run");
  expect(inferencePermissions.providerRun("a.b_c")).toBe("inference.providers.a_2Eb_5Fc.run");
  expect(configPermissions.read("provider.name")).toBe("config.plugins.provider_2Ename.read");
  expect(configPermissions.override("provider.name")).toBe("config.plugins.provider_2Ename.override");
  expect(configPermissions.write("provider.name")).toBe("config.plugins.provider_2Ename.write");
  expect(configPermissions.action("provider.name", "test_connection")).toBe(
    "config.plugins.provider_2Ename.action.test_5Fconnection",
  );
  expect(secretPermissions.forScope({ kind: "plugin", plugin: "windline-anthropic" }, "read")).toBe(
    "secret.plugin.windline-anthropic.read",
  );
  expect(secretPermissions.forScope({ kind: "user", userId: "a@b" }, "write")).toBe(
    "secret.user.a_40b.write",
  );
  expect(
    secretPermissions.forScope({ kind: "plugin_user", plugin: "windline-github", userId: "a_b" }, "rotate"),
  ).toBe("secret.plugin_user.windline-github.a_5Fb.rotate");

  expect(Object.isFrozen(permissions)).toBe(true);
  expect(permissions.agent).toBe(agentPermissions);
  expect(permissions.context).toBe(contextPermissions);
  expect(permissions.inference).toBe(inferencePermissions);
  expect(permissions.secret).toBe(secretPermissions);
  expect(permissions.tools).toBe(toolsPermissions);
  expect(permissions.triggers).toBe(triggersPermissions);
  expect(permissions.config).toBe(configPermissions);
  expect(permissions.auth).toBe(authPermissions);
  expect(permissions.core).toBe(corePermissions);
});
