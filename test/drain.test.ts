import { expect, test } from "bun:test";
import type { ScopeRef } from "@windline/sdk";
import { createScopeRegistry } from "../src/scopes";

const ref: ScopeRef = "example@1";

function registryFor(implementation: object, options?: { scopeCallTimeoutMs?: number }) {
  const registry = createScopeRegistry(options);
  registry.register("provider", new Map([[ref, implementation]]), new Set());
  return registry;
}

test("drain blocks new calls and waits for every concurrent call to settle", async () => {
  const releases: Array<() => void> = [];
  const registry = registryFor({ wait: () => new Promise<void>((resolve) => releases.push(resolve)) });
  const handle = registry.scope(ref, "plugin:consumer", () => {});
  const calls = [handle.call("wait"), handle.call("wait")];
  expect(releases).toHaveLength(2);

  let drained = false;
  const draining = registry.drain(["provider"], 1_000).then(() => { drained = true; });
  await expect(handle.call("wait")).rejects.toThrow('Provider "provider" is draining');
  releases[0]!();
  await calls[0];
  await Promise.resolve();
  expect(drained).toBe(false);
  releases[1]!();
  await calls[1];
  await draining;
  expect(drained).toBe(true);
});

test("drain waits for provider work after the scope call has timed out", async () => {
  let finish!: () => void;
  const registry = registryFor({ wait: () => new Promise<void>((resolve) => { finish = resolve; }) }, {
    scopeCallTimeoutMs: 5,
  });
  const handle = registry.scope(ref, "plugin:consumer", () => {});
  await expect(handle.call("wait")).rejects.toThrow(/timed out after 5ms/);

  let drained = false;
  const draining = registry.drain(["provider"], 1_000).then(() => { drained = true; });
  await Promise.resolve();
  expect(drained).toBe(false);
  await expect(handle.call("wait")).rejects.toThrow('Provider "provider" is draining');

  finish();
  await draining;
  expect(drained).toBe(true);
});

test("provider failures release active counts and a timed out drain can be resumed", async () => {
  let finish!: () => void;
  const registry = registryFor({
    fail: () => { throw new Error("provider failed"); },
    wait: () => new Promise<void>((resolve) => { finish = resolve; }),
    ready: () => "ready",
  });
  const handle = registry.scope(ref, "plugin:consumer", () => {});
  await expect(handle.call("fail")).rejects.toThrow("provider failed");
  await registry.drain(["provider"], 20);
  registry.resume(["provider"]);

  const active = handle.call("wait");
  await expect(registry.drain(["provider"], 10)).rejects.toThrow(/Timed out draining providers.*1 active call/);
  await expect(handle.call("ready")).rejects.toThrow('Provider "provider" is draining');
  registry.resume(["provider"]);
  await expect(handle.call("ready")).resolves.toBe("ready");
  finish();
  await active;
});

test("unregister clears a completed drain before a provider with the same name is registered again", async () => {
  const registry = registryFor({ ready: () => "old" });
  const handle = registry.scope(ref, "plugin:consumer", () => {});
  await registry.drain(["provider"], 20);
  await expect(handle.call("ready")).rejects.toThrow('Provider "provider" is draining');

  registry.unregister("provider");
  registry.register("provider", new Map([[ref, { ready: () => "new" }]]), new Set());
  await expect(handle.call("ready")).resolves.toBe("new");
});

test("drain timeout limits are independent from scope call timeouts", async () => {
  const registry = registryFor({ ready: () => "ready" }, { scopeCallTimeoutMs: 1 });
  await expect(registry.drain([], 25_001)).rejects.toThrow("Drain timeout must be a finite number from 1 to 25000ms.");
  await expect(registry.drain([], Number.NaN)).rejects.toThrow("Drain timeout must be a finite number from 1 to 25000ms.");
  await expect(registry.drain([], 1)).resolves.toBeUndefined();
});
