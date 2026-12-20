import { AsyncLocalStorage } from "node:async_hooks";
import { configPermissions } from "@windline/sdk";
import type {
  ConfigContext, ConfigContextOptions, ConfigContextSource, ConfigExecution, ConfigHandle,
  ConfigPatch, ConfigRecord, JsonSchema,
} from "@windline/sdk";
import { ConfigContextStore, type StoredContext } from "./config-context-store";
import { checkContextFields } from "./config-view";
import type { PermissionsStore } from "./permissions-store";

interface Target {
  readonly name: string;
  readonly principal: string;
  readonly schema?: JsonSchema;
  readonly active: ConfigRecord;
}

interface Host<P extends Target> {
  home: string;
  store: PermissionsStore;
  plugins: ReadonlyMap<string, P>;
  check(plugin: P): void;
  validate(plugin: P, values: ConfigRecord): Promise<void>;
  copy(value: unknown, label: string): ConfigRecord;
  patch(values: ConfigRecord, patch: ConfigRecord): ConfigRecord;
}

interface Snapshot<P> {
  readonly values: Map<P, ConfigRecord>;
  readonly sources: Map<P, Map<string, ConfigContextSource>>;
  readonly grants: Map<P, Set<P>>;
}

interface Layer<P> {
  owner: P;
  persistent: boolean;
  data: StoredContext;
}

function label(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256 ||
      /[\u0000-\u001f\u007f-\u009f]/.test(value) || !value.isWellFormed()) {
    throw new Error(`Invalid config context ${field}.`);
  }
  return value;
}

export function createConfigContexts<P extends Target>(host: Host<P>) {
  const store = new ConfigContextStore(host.home);
  const execution = new AsyncLocalStorage<Snapshot<P> | undefined>();
  const layers = new WeakMap<ConfigContext, Layer<P>>();

  function checkAccess(owner: P, target: P) {
    host.check(owner);
    host.check(target);
    if (owner === target) return;
    const user = host.store.resolvePrincipal(owner.principal);
    if (!user || !host.store.hasPermission(user, configPermissions.override(target.name))) {
      throw new Error("Permission denied for contextual config override.");
    }
  }

  function targetFor(owner: P, name: string): P {
    const target = host.plugins.get(name);
    if (!target) throw new Error("Plugin configuration is unavailable.");
    checkAccess(owner, target);
    return target;
  }

  function checkGrants(snapshot?: Snapshot<P>) {
    if (!snapshot) return;
    for (const [owner, targets] of snapshot.grants) {
      for (const target of targets) checkAccess(owner, target);
    }
  }

  function checked(owner: P, handle: ConfigContext, expected?: number): Layer<P> {
    host.check(owner);
    const layer = layers.get(handle);
    if (!layer || layer.owner !== owner) throw new Error("Invalid or deleted config context for this plugin.");
    const { data, persistent } = layer;
    if ((expected !== undefined && data.revision !== expected) ||
        (persistent && store.readRevision(owner.name, data.id) !== data.revision)) {
      throw new Error("Config context revision is stale. Reopen it and retry.");
    }
    return layer;
  }

  function copyOverrides(overrides: unknown): StoredContext["overrides"] {
    const result = host.copy(overrides, "Config context");
    for (const value of Object.values(result)) {
      if (!value || typeof value !== "object" || Array.isArray(value) ||
          Object.values(value).some(item => item === null)) {
        throw new Error("Invalid stored config context.");
      }
    }
    return result as StoredContext["overrides"];
  }

  function open(owner: P, record: StoredContext, persistent: boolean): ConfigContext {
    const { id, title } = record;
    const layer = { owner, persistent, data: { ...record, overrides: copyOverrides(record.overrides) } };
    const handle: ConfigContext = Object.freeze({
      owner: owner.name, id, title, persistent,
      get revision() { return layer.data.revision; },
      get overrides() { return layer.data.overrides; },
      async patch(name: string, input: ConfigPatch, expected = layer.data.revision) {
        const { data } = checked(owner, handle, expected);
        if (typeof name !== "string" || !name) throw new Error("Invalid target plugin.");
        const patch = host.copy(input, "Config context patch");
        const previous = data.overrides[name];
        const next = host.patch(previous ?? {}, patch);
        const overrides = Object.assign(Object.create(null), data.overrides);
        if (Object.keys(next).length) overrides[name] = next;
        else delete overrides[name];
        const copied = copyOverrides(overrides);
        const prepared = persistent ? store.prepare(copied) : undefined;
        const frozen = prepared?.copy ?? copied;
        // Owners can discard obsolete overrides even after a target is removed.
        const clearing = previous && !overrides[name] && Object.keys(patch).every(key => Object.hasOwn(previous, key));
        if (!clearing) {
          const target = targetFor(owner, name);
          checkContextFields(target.schema, patch);
          checkContextFields(target.schema, next);
          const active = target.active;
          await host.validate(target, host.patch(active, next));
          // Validation can yield to another writer, a reload, unload or revocation.
          checkAccess(owner, target);
          if (active !== target.active) throw new Error("Plugin configuration changed. Retry the context patch.");
        }
        checked(owner, handle, expected);
        const saved = persistent
          ? store.savePrepared(owner.name, id, data.revision, prepared!)
          : { ...data, revision: data.revision + 1 };
        layer.data = { ...saved, overrides: frozen };
      },
      async delete() {
        const { data } = checked(owner, handle);
        if (persistent) store.delete(owner.name, id, data.revision);
        layers.delete(handle);
      },
    });
    layers.set(handle, layer);
    return handle;
  }

  async function run<T>(owner: P, contexts: readonly ConfigContext[], operation: () => T | Promise<T>): Promise<T> {
    host.check(owner);
    if (!Array.isArray(contexts) || typeof operation !== "function") throw new Error("Invalid config execution.");
    const parent = execution.getStore();
    const snapshot: Snapshot<P> = {
      values: new Map(parent?.values),
      sources: new Map(parent?.sources),
      grants: new Map(parent?.grants),
    };
    // Capture all active values before the first await, including plugins without overrides.
    for (const plugin of host.plugins.values()) {
      if (!snapshot.values.has(plugin)) snapshot.values.set(plugin, plugin.active);
    }
    const targets = new Set(snapshot.grants.get(owner));
    snapshot.grants.set(owner, targets);
    const changed = new Set<P>();
    for (const handle of contexts) {
      const { data } = checked(owner, handle);
      const source = Object.freeze({ owner: owner.name, id: data.id, title: data.title });
      for (const [name, patch] of Object.entries(data.overrides)) {
        const target = targetFor(owner, name);
        checkContextFields(target.schema, patch);
        targets.add(target);
        if (!changed.has(target)) {
          changed.add(target);
          snapshot.sources.set(target, new Map(snapshot.sources.get(target)));
        }
        for (const key of Object.keys(patch)) snapshot.sources.get(target)!.set(key, source);
        snapshot.values.set(target, host.patch(snapshot.values.get(target)!, patch));
      }
    }
    // Separate layers can each be valid yet conflict when combined.
    for (const target of changed) await host.validate(target, snapshot.values.get(target)!);
    host.check(owner);
    checkGrants(snapshot);
    return execution.run(snapshot, operation);
  }

  function forPlugin(owner: P): Pick<ConfigHandle,
    "createContext" | "getContext" | "listContexts" | "get" | "run" | "capture" | "explain"> {
    const get = () => {
      host.check(owner);
      return execution.getStore()?.values.get(owner) ?? owner.active;
    };
    return {
      get,
      explain(key) {
        const value = get()[key];
        const source = execution.getStore()?.sources.get(owner)?.get(key);
        return Object.freeze(source ? { value, source } : { value });
      },
      async createContext(options: ConfigContextOptions) {
        const id = label(options?.id, "id");
        const { title: rawTitle = id, persistent = false } = options;
        const title = label(rawTitle, "title");
        if (typeof persistent !== "boolean") throw new Error("Invalid config context persistence.");
        host.check(owner);
        return open(owner, persistent ? store.open(owner.name, id, title) : { id, title, revision: 0, overrides: {} }, persistent);
      },
      async getContext(id) {
        host.check(owner);
        const record = store.read(owner.name, label(id, "id"));
        return record && open(owner, record, true);
      },
      async listContexts() {
        host.check(owner);
        return Object.freeze(store.list(owner.name).map(record => open(owner, record, true)));
      },
      run: (contexts, operation) => run(owner, contexts, operation),
      capture(): ConfigExecution {
        host.check(owner);
        const snapshot = execution.getStore();
        return operation => {
          host.check(owner);
          checkGrants(snapshot);
          return execution.run(snapshot, operation);
        };
      },
    };
  }

  return {
    forPlugin,
    global<T>(operation: () => T): T { return execution.run(undefined, operation); },
    close() { store.close(); execution.disable(); },
  };
}
