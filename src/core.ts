import { join } from "node:path";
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
import { importPlugin } from "./plugin-import";
import { readDisabledPlugins, setPluginDisabled } from "./plugin-state";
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
  drainTimeoutMs?: number;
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
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const arrayIsArray = Array.isArray;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayReverse = Array.prototype.reverse;
const arraySplice = Array.prototype.splice;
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
  let mutationQueue = Promise.resolve();
  const importAttempts = new Set<string>();
  const retryNames = new Set<string>();
  const takingDown = new Set<string>();

  function checkRunning() {
    if (stopped) throw new NativeError("Core has stopped.");
  }

  function checkAcceptingWork() {
    if (stopped || stopPromise) throw new NativeError("Core has stopped.");
  }

  function serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = mutationQueue.then(operation, operation);
    mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  function logLifecycle(message: string) {
    logSafely(message);
  }

  function logSafely(message: string) {
    try { log(message); } catch {}
  }

  function reject(name: string, reason: string) {
    let previous = -1;
    for (let i = 0; i < rejected.length; i++) {
      if (rejected[i].name === name) { previous = i; break; }
    }
    if (previous >= 0) reflectApply(arraySplice, rejected, [previous, 1]);
    rejected.push({ name, reason });
    logSafely(`Plugin ${jsonStringify(name)} rejected. ${reason}`);
  }

  const folders = await listPluginFolders(home);
  const disabled = await readDisabledPlugins(home);
  const valid: ValidatedPlugin[] = [];
  const coldFailed: string[] = [];
  for (const folder of folders) {
    try {
      valid.push(await readPluginManifest(home, folder));
    } catch (error) {
      coldFailed.push(folder);
      reject(folder, errorMessage(error));
    }
  }
  checkScopeCardinality(valid.filter(({ manifest }) => !disabled.has(manifest.name)).map(({ manifest }) => manifest));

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

  async function startPlugin(plugin: RegisteredPlugin, configSnapshot: object, live = false): Promise<void> {
    const { manifest, entryPath, dataDir, icon } = plugin;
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
      if (live) await validateCandidate(plugin);
      await events.emitCore("PluginPreLoad", { plugin: name, scopes: [...manifest.provides] });
      const fresh = importAttempts.has(name);
      importAttempts.add(name);
      const { default: definition } = await importPlugin(entryPath, fresh, join(home, "plugins", name));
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
      const slice = configSlice(configSnapshot, name);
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
      const context = {
        name,
        dataDir,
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
      } as PluginContext;
      reflectApply(objectDefineProperty, Object, [context, "missingWantedScopes", {
        enumerable: true,
        get: () => {
          const missing: ScopeRef[] = [];
          for (const scope of manifest.want) if (!registry.hasProvider(scope)) missing.push(scope);
          return missing;
        },
      }]);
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
      await events.emitCore("PluginLoaded", { plugin: name, scopes: [...manifest.provides] });
    } catch (error) {
      deactivate(`Plugin ${jsonStringify(name)} failed to start.`);
      registry.unregister(name);
      started.delete(name);
      throw new NativeError(`Plugin failed to start. ${errorMessage(error)}`);
    }
  }

  async function loadBatch(
    candidates: RegisteredPlugin[],
    initialFailed: string[] = [],
    configSnapshot: object = config,
    live = false,
  ): Promise<{ loaded: string[]; failed: string[] }> {
    const pending = candidates.filter(({ manifest }) => !started.has(manifest.name));
    const loaded: string[] = [];
    const failed = [...initialFailed];
    while (pending.length > 0) {
      const eligible = pending.filter(({ manifest }) => manifest.require.every(registry.hasProvider));
      if (!eligible.length) break;

      // A consumer can call a specific provider during init, even when another
      // provider for the same scope is already running. Prefer to try them all.
      function firstWithoutWaits(providers: RegisteredPlugin[]) {
        const scopes = new Set(providers.flatMap(({ manifest }) => manifest.provides));
        return eligible.find(({ manifest }) => !manifest.want.some(ref => scopes.has(ref)));
      }
      // Ignore blocked providers, then break optional cycles in batch order.
      const plugin = firstWithoutWaits(pending) ?? firstWithoutWaits(eligible) ?? eligible[0];
      pending.splice(pending.indexOf(plugin), 1);
      const { name } = plugin.manifest;
      try {
        await startPlugin(plugin, configSnapshot, live);
        retryNames.delete(name);
        loaded.push(name);
      } catch (error) {
        retryNames.delete(name);
        failed.push(name);
        reject(name, errorMessage(error));
      }
    }
    for (const { manifest } of pending) {
      const missing = manifest.require.filter((scope) => !registry.hasProvider(scope));
      retryNames.add(manifest.name);
      failed.push(manifest.name);
      reject(manifest.name, `No started provider for required scopes ${missing.join(", ")}.`);
    }
    const result = { loaded: [...new Set(loaded)], failed: [...new Set(failed)] };
    await events.emitCore("PluginPostLoad", { plugins: result.loaded, failed: result.failed });
    return result;
  }

  async function registeredCandidates(target: RegisteredPlugin) {
    const candidates = [target];
    const failed: string[] = [];
    // Only the requested plugin and consumers unblocked by this batch may
    // start. Searching disk for missing providers could revive a crashed
    // or explicitly unloaded plugin during an unrelated install.
    const available = new Set(target.manifest.provides);
    if (!available.size || !retryNames.size) return { candidates, failed };
    const waiting: ValidatedPlugin[] = [];
    for (const folder of await listPluginFolders(home)) {
      if (!retryNames.has(folder) || folder === target.manifest.name || disabled.has(folder) || started.has(folder)) continue;
      try {
        waiting.push(await readPluginManifest(home, folder));
      } catch (error) {
        failed.push(folder);
        reject(folder, errorMessage(error));
      }
    }
    while (waiting.length) {
      const next = waiting.findIndex(({ manifest }) =>
        manifest.require.some(ref => available.has(ref)) &&
        manifest.require.every(ref => available.has(ref) || registry.hasProvider(ref)));
      if (next === -1) break;
      const [plugin] = waiting.splice(next, 1);
      const { name, provides } = plugin.manifest;
      try {
        const dataDir = await ensurePluginDataDir(home, name);
        candidates.push({ ...plugin, dataDir });
        for (const ref of provides) available.add(ref);
      } catch (error) {
        failed.push(name);
        reject(name, `Cannot create the data directory. ${errorMessage(error)}`);
      }
    }
    return { candidates, failed };
  }

  async function validateCandidate(plugin: RegisteredPlugin): Promise<void> {
    const { name } = plugin.manifest;
    const others = Array.from(started.values())
      .filter(({ manifest }) => manifest.name !== name)
      .map(({ manifest }) => manifest);
    for (const folder of await listPluginFolders(home)) {
      if (folder === name || disabled.has(folder) || started.has(folder)) continue;
      const other = await readPluginManifest(home, folder).catch(() => undefined);
      if (other) others.push(other.manifest);
    }
    try {
      for (const manifest of others) checkScopeCardinality([plugin.manifest, manifest]);
    } catch (error) {
      // A new conflicting provider must not break the next startup. During
      // reload the original provider is still running and keeps its state.
      if (!started.has(name)) {
        await setPluginDisabled(home, plugin.manifest.name, true);
        disabled.add(plugin.manifest.name);
      }
      throw error;
    }
  }

  const initialCandidates: RegisteredPlugin[] = [];
  const initialFailed: string[] = [...coldFailed];
  for (const plugin of valid) {
    if (disabled.has(plugin.manifest.name)) continue;
    try {
      const dataDir = await ensurePluginDataDir(home, plugin.manifest.name);
      initialCandidates.push({ ...plugin, dataDir });
    } catch (error) {
      initialFailed.push(plugin.manifest.name);
      reject(plugin.manifest.name, `Cannot create the data directory. ${errorMessage(error)}`);
    }
  }
  await loadBatch(initialCandidates, initialFailed, config);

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
      for (const candidateName of started.keys()) {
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
      retryNames.add(dependent);
      takeDown(dep, `Lost required scope "${ref}" after plugin ${jsonStringify(lost.get(ref))} ${verb}.`);
    }

    return { plugins, reports, payloads };
  }

  function removalNames(initial: StartedPlugin): string[] {
    const removing = new Set([initial.manifest.name]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const candidate of started.values()) {
        const name = candidate.manifest.name;
        if (removing.has(name)) continue;
        const losesRequiredScope = candidate.manifest.require.some((ref) =>
          registry.providers(ref).every((provider) => removing.has(provider)));
        if (losesRequiredScope) {
          removing.add(name);
          changed = true;
        }
      }
    }
    return [...removing];
  }

  async function takeDownStarted(
    plugin: StartedPlugin,
    reason: string,
    kind: "crash" | "unload",
    drainBefore = false,
  ): Promise<void> {
    const names = removalNames(plugin);
    try {
      if (drainBefore) await registry.drain(names, options.drainTimeoutMs);
      const { plugins, reports, payloads } = collectTakeDown(plugin, reason, kind);
      if (kind === "crash") crashed.push(...reports);
      const hooks = events.snapshotHooks(kind === "crash" ? "core:PluginKIA" : "core:PluginUnloaded");
      await unloadInOrder(plugins, kind === "crash" ? reports : []);
      for (const payload of payloads) {
        await events.emitCore(kind === "crash" ? "PluginKIA" : "PluginUnloaded", payload, {
          hooks,
          excludePrincipal: `plugin:${payload.plugin}`,
        });
      }
    } catch (error) {
      if (drainBefore) registry.resume(names);
      throw error;
    }
  }

  async function readInstalledCandidate(name: string): Promise<RegisteredPlugin> {
    if (!(await listPluginFolders(home)).includes(name)) {
      throw new NativeError(`No installed plugin named ${jsonStringify(name)}.`);
    }
    const checked = await readPluginManifest(home, name);
    const dataDir = await ensurePluginDataDir(home, checked.manifest.name);
    return { ...checked, dataDir };
  }

  function lifecycleFailure(name: string): Error {
    let recent: PluginReport | undefined;
    for (let i = rejected.length - 1; i >= 0; i--) {
      if (rejected[i].name === name) { recent = rejected[i]; break; }
    }
    return new NativeError(recent
      ? `Plugin ${jsonStringify(name)} did not start. ${recent.reason}`
      : `Plugin ${jsonStringify(name)} did not start because its required scopes are unavailable.`);
  }

  async function loadInstalled(name: string, target: RegisteredPlugin, replacing?: StartedPlugin): Promise<void> {
    const configSnapshot = await configRuntime.refresh();
    if (replacing) await takeDownStarted(replacing, "Plugin reloaded.", "unload", true);
    const { candidates, failed } = await registeredCandidates(target);
    await loadBatch(candidates, failed, configSnapshot, true);
    if (!started.has(name)) throw lifecycleFailure(name);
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
    async load(name: string): Promise<void> {
      checkAcceptingWork();
      return serializeMutation(async () => {
        checkRunning();
        if (started.has(name)) return;
        if (disabled.has(name)) throw new NativeError(`Plugin ${jsonStringify(name)} is disabled. Use enable() first.`);
        let target: RegisteredPlugin;
        try {
          target = await readInstalledCandidate(name);
        } catch (error) {
          await loadBatch([], [name]);
          throw new NativeError(`Cannot load plugin ${jsonStringify(name)}. ${errorMessage(error)}`);
        }
        await loadInstalled(name, target);
      });
    },
    async enable(name: string): Promise<void> {
      checkAcceptingWork();
      return serializeMutation(async () => {
        checkRunning();
        const target = await readInstalledCandidate(name);
        await setPluginDisabled(home, name, false);
        disabled.delete(name);
        if (started.has(name)) return;
        await loadInstalled(name, target);
      });
    },
    async disable(name: string): Promise<void> {
      checkAcceptingWork();
      return serializeMutation(async () => {
        checkRunning();
        await readPluginManifest(home, name);
        if (!started.has(name) && disabled.has(name)) return;
        const wasDisabled = disabled.has(name);
        await setPluginDisabled(home, name, true);
        disabled.add(name);
        retryNames.delete(name);
        const plugin = started.get(name);
        if (!plugin) return;
        try {
          await takeDownStarted(plugin, "Plugin disabled.", "unload", true);
        } catch (error) {
          if (!wasDisabled) {
            await setPluginDisabled(home, name, false).catch(() => {});
            disabled.delete(name);
          }
          throw error;
        }
      });
    },
    async reload(name: string): Promise<void> {
      checkAcceptingWork();
      return serializeMutation(async () => {
        checkRunning();
        if (disabled.has(name)) throw new NativeError(`Plugin ${jsonStringify(name)} is disabled. Use enable() first.`);
        const target = await readInstalledCandidate(name);
        const active = started.get(name);
        if (active) await validateCandidate(target);
        await loadInstalled(name, target, active);
      });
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
      let running = true;
      const invocation: PluginRunInvocation = objectFreeze({
        __proto__: null,
        args: objectFreeze([...args]),
        userId: ROOT_USER_ID,
        token,
        context: plugin.context,
        cli: hostCli,
        ...(cliInvocation ? { setupConfig: configRuntime.setupConfig(name, token, () => running) } : {}),
      }) as PluginRunInvocation;
      try {
        const result = plugin.run(invocation);
        const exitCode = result === undefined || typeof result === "number" ? result : await result;
        return typeof exitCode === "number" ? exitCode : 0;
      } finally {
        running = false;
      }
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopPromise = serializeMutation(async () => {
        stopped = true;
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
      });
      return stopPromise;
    },
    async unload(name: string, reason: unknown = "Plugin unloaded.") {
      const message = errorMessage(reason);
      checkAcceptingWork();
      if (!started.has(name) || takingDown.has(name)) throw new NativeError(`No started plugin named ${jsonStringify(name)}.`);
      takingDown.add(name);
      return serializeMutation(async () => {
        try {
          checkRunning();
          const plugin = started.get(name);
          if (!plugin) throw new NativeError(`No started plugin named ${jsonStringify(name)}.`);
          await takeDownStarted(plugin, message, "unload");
        } finally {
          takingDown.delete(name);
        }
      });
    },
    async mia(name: string, reason: unknown) {
      const message = errorMessage(reason);
      checkAcceptingWork();
      checkRunning();
      const plugin = started.get(name);
      if (!plugin) throw new NativeError(`No started plugin named ${jsonStringify(name)}.`);
      await emitMia(name, message);
    },
    async crash(name: string, reason: unknown) {
      const message = errorMessage(reason);
      checkAcceptingWork();
      if (!started.has(name) || takingDown.has(name)) throw new NativeError(`No started plugin named ${jsonStringify(name)}.`);
      takingDown.add(name);
      return serializeMutation(async () => {
        try {
          checkRunning();
          const plugin = started.get(name);
          if (!plugin) throw new NativeError(`No started plugin named ${jsonStringify(name)}.`);
          await takeDownStarted(plugin, message, "crash");
        } finally {
          takingDown.delete(name);
        }
      });
    },
  };
}
