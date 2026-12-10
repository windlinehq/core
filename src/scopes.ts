import { scopes } from "@windline/sdk";
import type { CallInfo, PluginManifest, ScopeHandle, ScopeRef } from "@windline/sdk";

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayFilter = Array.prototype.filter;

export function checkScopeCardinality(manifests: PluginManifest[]): void {
  const providerByName = new Map<string, string>();
  for (const manifest of manifests) {
    for (const ref of manifest.provides ?? []) {
      const name = ref.slice(0, ref.indexOf("@"));
      const cardinality = scopes.find((scope) => scope.name === name)?.cardinality ?? "single";
      if (cardinality === "multiple") continue;

      const first = providerByName.get(name);
      if (first !== undefined && first !== manifest.name) {
        // Disabling a provider needs a priority rule from the owner.
        throw new Error(`Scope "${name}" allows one provider. Plugins ${JSON.stringify(first)} and ${JSON.stringify(manifest.name)} both provide it.`);
      }
      providerByName.set(name, manifest.name);
    }
  }
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readScopeImplementations(provides: ScopeRef[], scopes: unknown): Map<ScopeRef, object> {
  const declared = scopes === undefined ? {} : scopes;
  if (!isObject(declared)) throw new Error("The scopes field must be an object.");

  const refs = new Set<string>(provides);
  for (const ref of reflectOwnKeys(declared)) {
    if (typeof ref !== "string" || !refs.has(ref)) {
      throw new Error(`Unexpected implementation for scope ${JSON.stringify(String(ref))}.`);
    }
  }

  const implementations = new Map<ScopeRef, object>();
  for (const ref of provides) {
    const property = objectGetOwnPropertyDescriptor(declared, ref);
    if (!property) throw new Error(`Missing implementation for scope "${ref}".`);
    const implementation: unknown = property.value;
    if (!isObject(implementation)) throw new Error(`Implementation for scope "${ref}" must be an object.`);
    for (const method of reflectOwnKeys(implementation)) {
      if (typeof objectGetOwnPropertyDescriptor(implementation, method)?.value !== "function") {
        throw new Error(`Method ${JSON.stringify(String(method))} of scope "${ref}" must be a function.`);
      }
    }
    implementations.set(ref, implementation);
  }
  return implementations;
}

type Provider = { name: string; implementation: object };
type ScopeEntry = { providers: Provider[]; consumers: string[] };

export function createScopeRegistry() {
  const entries = new Map<ScopeRef, ScopeEntry>();

  function entryFor(ref: ScopeRef): ScopeEntry {
    let entry = entries.get(ref);
    if (!entry) {
      entry = { providers: [], consumers: [] };
      entries.set(ref, entry);
    }
    return entry;
  }

  function providerFor(ref: ScopeRef): Provider {
    const providers = entries.get(ref)?.providers ?? [];
    if (providers.length === 0) throw new Error(`No started provider for scope "${ref}".`);
    if (providers.length > 1) throw new Error(`Scope "${ref}" has multiple started providers.`);
    return providers[0];
  }

  async function dispatch(ref: ScopeRef, caller: string, checkActive: () => void, method: string, args: unknown[]): Promise<unknown> {
    checkActive();
    const { name, implementation } = providerFor(ref);
    const fn = objectGetOwnPropertyDescriptor(implementation, method)?.value;
    if (typeof fn !== "function") {
      throw new Error(`Provider ${JSON.stringify(name)} for scope "${ref}" has no method ${JSON.stringify(method)}.`);
    }
    const call = objectCreate(null) as CallInfo;
    objectDefineProperty(call, "caller", { value: caller, enumerable: true });
    objectFreeze(call);

    const callArgs = [call];
    for (let i = 0; i < args.length; i++) {
      objectDefineProperty(callArgs, i + 1, { value: args[i], enumerable: true, configurable: true, writable: true });
    }
    return reflectApply(fn, implementation, callArgs);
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
          throw new TypeError("Principal suffix must be a non-empty string.");
        }
        return scope(ref, `${caller}:${suffix}`, checkActive);
      },
    });
    return objectFreeze(handle);
  }

  function providers(ref: ScopeRef): string[] {
    return entries.get(ref)?.providers.map(({ name }) => name) ?? [];
  }

  function consumers(ref: ScopeRef): string[] {
    return [...(entries.get(ref)?.consumers ?? [])];
  }

  return {
    register(name: string, implementations: Map<ScopeRef, object>, dependencies: Set<ScopeRef>) {
      for (const [ref, implementation] of implementations) {
        entryFor(ref).providers.push({ name, implementation });
      }
      for (const ref of dependencies) entryFor(ref).consumers.push(name);
    },
    unregister(name: string) {
      for (const [ref, entry] of entries) {
        entry.providers = reflectApply(arrayFilter, entry.providers, [(provider) => provider.name !== name]);
        entry.consumers = reflectApply(arrayFilter, entry.consumers, [(consumer) => consumer !== name]);
        if (entry.providers.length === 0 && entry.consumers.length === 0) entries.delete(ref);
      }
    },
    hasProvider(ref: ScopeRef): boolean {
      return (entries.get(ref)?.providers.length ?? 0) > 0;
    },
    scope,
    providers,
    consumers,
    listScopes() {
      return Array.from(entries.keys(), (ref) => ({ ref, providers: providers(ref), consumers: consumers(ref) }));
    },
  };
}
