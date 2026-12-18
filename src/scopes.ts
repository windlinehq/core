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
const setHas = Set.prototype.has;
const stringIndexOf = String.prototype.indexOf;
const stringSlice = String.prototype.slice;
const NativeMap = Map;
const NativeSet = Set;
const NativeString = String;
const NativeError = Error;
const NativeTypeError = TypeError;
const jsonStringify = JSON.stringify;
const numberIsFinite = Number.isFinite;
const NativePromise = Promise;
const promiseResolve = Promise.resolve;
const promiseThen = Promise.prototype.then;
const scheduleTimeout = setTimeout;
const cancelTimeout = clearTimeout;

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

export function createScopeRegistry(options?: {
  scopeCallTimeoutMs?: number;
  onCallFailure?: (info: { plugin: string; ref: ScopeRef; method: string; error: unknown }) => void;
  onCallTimeout?: (info: { plugin: string; ref: ScopeRef; method: string; timeoutMs: number }) => void;
}) {
  const timeoutMs = options?.scopeCallTimeoutMs;
  const entries = new NativeMap<ScopeRef, ScopeEntry>();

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
    try {
      const result: unknown = reflectApply(fn, implementation, callArgs);
      if (timeoutMs === undefined || timeoutMs <= 0 || !numberIsFinite(timeoutMs)) return await result;

      const callPromise: Promise<unknown> = reflectApply(promiseResolve, NativePromise, [result]);
      return await new NativePromise<unknown>((resolve, reject) => {
        // Keep observing the call even if the timer settles the race first.
        reflectApply(promiseThen, callPromise, [resolve, reject]);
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
      if (!timedOut) {
        try { options?.onCallFailure?.({ plugin: name, ref, method, error }); } catch { /* Preserve the provider failure. */ }
      }
      throw error;
    } finally {
      if (timer !== undefined) cancelTimeout(timer);
    }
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
    register(name: string, implementations: Map<ScopeRef, object>, dependencies: Set<ScopeRef>) {
      for (const [ref, implementation] of implementations) {
        reflectApply(arrayPush, entryFor(ref).providers, [{ name, implementation }]);
      }
      for (const ref of dependencies) reflectApply(arrayPush, entryFor(ref).consumers, [name]);
    },
    unregister(name: string) {
      for (const [ref, entry] of entries) {
        entry.providers = reflectApply(arrayFilter, entry.providers, [(provider: Provider) => provider.name !== name]);
        entry.consumers = reflectApply(arrayFilter, entry.consumers, [(consumer: string) => consumer !== name]);
        if (entry.providers.length === 0 && entry.consumers.length === 0) reflectApply(mapDelete, entries, [ref]);
      }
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
