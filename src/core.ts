import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ConfigRecord, PluginDefinition, ScopeRef } from "@windline/sdk";
import { configSlice, copyConfigRecord } from "./config";
import { createEventBus, readEventHooks } from "./events";
import { ensureHome, ensurePluginDataDir, resolveHome } from "./home";
import { readPluginManifest } from "./manifest";
import { checkScopeCardinality, createScopeRegistry, readScopeImplementations } from "./scopes";

type ValidatedPlugin = Awaited<ReturnType<typeof readPluginManifest>>;
type RegisteredPlugin = ValidatedPlugin & { dataDir: string };
type StartedPlugin = Pick<RegisteredPlugin, "manifest" | "dataDir"> & {
  deactivate: (message: string) => void;
  unload: PluginDefinition["unload"];
};
type PluginReport = { name: string; reason: string };

const NativeError = Error;
const NativeTypeError = TypeError;
const MAX_CONFIG_BYTES = 1024 * 1024;
const jsonStringify = JSON.stringify;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const reflectApply = Reflect.apply;
const arrayReverse = Array.prototype.reverse;
const mapForEach = Map.prototype.forEach;
const numberToString = Number.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringPadStart = String.prototype.padStart;
const parseToml = Bun.TOML.parse;
const clone = structuredClone;

function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  try {
    const message = (error as { message?: unknown } | null)?.message;
    if (typeof message === "string") return message;
  } catch {}
  return "Unknown error.";
}

function singleLine(text: string): string {
  let line = "";
  for (let i = 0; i < text.length; i++) {
    const code = reflectApply(stringCharCodeAt, text, [i]);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      const hex = reflectApply(numberToString, code, [16]);
      line += `\\u${reflectApply(stringPadStart, hex, [4, "0"])}`;
    } else {
      line += text[i];
    }
  }
  return line;
}

function readUnload(definition: PluginDefinition): StartedPlugin["unload"] {
  const property = objectGetOwnPropertyDescriptor(definition, "unload");
  if (!property) return;
  if (objectHasOwn(property, "value")) {
    const { value } = property;
    if (value === undefined) return;
    if (typeof value === "function") return () => reflectApply(value, definition, []);
  }
  throw new NativeError("The unload field must be a function.");
}

export async function startCore(options: { home?: string; log?: (message: string) => void } = {}) {
  const home = resolveHome(options);
  await ensureHome(home);
  const configPath = join(home, "config.toml");
  let configSize: number;
  try {
    configSize = (await stat(configPath)).size;
  } catch (error) {
    throw new NativeError(`Cannot read config.toml. ${errorMessage(error)}`);
  }
  if (configSize > MAX_CONFIG_BYTES) {
    throw new NativeError("Invalid config.toml. File exceeds the 1 MiB limit.");
  }
  let configBytes: Buffer;
  try {
    configBytes = await readFile(configPath);
  } catch (error) {
    throw new NativeError(`Cannot read config.toml. ${errorMessage(error)}`);
  }
  if (configBytes.byteLength > MAX_CONFIG_BYTES) {
    throw new NativeError("Invalid config.toml. File exceeds the 1 MiB limit.");
  }
  let config: object;
  try {
    config = parseToml(configBytes);
  } catch (error) {
    throw new NativeError(`Invalid config.toml. ${errorMessage(error)}`);
  }

  const log = options.log ?? console.error;
  const started = new Map<string, StartedPlugin>();
  const rejected: PluginReport[] = [];
  const crashed: PluginReport[] = [];
  const unloadErrors: PluginReport[] = [];
  const registry = createScopeRegistry();
  const events = createEventBus();
  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  let unloading = Promise.resolve();

  function checkRunning() {
    if (stopped) throw new NativeError("Core has stopped.");
  }

  function reject(name: string, reason: string) {
    rejected.push({ name, reason });
    logSafely(`Plugin ${jsonStringify(name)} rejected. ${reason}`);
  }

  function unloadInOrder(plugins: StartedPlugin[], reports: PluginReport[] = []): Promise<void> {
    const previous = unloading;
    unloading = (async () => {
      await previous;
      for (const { name, reason } of reports) {
        logLifecycle(`Plugin ${jsonStringify(name)} crashed. ${reason}`);
      }
      for (const { manifest: { name }, unload } of plugins) {
        try {
          await unload?.();
        } catch (error) {
          const reason = errorMessage(error);
          unloadErrors.push({ name, reason });
          logLifecycle(`Plugin ${jsonStringify(name)} failed to unload. ${reason}`);
        }
      }
    })();
    return unloading;
  }

  function logLifecycle(message: string) {
    logSafely(message);
  }

  function logSafely(message: string) {
    try { log(message); } catch {}
  }

  const entries = await readdir(join(home, "plugins"), { withFileTypes: true });
  const folders = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const valid: ValidatedPlugin[] = [];
  for (const folder of folders) {
    try {
      valid.push(await readPluginManifest(home, folder));
    } catch (error) {
      reject(folder, errorMessage(error));
    }
  }
  checkScopeCardinality(valid.map(({ manifest }) => manifest));

  const pending: RegisteredPlugin[] = [];
  for (const plugin of valid) {
    try {
      const dataDir = await ensurePluginDataDir(home, plugin.manifest.name);
      pending.push({ ...plugin, dataDir });
    } catch (error) {
      reject(plugin.manifest.name, `Cannot create the data directory. ${errorMessage(error)}`);
    }
  }

  while (pending.length > 0) {
    const next = pending.findIndex(({ manifest }) => manifest.require.every(registry.hasProvider));
    if (next === -1) break;

    const [{ manifest, entryPath, dataDir }] = pending.splice(next, 1);
    const { name } = manifest;
    const principal = `plugin:${name}`;
    const logPrefix = `plugin ${singleLine(name)}: `;
    let inactive: string | undefined;
    function checkActive() {
      checkRunning();
      if (inactive !== undefined) throw new NativeError(inactive);
    }
    const emitter = events.bindEmitter(principal, manifest.provides, checkActive);
    function deactivate(message: string) {
      inactive = message;
      emitter.unregister(manifest.hooks);
    }
    try {
      const { default: definition } = await import(pathToFileURL(entryPath).href) as { default?: PluginDefinition };
      if (typeof definition !== "object" || definition === null || typeof definition.init !== "function") {
        throw new Error("Entry module must default export an object with an init function.");
      }
      const implementations = readScopeImplementations(manifest.provides, definition.scopes);
      const hooks = readEventHooks(manifest.hooks, definition);
      const unload = readUnload(definition);
      const dependencies = new Set([...manifest.require, ...manifest.want]);
      const missingWantedScopes = manifest.want.filter((scope) => !registry.hasProvider(scope));
      const slice = configSlice(config, name);
      // Validate the slice here once the schema language is chosen.
      await definition.init({
        name,
        dataDir,
        missingWantedScopes,
        config: slice,
        log(message: string) {
          checkActive();
          if (typeof message !== "string") throw new NativeTypeError("Log message must be a string.");
          log(`${logPrefix}${singleLine(message)}`);
        },
        emit: emitter.emit,
        scope(ref: ScopeRef) {
          checkActive();
          if (!dependencies.has(ref)) {
            throw new NativeError(`Plugin ${jsonStringify(name)} did not declare scope "${ref}" in require or want.`);
          }
          return registry.scope(ref, principal, checkActive);
        },
      });
      registry.register(name, implementations, dependencies);
      emitter.start(hooks);
      started.set(name, {
        manifest,
        dataDir,
        unload,
        deactivate,
      });
    } catch (error) {
      deactivate(`Plugin ${jsonStringify(name)} failed to start.`);
      registry.unregister(name);
      reject(name, `Plugin failed to start. ${errorMessage(error)}`);
    }
  }

  for (const { manifest } of pending) {
    const missing = manifest.require.filter((scope) => !registry.hasProvider(scope));
    reject(manifest.name, `No started provider for required scopes ${missing.join(", ")}.`);
  }

  function remove(plugin: StartedPlugin, message: string) {
    const { name } = plugin.manifest;
    plugin.deactivate(message);
    registry.unregister(name);
    started.delete(name);
  }

  return {
    home,
    get plugins() {
      return Array.from(started.values(), ({ manifest, dataDir }) => ({ manifest: clone(manifest), dataDir }));
    },
    schemas() {
      const schemas = objectCreate(null) as Record<string, ConfigRecord | undefined>;
      reflectApply(mapForEach, started, [({ manifest }: StartedPlugin) => {
        const schema = objectGetOwnPropertyDescriptor(manifest, "config")?.value;
        if (schema !== undefined) schemas[manifest.name] = copyConfigRecord(schema);
      }]);
      return objectFreeze(schemas);
    },
    rejected,
    get crashed() { return clone(crashed); },
    get unloadErrors() { return clone(unloadErrors); },
    providers: registry.providers,
    consumers: registry.consumers,
    listScopes: registry.listScopes,
    stop() {
      if (stopPromise) return stopPromise;
      stopped = true;
      const plugins = Array.from(started.values());
      reflectApply(arrayReverse, plugins, []);
      for (const plugin of plugins) remove(plugin, "Core has stopped.");
      stopPromise = unloadInOrder(plugins);
      return stopPromise;
    },
    // Core never calls crash itself while attribution of stray errors is open.
    async crash(name: string, reason: unknown) {
      const message = errorMessage(reason);
      checkRunning();
      const plugin = started.get(name);
      if (!plugin) throw new NativeError(`No started plugin named ${jsonStringify(name)}.`);

      const lost = new Map<ScopeRef, string>();
      const plugins: StartedPlugin[] = [];
      const reports: PluginReport[] = [];

      function takeDown(plugin: StartedPlugin, reason: string) {
        const { name, provides } = plugin.manifest;
        remove(plugin, `Plugin ${jsonStringify(name)} has crashed.`);
        plugins.push(plugin);
        reports.push({ name, reason });
        for (const ref of provides) {
          if (!registry.hasProvider(ref)) lost.set(ref, name);
        }
      }

      takeDown(plugin, message);
      while (lost.size > 0) {
        let dependent: string | undefined;
        for (let i = 0; i < folders.length; i++) {
          const name = folders[i];
          const candidate = started.get(name);
          if (!candidate) continue;
          for (let j = 0; j < candidate.manifest.require.length; j++) {
            if (lost.has(candidate.manifest.require[j])) {
              dependent = name;
              break;
            }
          }
          if (dependent !== undefined) break;
        }
        if (dependent === undefined) break;
        const plugin = started.get(dependent)!;
        let ref: ScopeRef | undefined;
        for (let i = 0; i < plugin.manifest.require.length; i++) {
          if (lost.has(plugin.manifest.require[i])) {
            ref = plugin.manifest.require[i];
            break;
          }
        }
        if (ref === undefined) break;
        takeDown(plugin, `Lost required scope "${ref}" after plugin ${jsonStringify(lost.get(ref))} crashed.`);
      }
      for (const report of reports) crashed.push(report);
      await unloadInOrder(plugins, reports);
    },
  };
}
