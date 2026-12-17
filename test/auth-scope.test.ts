import { expect, test } from "bun:test";
import { startCore } from "@windline/core";
import { getAuthForm, isAuthFormPayload } from "@windline/sdk";
import type { AuthProviderInfo, BeginLoginResult, CompleteLoginResult, PluginContext } from "@windline/sdk";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

test("a UI can follow two provider-defined forms through auth@1 before receiving a Core token", async () => {
  await withTempHome(async home => {
    // Test provider uses fixed answers. Challenge state and verification stay in the provider.
    await writePlugin(home, "two-step", { provides: ["auth@1"] }, `
      let context;
      const pending = new Map();
      const password = { fields: [{ id: "pass", type: "secret", label: "Password", required: true }] };
      const otp = { fields: [{ id: "otp", type: "secret", label: "Code", autocomplete: "one-time-code", required: true }] };
      function challenge(caller, form) {
        const challengeId = crypto.randomUUID();
        const expiresAt = Date.now() + 60000;
        pending.set(challengeId, { caller, form, expiresAt });
        return { challengeId, flow: "credentials", expiresAt };
      }
      export default {
        init(c) { context = c; },
        scopes: { "auth@1": {
          describe() { return { id: context.name, label: "Two steps", flow: "credentials", form: password }; },
          beginLogin({ caller }) { return challenge(caller, password); },
          completeLogin({ caller }, { challengeId, payload }) {
            const state = pending.get(challengeId);
            if (!state || caller !== state.caller || Date.now() >= state.expiresAt) throw new Error("Login failed.");
            pending.delete(challengeId);
            if (state.form === password && payload.pass === "test-password") {
              return { status: "continue", ...challenge(caller, otp), form: otp };
            }
            if (state.form !== otp || payload.otp !== "001234") throw new Error("Login failed.");
            const minted = context.tokens.mint({ userId: "alice", externalId: "external" });
            return { ...minted, provider: context.name, externalId: "external", authenticatedAt: minted.createdAt };
          },
        } },
      };
    `);
    const client = await writePlugin(home, "ui", { require: ["auth@1"] }, `
      export let scopes;
      export default { init(context) { scopes = context.scopes; } };
    `);
    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      const p = core.permissions;
      p.createUser("alice");
      p.attachAuth("alice", "two-step", "external");
      p.createUser("issuer");
      p.attachPrincipal("plugin:two-step", "issuer");
      p.grantUserPermission("issuer", p.mintTokenNode("alice"));

      const { scopes }: PluginContext = await loadPlugin(client);
      const browser = scopes.as("first");
      const info = await browser.call("auth@1", "two-step", "describe") as AuthProviderInfo;
      const initial = await browser.call("auth@1", "two-step", "beginLogin") as BeginLoginResult;
      const submit = async (challengeId: string, payload: Record<string, string>) =>
        await browser.call("auth@1", "two-step", "completeLogin", { challengeId, payload }) as CompleteLoginResult;

      const first = { pass: "test-password" };
      expect(isAuthFormPayload(getAuthForm(info, initial)!, first)).toBe(true);
      const next = await submit(initial.challengeId, first);
      if (next.status !== "continue") throw new Error("Premature login");
      expect(next.challengeId).not.toBe(initial.challengeId);
      expect(next).not.toHaveProperty("token");
      expect(JSON.stringify(next)).not.toContain(first.pass);
      await expect(submit(initial.challengeId, first)).rejects.toThrow("Login failed.");

      const payload = { otp: "001234" };
      const form = getAuthForm(info, next)!;
      expect(isAuthFormPayload(form, first)).toBe(false);
      expect(isAuthFormPayload(form, payload)).toBe(true);
      await expect(scopes.as("second").call("auth@1", "two-step", "completeLogin", {
        challengeId: next.challengeId, payload,
      })).rejects.toThrow("Login failed.");
      const result = await submit(next.challengeId, payload);
      if (result.status === "continue") throw new Error("Unexpected third step");
      expect(core.tokens.verify(result.token).userId).toBe("alice");
      await expect(submit(next.challengeId, payload)).rejects.toThrow("Login failed.");
    } finally {
      await core.stop();
    }
  });
});
