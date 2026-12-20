import { pathToFileURL } from "node:url";
import { INFERENCE_ERROR_CODES } from "@windline/sdk";
import type {
  ConfigExtension,
  ConfigRecord,
  LifecycleSeverity,
  PluginCliHost,
  PluginContext,
  PluginDefinition,
  PluginLifecycleEvent,
  PluginMetadata,
  PluginRunInvocation,
  ScopeRef,
} from "@windline/sdk";
import { configSlice, copyConfigRecord, readConfig } from "./config";
import { createConfigRuntime } from "./config-runtime";
import { errorMessage } from "./errors";
import { createEventBus, readEditableFields, readEventHooks, readEventSchemas } from "./events";
import { ensureHome, ensurePluginDataDir, resolveHome } from "./home";
import { listPluginFolders, readPluginManifest } from "./manifest";
import {
  createHostPermissionsHandle,
  createHostTokensHandle,
  createPluginPermissionsHandle,
  createPluginTokensHandle,
} from "./permissions-api";
import { openPermissionsStore, ROOT_USER_ID } from "./permissions-store";
import { createPluginCliHost } from "./plugin-cli";
import { checkScopeCardinality, createScopeRegistry, readScopeImplementations } from "./scopes";
import { createTokenManager } from "./tokens";

export interface StartCoreOptions {
  home?: string;
  log?: (message: string) => void;
  checkTimeoutMs?: number;
  scopeCallTimeoutMs?: number;
  tokenDefaultTtlMs?: number;
  tokenMaxTtlMs?: number;
  now?: () => number;
  cliInvocation?: boolean;
}

type ValidatedPlugin = Awaited<ReturnType<typeof readPluginManifest>>;
type RegisteredPlugin = ValidatedPlugin & { dataDir: string };
type StartedPlugin = Pick<RegisteredPlugin, "manifest" | "dataDir"> & {
  metadata: PluginMetadata;
  context: PluginContext;
  deactivate: (message: string) => void;
  unload: PluginDefinition["unload"];
  run: PluginDefinition["run"];
  configDescribe?: ConfigExtension["describe"];
};
type PluginReport = { name: string; reason: string };

const NativeError = Error;
const NativeTypeError = TypeError;
const jsonStringify = JSON.stringify;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const arrayIsArray = Array.isArray;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayReverse = Array.prototype.reverse;
const mapForEach = Map.prototype.forEach;
const numberToString = Number.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const stringPadStart = String.prototype.padStart;
const clone = structuredClone;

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

function readOptionalMethod<K extends "unload" | "run">(
  definition: PluginDefinition,
  field: K,
): PluginDefinition[K] {
  const property = objectGetOwnPropertyDescriptor(definition, field);
  if (!property) return undefined;
  if (objectHasOwn(property, "value")) {
    const { value } = property;
    if (value === undefined) return undefined;
    if (typeof value === "function") {
      return ((...args: unknown[]) => reflectApply(value, definition, args)) as PluginDefinition[K];
    }
  }
  throw new NativeError(`The ${field} field must be a function.`);
}

function readConfigExtension(definition: PluginDefinition): ConfigExtension | undefined {
  const property = objectGetOwnPropertyDescriptor(definition, "config");
  if (!property) return undefined;
  if (!objectHasOwn(property, "value")) throw new NativeError("The config field must be an object.");
  if (property.value === undefined) return undefined;
  if (typeof property.value !== "object" || property.value === null || arrayIsArray(property.value)) {
    throw new NativeError("The config field must be an object.");
  }
  const source = property.value as object;
  const result: Record<string, unknown> = objectCreate(null);
  const fields = ["validate", "describe", "action"] as const;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const descriptor = objectGetOwnPropertyDescriptor(source, field);
    if (!descriptor) continue;
    if (!objectHasOwn(descriptor, "value")) throw new NativeError(`Config ${field} must be a function.`);
    const method = descriptor.value;
    if (method === undefined) continue;
    if (typeof method !== "function") throw new NativeError(`Config ${field} must be a function.`);
    result[field] = (...args: unknown[]) => reflectApply(method, source, args);
  }
  const keys = reflectOwnKeys(source);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (typeof key !== "string" || (key !== "validate" && key !== "describe" && key !== "action")) {
      throw new NativeError(`Unexpected config extension field ${jsonStringify(String(key))}.`);
    }
  }
  return objectFreeze(result) as ConfigExtension;
}

export async function startCore(options: StartCoreOptions = {}) {
  const home = resolveHome(options);
  await ensureHome(home);
  const config = await readConfig(home);

  const log = options.log ?? console.error;
  const cliInvocation = options.cliInvocation === true;
  const started = new Map<string, StartedPlugin>();
  const rejected: PluginReport[] = [];
  const crashed: PluginReport[] = [];
  const unloadErrors: PluginReport[] = [];
  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  let unloading = Promise.resolve();

  function checkRunning() {
    if (stopped) throw new NativeError("Core has stopped.");
  }

  function logLifecycle(message: string) {
    logSafely(message);
  }

  function logSafely(message: string) {
    try { log(message); } catch {}
  }

  function reject(name: string, reason: string) {
    rejected.push({ name, reason });
    logSafely(`Plugin ${jsonStringify(name)} rejected. ${reason}`);
  }

  const folders = await listPluginFolders(home);
  const valid: ValidatedPlugin[] = [];
  for (const folder of folders) {
    try {
      valid.push(await readPluginManifest(home, folder));
    } catch (error) {
      reject(folder, errorMessage(error));
    }
  }
  checkScopeCardinality(valid.map(({ manifest }) => manifest));

  const events = createEventBus({
    checkTimeoutMs: options.checkTimeoutMs,
    onHookFailure(principal, key, stage) {
      const name = reflectApply(stringSlice, principal, ["plugin:".length]);
      logSafely(singleLine(`plugin ${name}: Hook ${key} ${stage}.`));
    },
  });
  const store = openPermissionsStore(home);
  let tokens: ReturnType<typeof createTokenManager>;
  try {
    tokens = createTokenManager({
      home,
      store,
      defaultTtlMs: options.tokenDefaultTtlMs,
      maxTtlMs: options.tokenMaxTtlMs,
      now: options.now,
    });
  } catch (error) {
    store.close();
    throw error;
  }
  const configRuntime = createConfigRuntime({ home, initial: config, store, tokens, checkRunning, log: logSafely });

  function severityForActivePlugin(name: string, provides: readonly ScopeRef[]): LifecycleSeverity {
    for (let i = 0; i < provides.length; i++) {
      const active = registry.providers(provides[i]);
      let others = 0;
      for (let j = 0; j < active.length; j++) {
        if (active[j] !== name) others++;
      }
      if (others === 0) return "fatal";
    }
    return "minor";
  }

  function severityAfterRemoval(provides: readonly ScopeRef[]): LifecycleSeverity {
    for (let i = 0; i < provides.length; i++) {
      if (!registry.hasProvider(provides[i])) return "fatal";
    }
    return "minor";
  }

  const registry = createScopeRegistry({
    scopeCallTimeoutMs: options.scopeCallTimeoutMs,
    onCallFailure({ plugin, ref, method, error }) {
      // Caller suffixes can be login challenges. Arguments and error messages can contain secrets.
      let detail = "";
      if (ref === "inference@1" && error && typeof error === "object") {
        const failure = objectGetOwnPropertyDescriptor(error, "inferenceError")?.value;
        const code = failure && objectGetOwnPropertyDescriptor(failure, "code")?.value;
        if (typeof code === "string" && objectHasOwn(INFERENCE_ERROR_CODES, code)) {
          if (code === "cancelled") return;
          detail = ` code=${code}`;
        }
      }
      logSafely(singleLine(`plugin ${plugin}: ${ref}.${method} failed${detail}`));
    },
    onCallTimeout({ plugin, ref, method, timeoutMs }) {
      if (stopped || !started.has(plugin)) return;
      const reason = `Scope call "${ref}.${method}" timed out after ${timeoutMs}ms.`;
      void emitMia(plugin, reason).catch(() => {});
    },
  });

  async function emitMia(name: string, reason: string): Promise<void> {
    const plugin = started.get(name);
    if (!plugin) return;
    const provides = [...plugin.manifest.provides];
    const severity = severityForActivePlugin(name, provides);
    logLifecycle(`Plugin ${jsonStringify(name)} is MIA. ${reason}`);
    const payload: PluginLifecycleEvent = {
      plugin: name,
      scopes: provides,
      severity,
      reason,
    };
    await events.emitCore("PluginMIA", payload, { excludePrincipal: `plugin:${name}` });
  }

  function unloadInOrder(
    plugins: StartedPlugin[],
    reports: PluginReport[] = [],
    options?: {
      closeStore?: boolean;
      unloadedEvents?: readonly { payload: PluginLifecycleEvent; excludePrincipal: string }[];
      unloadedHooks?: ReturnType<typeof events.snapshotHooks>;
    },
  ): Promise<void> {
    const previous = unloading;
    unloading = (async () => {
      await previous;
      for (const { name, reason } of reports) {
        logLifecycle(`Plugin ${jsonStringify(name)} crashed. ${reason}`);
      }
      for (let i = 0; i < plugins.length; i++) {
        const { manifest: { name }, unload } = plugins[i];
        try {
          await unload?.();
        } catch (error) {
          const reason = errorMessage(error);
          unloadErrors.push({ name, reason });
          logLifecycle(`Plugin ${jsonStringify(name)} failed to unload. ${reason}`);
        }
        const unloadedEvent = options?.unloadedEvents?.[i];
        if (unloadedEvent && options?.unloadedHooks && options.unloadedHooks.length > 0) {
          await events.emitCore("PluginUnloaded", unloadedEvent.payload, {
            hooks: options.unloadedHooks,
            excludePrincipal: unloadedEvent.excludePrincipal,
          });
        }
      }
      if (options?.closeStore) {
        store.close();
      }
    })();
    return unloading;
  }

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

    const [{ manifest, entryPath, dataDir, icon }] = pending.splice(next, 1);
    const { name } = manifest;
    const principal = `plugin:${name}`;
    const logPrefix = `plugin ${singleLine(name)}: `;
    let inactive: string | undefined;
    let eventSchemaKeys: string[] = [];
    let editableFieldKeys: string[] = [];
    let configUnregister: (() => void) | undefined;
    function checkActive() {
      checkRunning();
      if (inactive !== undefined) throw new NativeError(inactive);
    }
    const emitter = events.bindEmitter(principal, manifest.provides, checkActive);
    function deactivate(message: string) {
      inactive = message;
      emitter.unregister(manifest.hooks, eventSchemaKeys, editableFieldKeys);
      configUnregister?.();
      configUnregister = undefined;
    }
    try {
      const { default: definition } = await import(pathToFileURL(entryPath).href) as { default?: PluginDefinition };
      if (typeof definition !== "object" || definition === null || typeof definition.init !== "function") {
        throw new Error("Entry module must default export an object with an init function.");
      }
      const implementations = readScopeImplementations(manifest.provides, definition.scopes);
      const configExtension = readConfigExtension(definition);
      const hooks = readEventHooks(manifest.hooks, definition);
      const eventSchemas = readEventSchemas(manifest.provides, definition);
      eventSchemaKeys = eventSchemas.map(({ key }) => key);
      const editableFields = readEditableFields(manifest.provides, definition);
      editableFieldKeys = editableFields.map(({ key }) => key);
      const unload = readOptionalMethod(definition, "unload");
      const run = readOptionalMethod(definition, "run");
      const dependencies = new Set([...manifest.require, ...manifest.want]);
      const missingWantedScopes = manifest.want.filter((scope) => !registry.hasProvider(scope));
      const slice = configSlice(config, name);
      await configRuntime.validateInitial(name, manifest.config, configExtension, slice);
      const configRegistration = configRuntime.registerPlugin({
        name,
        principal,
        schema: manifest.config,
        extension: configExtension,
        checkActive,
      });
      configUnregister = configRegistration.unregister;
      const scopesApi = registry.scopesHandle(principal, dependencies, checkActive, name);
      const permissionsApi = createPluginPermissionsHandle({
        store,
        tokens,
        pluginName: name,
        principal,
        checkActive,
      });
      const tokensApi = createPluginTokensHandle({
        authProvider: manifest.provides.includes("auth@1"),
        store,
        tokens,
        pluginName: name,
        principal,
        checkActive,
      });
      const context: PluginContext = {
        name,
        dataDir,
        missingWantedScopes,
        config: configRegistration.handle,
        scopes: scopesApi,
        pluginMetadata(pluginName) {
          checkActive();
          return started.get(pluginName)?.metadata;
        },
        permissions: permissionsApi,
        tokens: tokensApi,
        ...(cliInvocation ? { cliInvocation: true } : {}),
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
      };
      await definition.init(context);
      configRegistration.started();
      registry.register(name, implementations, dependencies);
      emitter.start(hooks, eventSchemas, editableFields);
      started.set(name, {
        manifest,
        metadata: objectFreeze({
          name,
          ...(manifest.displayName === undefined ? {} : { displayName: manifest.displayName }),
          ...(icon === undefined ? {} : { icon }),
        }),
        dataDir,
        context,
        unload,
        run,
        configDescribe: configExtension?.describe,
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

  function collectTakeDown(
    initial: StartedPlugin,
    initialReason: string,
    kind: "crash" | "unload",
  ) {
    const lost = new Map<ScopeRef, string>();
    const plugins: StartedPlugin[] = [];
    const reports: PluginReport[] = [];
    const payloads: PluginLifecycleEvent[] = [];

    function takeDown(plugin: StartedPlugin, reason: string) {
      const { name, provides } = plugin.manifest;
      const inactiveMessage = kind === "crash"
        ? `Plugin ${jsonStringify(name)} has crashed.`
        : `Plugin ${jsonStringify(name)} has unloaded.`;
      remove(plugin, inactiveMessage);
      const severity = severityAfterRemoval(provides);
      plugins.push(plugin);
      reports.push({ name, reason });
      payloads.push({
        plugin: name,
        scopes: [...provides],
        severity,
        reason,
      });
      for (const ref of provides) {
        if (!registry.hasProvider(ref)) lost.set(ref, name);
      }
    }

    takeDown(initial, initialReason);
    while (lost.size > 0) {
      let dependent: string | undefined;
      for (let i = 0; i < folders.length; i++) {
        const candidateName = folders[i];
        const candidate = started.get(candidateName);
        if (!candidate) continue;
        for (let j = 0; j < candidate.manifest.require.length; j++) {
          if (lost.has(candidate.manifest.require[j])) {
            dependent = candidateName;
            break;
          }
        }
        if (dependent !== undefined) break;
      }
      if (dependent === undefined) break;
      const dep = started.get(dependent)!;
      let ref: ScopeRef | undefined;
      for (let i = 0; i < dep.manifest.require.length; i++) {
        if (lost.has(dep.manifest.require[i])) {
          ref = dep.manifest.require[i];
          break;
        }
      }
      if (ref === undefined) break;
      const verb = kind === "crash" ? "crashed" : "unloaded";
      takeDown(dep, `Lost required scope "${ref}" after plugin ${jsonStringify(lost.get(ref))} ${verb}.`);
    }

    return { plugins, reports, payloads };
  }

  const hostPermissions = createHostPermissionsHandle({ store, tokens, checkRunning });
  const hostTokens = createHostTokensHandle({ store, tokens, checkRunning });
  configRuntime.startWatching();

  return {
    home,
    dbPath: store.dbPath,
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
    permissions: hostPermissions,
    tokens: hostTokens,
    getRootCliToken() {
      checkRunning();
      return tokens.ensureRootCliToken();
    },
    async describePluginOverview(name: string) {
      checkRunning();
      const plugin = started.get(name);
      if (!plugin || plugin.run) return undefined;
      let displays: readonly { title: string; text: string; tone?: string; group?: string }[] | undefined;
      let actions: readonly { id: string; title: string; description?: string; group?: string }[] | undefined;
      if (plugin.configDescribe) {
        try {
          const details = await plugin.configDescribe({
            values: plugin.context.config.get(),
            userId: ROOT_USER_ID,
          });
          if (Array.isArray(details?.displays)) {
            displays = details.displays.map((item) => ({
              title: String(item.title),
              text: String(item.text),
              ...(item.tone ? { tone: String(item.tone) } : {}),
              ...(item.group ? { group: String(item.group) } : {}),
            }));
          }
          if (Array.isArray(details?.actions)) {
            actions = details.actions.map((item) => ({
              id: String(item.id),
              title: String(item.title),
              ...(item.description ? { description: String(item.description) } : {}),
              ...(item.group ? { group: String(item.group) } : {}),
            }));
          }
        } catch {
          // Read-only overview skips dynamic details if describe fails.
        }
      }
      const schema = objectGetOwnPropertyDescriptor(plugin.manifest, "config")?.value;
      return {
        name: plugin.manifest.name,
        ...(plugin.manifest.shortname ? { shortname: plugin.manifest.shortname } : {}),
        ...(plugin.manifest.displayName ? { displayName: plugin.manifest.displayName } : {}),
        provides: [...plugin.manifest.provides],
        ...(schema !== undefined ? { configSchema: copyConfigRecord(schema) } : {}),
        ...(displays?.length ? { displays } : {}),
        ...(actions?.length ? { actions } : {}),
      };
    },
    async runPlugin(name: string, args: readonly string[] = [], cli?: PluginCliHost): Promise<number> {
      checkRunning();
      const plugin = started.get(name);
      if (!plugin) throw new NativeError(`No started plugin named ${jsonStringify(name)}.`);
      if (!plugin.run) throw new NativeError(`Plugin ${jsonStringify(name)} does not define a run command.`);
      const token = tokens.ensureRootCliToken();
      const hostCli = cli ?? createPluginCliHost();
      const invocation: PluginRunInvocation = objectFreeze({
        __proto__: null,
        args: objectFreeze([...args]),
        userId: ROOT_USER_ID,
        token,
        context: plugin.context,
        cli: hostCli,
      }) as PluginRunInvocation;
      const exitCode = await plugin.run(invocation);
      return typeof exitCode === "number" ? exitCode : 0;
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopped = true;
      stopPromise = (async () => {
        await configRuntime.close();
        const unloadedHooks = events.snapshotHooks("core:PluginUnloaded");
        const plugins = Array.from(started.values());
        reflectApply(arrayReverse, plugins, []);
        const unloadedEvents: { payload: PluginLifecycleEvent; excludePrincipal: string }[] = [];
        for (const plugin of plugins) {
          const provides = [...plugin.manifest.provides];
          remove(plugin, "Core has stopped.");
          const severity = severityAfterRemoval(provides);
          unloadedEvents.push({
            payload: {
              plugin: plugin.manifest.name,
              scopes: provides,
              severity,
              reason: "Core stopped.",
            },
            excludePrincipal: `plugin:${plugin.manifest.name}`,
          });
        }
        await unloadInOrder(plugins, [], {
          closeStore: true,
          unloadedEvents,
          unloadedHooks,
        });
      })();
      return stopPromise;
    },
    async unload(name: string, reason: unknown = "Plugin unloaded.") {
      const message = errorMessage(reason);
      checkRunning();
      const plugin = started.get(name);
      if (!plugin) throw new NativeError(`No started plugin named ${jsonStringify(name)}.`);

      const { plugins, payloads } = collectTakeDown(plugin, message, "unload");
      const hooks = events.snapshotHooks("core:PluginUnloaded");
      await unloadInOrder(plugins);
      for (const payload of payloads) {
        await events.emitCore("PluginUnloaded", payload, { hooks, excludePrincipal: `plugin:${payload.plugin}` });
      }
    },
    async mia(name: string, reason: unknown) {
      const message = errorMessage(reason);
      checkRunning();
      const plugin = started.get(name);
      if (!plugin) throw new NativeError(`No started plugin named ${jsonStringify(name)}.`);
      await emitMia(name, message);
    },
    async crash(name: string, reason: unknown) {
      const message = errorMessage(reason);
      checkRunning();
      const plugin = started.get(name);
      if (!plugin) throw new NativeError(`No started plugin named ${jsonStringify(name)}.`);

      const { plugins, reports, payloads } = collectTakeDown(plugin, message, "crash");
      for (const report of reports) crashed.push(report);
      const hooks = events.snapshotHooks("core:PluginKIA");
      await unloadInOrder(plugins, reports);
      for (const payload of payloads) {
        await events.emitCore("PluginKIA", payload, { hooks, excludePrincipal: `plugin:${payload.plugin}` });
      }
    },
  };
}
