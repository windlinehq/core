import { scopes } from "@windline/sdk";
import type { CallInfo, Cardinality, PluginManifest, ScopeHandle, ScopeRef, ScopesHandle } from "@windline/sdk";

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayFilter = Array.prototype.filter;
const arrayFind = Array.prototype.find;
const arrayFrom = Array.from;
const arrayIsArray = Array.isArray;
const arrayMap = Array.prototype.map;
const arrayPush = Array.prototype.push;
const arraySort = Array.prototype.sort;
const mapDelete = Map.prototype.delete;
const mapGet = Map.prototype.get;
const mapKeys = Map.prototype.keys;
const mapSet = Map.prototype.set;
const setAdd = Set.prototype.add;
const setDelete = Set.prototype.delete;
const setHas = Set.prototype.has;
const stringIndexOf = String.prototype.indexOf;
const stringSlice = String.prototype.slice;
const NativeMap = Map;
const NativeSet = Set;
const NativeString = String;
const NativeError = Error;
const NativeRangeError = RangeError;
const NativeTypeError = TypeError;
const jsonStringify = JSON.stringify;
const numberIsFinite = Number.isFinite;
const NativePromise = Promise;
const promiseResolve = Promise.resolve;
const promiseThen = Promise.prototype.then;
const scheduleTimeout = setTimeout;
const cancelTimeout = clearTimeout;

const defaultDrainTimeoutMs = 10_000;
const maxDrainTimeoutMs = 25_000;

function scopeName(ref: ScopeRef): string {
  return reflectApply(stringSlice, ref, [0, reflectApply(stringIndexOf, ref, ["@"])]);
}

export function scopeCardinality(ref: ScopeRef): Cardinality {
  const name = scopeName(ref);
  return reflectApply(arrayFind, scopes, [(scope: (typeof scopes)[number]) => scope.name === name])?.cardinality ?? "single";
}

export function checkScopeCardinality(manifests: PluginManifest[]): void {
  const providerByName = new NativeMap<string, string>();
  for (const manifest of manifests) {
    for (const ref of manifest.provides ?? []) {
      if (scopeCardinality(ref) === "multiple") continue;
      const name = scopeName(ref);

      const first = reflectApply(mapGet, providerByName, [name]);
      if (first !== undefined && first !== manifest.name) {
        // Disabling a provider needs a priority rule from the owner.
        throw new NativeError(`Scope "${name}" allows one provider. Plugins ${jsonStringify(first)} and ${jsonStringify(manifest.name)} both provide it.`);
      }
      reflectApply(mapSet, providerByName, [name, manifest.name]);
    }
  }
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !arrayIsArray(value);
}

export function readScopeImplementations(provides: ScopeRef[], scopes: unknown): Map<ScopeRef, object> {
  const declared = scopes === undefined ? {} : scopes;
  if (!isObject(declared)) throw new NativeError("The scopes field must be an object.");

  const refs = new NativeSet<string>(provides);
  for (const ref of reflectOwnKeys(declared)) {
    if (typeof ref !== "string" || !reflectApply(setHas, refs, [ref])) {
      throw new NativeError(`Unexpected implementation for scope ${jsonStringify(NativeString(ref))}.`);
    }
  }

  const implementations = new NativeMap<ScopeRef, object>();
  for (const ref of provides) {
    const property = objectGetOwnPropertyDescriptor(declared, ref);
    if (!property) throw new NativeError(`Missing implementation for scope "${ref}".`);
    const implementation: unknown = property.value;
    if (!isObject(implementation)) throw new NativeError(`Implementation for scope "${ref}" must be an object.`);
    for (const method of reflectOwnKeys(implementation)) {
      if (typeof objectGetOwnPropertyDescriptor(implementation, method)?.value !== "function") {
        throw new NativeError(`Method ${jsonStringify(NativeString(method))} of scope "${ref}" must be a function.`);
      }
    }
    reflectApply(mapSet, implementations, [ref, implementation]);
  }
  return implementations;
}

type Provider = { name: string; implementation: object };
type ScopeEntry = { providers: Provider[]; consumers: string[] };
type DrainWaiter = () => void;

export function createScopeRegistry(options?: {
  scopeCallTimeoutMs?: number;
  onCallFailure?: (info: { plugin: string; ref: ScopeRef; method: string; error: unknown }) => void;
  onCallTimeout?: (info: { plugin: string; ref: ScopeRef; method: string; timeoutMs: number }) => void;
}) {
  const timeoutMs = options?.scopeCallTimeoutMs;
  const entries = new NativeMap<ScopeRef, ScopeEntry>();
  const drainingProviders = new NativeSet<string>();
  const activeCalls = new NativeMap<string, number>();
  const drainWaiters = new NativeSet<DrainWaiter>();

  function providerNames(names: string[]): string[] {
    if (!arrayIsArray(names)) throw new NativeTypeError("Provider names must be an array.");
    const unique = new NativeSet<string>();
    for (const name of names) {
      if (typeof name !== "string" || name.length === 0) {
        throw new NativeTypeError("Provider names must be non-empty strings.");
      }
      reflectApply(setAdd, unique, [name]);
    }
    return arrayFrom(unique);
  }

  function hasActiveCalls(names: readonly string[]): boolean {
    for (const name of names) {
      if ((reflectApply(mapGet, activeCalls, [name]) ?? 0) > 0) return true;
    }
    return false;
  }

  function notifyDrainWaiters(): void {
    for (const waiter of drainWaiters) waiter();
  }

  function beginCall(name: string): void {
    reflectApply(mapSet, activeCalls, [name, (reflectApply(mapGet, activeCalls, [name]) ?? 0) + 1]);
  }

  function finishCall(name: string): void {
    const remaining = (reflectApply(mapGet, activeCalls, [name]) ?? 1) - 1;
    if (remaining > 0) reflectApply(mapSet, activeCalls, [name, remaining]);
    else reflectApply(mapDelete, activeCalls, [name]);
    notifyDrainWaiters();
  }

  function entryFor(ref: ScopeRef): ScopeEntry {
    let entry: ScopeEntry | undefined = reflectApply(mapGet, entries, [ref]);
    if (!entry) {
      entry = { providers: [], consumers: [] };
      reflectApply(mapSet, entries, [ref, entry]);
    }
    return entry;
  }

  function providerFor(ref: ScopeRef, providerName?: string): Provider {
    const entry: ScopeEntry | undefined = reflectApply(mapGet, entries, [ref]);
    const providers = entry?.providers ?? [];
    if (providerName !== undefined) {
      validateProviderName(providerName);
      const provider: Provider | undefined = reflectApply(arrayFind, providers, [
        (provider: Provider) => provider.name === providerName,
      ]);
      if (!provider) {
        throw new NativeError(`Provider ${jsonStringify(providerName)} is not a started provider for scope "${ref}".`);
      }
      return provider;
    }
    if (scopeCardinality(ref) === "multiple") {
      throw new NativeError(`Scope "${ref}" is a multi-provider scope. Specify a provider name with scopes.call("${ref}", providerName, method, ...args).`);
    }
    if (providers.length === 0) throw new NativeError(`No started provider for scope "${ref}".`);
    if (providers.length > 1) throw new NativeError(`Scope "${ref}" has multiple started providers.`);
    return providers[0];
  }

  async function dispatch(ref: ScopeRef, caller: string, checkActive: () => void, method: string, args: unknown[], providerName?: string): Promise<unknown> {
    checkActive();
    const { name, implementation } = providerFor(ref, providerName);
    if (reflectApply(setHas, drainingProviders, [name])) {
      throw new NativeError(`Provider ${jsonStringify(name)} is draining and does not accept new scope calls.`);
    }
    const fn = objectGetOwnPropertyDescriptor(implementation, method)?.value;
    if (typeof fn !== "function") {
      throw new NativeError(`Provider ${jsonStringify(name)} for scope "${ref}" has no method ${jsonStringify(method)}.`);
    }
    const call = objectCreate(null) as CallInfo;
    objectDefineProperty(call, "caller", { value: caller, enumerable: true });
    objectFreeze(call);

    const callArgs = [call];
    for (let i = 0; i < args.length; i++) {
      objectDefineProperty(callArgs, i + 1, { value: args[i], enumerable: true, configurable: true, writable: true });
    }
    let timer: ReturnType<typeof scheduleTimeout> | undefined;
    let timedOut = false;
    let invocationReturned = false;
    beginCall(name);
    try {
      const result: unknown = reflectApply(fn, implementation, callArgs);
      invocationReturned = true;
      if (timeoutMs === undefined || timeoutMs <= 0 || !numberIsFinite(timeoutMs)) {
        try {
          return await result;
        } finally {
          finishCall(name);
        }
      }

      const callPromise: Promise<unknown> = reflectApply(promiseResolve, NativePromise, [result]);
      return await new NativePromise<unknown>((resolve, reject) => {
        // The caller may time out while the provider keeps working. Track the
        // underlying promise until it settles so drain waits for actual work.
        reflectApply(promiseThen, callPromise, [
          (value: unknown) => { finishCall(name); resolve(value); },
          (error: unknown) => { finishCall(name); reject(error); },
        ]);
        timer = scheduleTimeout(() => {
          timedOut = true;
          try {
            options?.onCallTimeout?.({ plugin: name, ref, method, timeoutMs });
          } catch {
            // A notification failure must not replace the timeout error.
          }
          reject(new NativeError(`Scope call "${ref}.${method}" on provider ${jsonStringify(name)} timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      });
    } catch (error) {
      if (!invocationReturned) finishCall(name);
      if (!timedOut) {
        try { options?.onCallFailure?.({ plugin: name, ref, method, error }); } catch { /* Preserve the provider failure. */ }
      }
      throw error;
    } finally {
      if (timer !== undefined) cancelTimeout(timer);
    }
  }

  async function drain(names: string[], requestedTimeoutMs = defaultDrainTimeoutMs): Promise<void> {
    const selected = providerNames(names);
    if (typeof requestedTimeoutMs !== "number" || !numberIsFinite(requestedTimeoutMs) ||
        requestedTimeoutMs < 1 || requestedTimeoutMs > maxDrainTimeoutMs) {
      throw new NativeRangeError(`Drain timeout must be a finite number from 1 to ${maxDrainTimeoutMs}ms.`);
    }
    for (const name of selected) reflectApply(setAdd, drainingProviders, [name]);
    if (!hasActiveCalls(selected)) return;

    // A timeout reports incomplete work but leaves providers drained until
    // Core resumes them or unregisters them.
    await new NativePromise<void>((resolve, reject) => {
      let timer: ReturnType<typeof scheduleTimeout> | undefined;
      const cleanup = () => {
        reflectApply(setDelete, drainWaiters, [waiter]);
        if (timer !== undefined) cancelTimeout(timer);
      };
      const waiter = () => {
        if (hasActiveCalls(selected)) return;
        cleanup();
        resolve();
      };
      reflectApply(setAdd, drainWaiters, [waiter]);
      timer = scheduleTimeout(() => {
        const pending = selected
          .map((name) => ({ name, count: reflectApply(mapGet, activeCalls, [name]) ?? 0 }))
          .filter(({ count }) => count > 0)
          .map(({ name, count }) => `${jsonStringify(name)} (${count} active ${count === 1 ? "call" : "calls"})`)
          .join(", ");
        cleanup();
        reject(new NativeError(`Timed out draining providers ${selected.map((name) => jsonStringify(name)).join(", ")} after ${requestedTimeoutMs}ms; still active: ${pending || "unknown work"}.`));
      }, requestedTimeoutMs);
      waiter();
    });
  }

  function resume(names: string[]): void {
    for (const name of providerNames(names)) reflectApply(setDelete, drainingProviders, [name]);
    notifyDrainWaiters();
  }

  function scope(ref: ScopeRef, caller: string, checkActive: () => void): ScopeHandle {
    const handle = objectCreate(null) as ScopeHandle;
    objectDefineProperty(handle, "call", {
      value: (method: string, ...args: unknown[]) => dispatch(ref, caller, checkActive, method, args),
      enumerable: true,
    });
    objectDefineProperty(handle, "as", {
      value: (suffix: string) => {
        checkActive();
        if (typeof suffix !== "string" || suffix.length === 0) {
          throw new NativeTypeError("Principal suffix must be a non-empty string.");
        }
        return scope(ref, `${caller}:${suffix}`, checkActive);
      },
    });
    return objectFreeze(handle);
  }

  function scopesHandle(caller: string, dependencies: Set<ScopeRef>, checkActive: () => void, pluginName: string): ScopesHandle {
    const handle = objectCreate(null) as ScopesHandle;
    objectDefineProperty(handle, "providers", {
      value: (ref: ScopeRef) => {
        checkActive();
        validateRef(ref);
        return sortedProviders(ref);
      },
      enumerable: true,
    });
    objectDefineProperty(handle, "call", {
      value: async (ref: ScopeRef, providerName: string, method: string, ...args: unknown[]) => {
        checkActive();
        validateRef(ref);
        if (!reflectApply(setHas, dependencies, [ref])) {
          throw new NativeError(`Plugin ${jsonStringify(pluginName)} did not declare scope "${ref}" in require or want.`);
        }
        validateProviderName(providerName);
        return await dispatch(ref, caller, checkActive, method, args, providerName);
      },
      enumerable: true,
    });
    objectDefineProperty(handle, "as", {
      value: (suffix: string) => {
        checkActive();
        if (typeof suffix !== "string" || suffix.length === 0) {
          throw new NativeTypeError("Principal suffix must be a non-empty string.");
        }
        return scopesHandle(`${caller}:${suffix}`, dependencies, checkActive, pluginName);
      },
    });
    return objectFreeze(handle);
  }

  function validateRef(ref: ScopeRef): void {
    if (typeof ref !== "string") throw new NativeTypeError("Scope ref must be a string.");
  }

  function validateProviderName(providerName: string): void {
    if (typeof providerName !== "string" || providerName.length === 0) {
      throw new NativeTypeError("Provider name must be a non-empty string.");
    }
  }

  function providers(ref: ScopeRef): string[] {
    const entry: ScopeEntry | undefined = reflectApply(mapGet, entries, [ref]);
    return entry ? reflectApply(arrayMap, entry.providers, [({ name }: Provider) => name]) : [];
  }

  function sortedProviders(ref: ScopeRef): string[] {
    const names = providers(ref);
    reflectApply(arraySort, names, [(a: string, b: string) => a < b ? -1 : a > b ? 1 : 0]);
    return names;
  }

  function consumers(ref: ScopeRef): string[] {
    const entry: ScopeEntry | undefined = reflectApply(mapGet, entries, [ref]);
    return [...(entry?.consumers ?? [])];
  }

  return {
    drain,
    resume,
    register(name: string, implementations: Map<ScopeRef, object>, dependencies: Set<ScopeRef>) {
      for (const [ref, implementation] of implementations) {
        reflectApply(arrayPush, entryFor(ref).providers, [{ name, implementation }]);
      }
      for (const ref of dependencies) reflectApply(arrayPush, entryFor(ref).consumers, [name]);
    },
    unregister(name: string) {
      reflectApply(setDelete, drainingProviders, [name]);
      for (const [ref, entry] of entries) {
        entry.providers = reflectApply(arrayFilter, entry.providers, [(provider: Provider) => provider.name !== name]);
        entry.consumers = reflectApply(arrayFilter, entry.consumers, [(consumer: string) => consumer !== name]);
        if (entry.providers.length === 0 && entry.consumers.length === 0) reflectApply(mapDelete, entries, [ref]);
      }
      notifyDrainWaiters();
    },
    hasProvider(ref: ScopeRef): boolean {
      const entry: ScopeEntry | undefined = reflectApply(mapGet, entries, [ref]);
      return (entry?.providers.length ?? 0) > 0;
    },
    scope,
    scopesHandle,
    providers,
    sortedProviders,
    consumers,
    listScopes() {
      return arrayFrom(reflectApply(mapKeys, entries, []) as Iterable<ScopeRef>, (ref) => ({ ref, providers: providers(ref), consumers: consumers(ref) }));
    },
  };
}
