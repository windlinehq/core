import { AsyncLocalStorage } from "node:async_hooks";
import { watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as isEqual } from "node:util";
import { ConfigValidationError, REASONING_EFFORTS, configPermissions } from "@windline/sdk";
import type {
  ConfigAction,
  ConfigDescription,
  ConfigDetails,
  ConfigExtension,
  ConfigHandle,
  ConfigPatch,
  ConfigPath,
  ConfigRecord,
  ConfigValue,
  JsonSchema,
} from "@windline/sdk";
import { configSlice, copyConfigRecord, readConfig } from "./config";
import { createConfigContexts } from "./config-contexts";
import { editConfigPath, readConfigPath, snapshotPath } from "./config-path";
import { patchConfig, type NestedEdit } from "./config-edit";
import { errorMessage } from "./errors";
import { configKeyAllowsSetup, configKeyIsLive, editableConfigKeys, editableConfigPatch, editableConfigValues, publicEditableConfigSchema } from "./config-view";
import { ROOT_USER_ID, type PermissionsStore } from "./permissions-store";
import type { TokenManager } from "./tokens";
import { validateJsonSchema } from "./schema";

interface ConfigPlugin {
  readonly name: string;
  readonly principal: string;
  readonly schema?: JsonSchema;
  readonly extension?: ConfigExtension;
  readonly checkActive: () => void;
  active: ConfigRecord;
  stored: ConfigRecord;
  revision: number;
  started: boolean;
  readonly changes: Set<(values: ConfigRecord, previous: ConfigRecord) => void | Promise<void>>;
  readonly invalidations: Set<(plugin: string) => void | Promise<void>>;
}

interface ConfigRuntimeOptions {
  readonly home: string;
  readonly initial: object;
  readonly store: PermissionsStore;
  readonly tokens: TokenManager;
  readonly checkRunning: () => void;
  readonly log: (message: string) => void;
}

const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectPrototype = Object.prototype;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectKeys = Object.keys;
const objectHasOwn = Object.hasOwn;
const arrayIsArray = Array.isArray;
const arrayMap = Array.prototype.map;
const reflectApply = Reflect.apply;
const jsonStringify = JSON.stringify;
const NativeBuffer = Buffer;
const bufferByteLength = NativeBuffer.byteLength;
const NativeNumber = Number;
const numberIsFinite = NativeNumber.isFinite;
const numberIsSafeInteger = NativeNumber.isSafeInteger;
const NativeURL = URL;
const NativeError = Error;
const actionInputSchemas = new WeakMap<object, ReadonlyMap<string, JsonSchema>>();

function record(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || arrayIsArray(value)) return false;
  const prototype = objectGetPrototypeOf(value);
  return prototype === objectPrototype || prototype === null;
}

function addBytes(bytes: { value: number }, amount: number): void {
  bytes.value += amount;
  if (bytes.value > 1024 * 1024) throw new NativeError("Config value exceeds the 1 MiB limit.");
}

function copyJsonValue(value: unknown, seen: Set<object>, depth: number, bytes: { value: number }): ConfigValue {
  if (depth > 128) throw new NativeError("Config value exceeds the 128-level nesting limit.");
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    addBytes(bytes, typeof value === "string" ? reflectApply(bufferByteLength, NativeBuffer, [value]) : 8);
    return value;
  }
  if (typeof value === "number" && reflectApply(numberIsFinite, NativeNumber, [value])) {
    addBytes(bytes, 8);
    return value;
  }
  if (typeof value !== "object") throw new NativeError("Config values must be JSON values.");
  if (seen.has(value)) throw new NativeError("Config values cannot contain cycles.");
  seen.add(value);
  if (arrayIsArray(value)) {
    const result: ConfigValue[] = [];
    for (let i = 0; i < value.length; i++) {
      const descriptor = objectGetOwnPropertyDescriptor(value, String(i));
      if (!descriptor || !objectHasOwn(descriptor, "value")) throw new NativeError("Config arrays must contain JSON values.");
      result.push(copyJsonValue(descriptor.value, seen, depth + 1, bytes));
    }
    seen.delete(value);
    return objectFreeze(result);
  }
  if (!record(value)) throw new NativeError("Config values must be plain JSON objects.");
  const result = objectCreate(null) as Record<string, ConfigValue>;
  for (const key of objectKeys(value)) {
    const descriptor = objectGetOwnPropertyDescriptor(value, key);
    if (!descriptor || !objectHasOwn(descriptor, "value")) throw new NativeError("Config values cannot contain getters.");
    addBytes(bytes, reflectApply(bufferByteLength, NativeBuffer, [key]));
    result[key] = copyJsonValue(descriptor.value, seen, depth + 1, bytes);
  }
  seen.delete(value);
  return objectFreeze(result);
}

function publicActionInputSchema(value: ConfigRecord): JsonSchema {
  function sanitize(input: unknown): unknown {
    if (input === null || typeof input !== "object") return input;
    if (arrayIsArray(input)) return reflectApply(arrayMap, input, [sanitize]);
    if (!record(input)) throw new NativeError("Config action input schema must be a JSON object.");
    const result = objectCreate(null) as Record<string, unknown>;
    const writeOnly = input.writeOnly === true;
    for (const key of objectKeys(input)) {
      if (writeOnly && (key === "default" || key === "examples" || key === "const" || key === "enum")) continue;
      const descriptor = objectGetOwnPropertyDescriptor(input, key);
      if (!descriptor || !objectHasOwn(descriptor, "value")) throw new NativeError("Config action input schema cannot contain getters.");
      result[key] = sanitize(descriptor.value);
    }
    return objectFreeze(result);
  }
  return sanitize(value) as JsonSchema;
}

function copyJsonRecord(value: unknown, label: string): ConfigRecord {
  if (!record(value)) throw new NativeError(`${label} must be a JSON object.`);
  const copied = copyJsonValue(value, new Set(), 0, { value: 0 });
  return copied as ConfigRecord;
}

function applyPatch(values: ConfigRecord, patch: ConfigRecord): ConfigRecord {
  const result = objectCreate(null) as Record<string, ConfigValue>;
  for (const key of objectKeys(values)) {
    const value = objectGetOwnPropertyDescriptor(values, key)?.value;
    if (value !== undefined) result[key] = value;
  }
  for (const key of objectKeys(patch)) {
    const value = objectGetOwnPropertyDescriptor(patch, key)?.value;
    if (value === null) delete result[key];
    else result[key] = value as ConfigValue;
  }
  return copyConfigRecord(result);
}

function validateSchema(schema: JsonSchema | undefined, values: ConfigRecord, name: string): void {
  if (schema === undefined) return;
  const result = validateJsonSchema(schema, values);
  if (!result.valid) {
    throw new ConfigValidationError(`Invalid config for plugin ${jsonStringify(name)}. ${result.message ?? "Validation failed."}`);
  }
}

function safeFailure(error: unknown, fallback: string): string {
  const message = errorMessage(error);
  const clean = message.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim();
  return clean && clean.length <= 500 ? clean : fallback;
}

function isSafeHref(href: string): boolean {
  if (href.startsWith("/") && !href.startsWith("//")) return true;
  try {
    const parsed = new NativeURL(href);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function normalizeDetails(value: unknown): ConfigDetails {
  if (value === undefined) return objectFreeze({});
  if (!record(value)) throw new NativeError("Config description must be an object.");
  const result = objectCreate(null) as {
    options?: Record<string, readonly unknown[]>;
    actions?: ConfigAction[];
    displays?: ConfigDetails["displays"];
  };
  const privateInputs = new Map<string, JsonSchema>();

  if (value.options !== undefined) {
    if (!record(value.options)) throw new NativeError("Config options must be an object.");
    const options = objectCreate(null) as Record<string, readonly unknown[]>;
    for (const key of objectKeys(value.options)) {
      const list = objectGetOwnPropertyDescriptor(value.options, key)?.value;
      if (!arrayIsArray(list)) throw new NativeError("Config option lists must be arrays.");
      const copied = [];
      for (const item of list) {
        if (!record(item) || typeof item.label !== "string" || item.label.length > 500) {
          throw new NativeError("Config options must include a short label.");
        }
        const option = objectCreate(null) as Record<string, unknown>;
        option.value = copyJsonValue(item.value, new Set(), 0, { value: 0 });
        option.label = item.label;
        if (item.description !== undefined) {
          if (typeof item.description !== "string" || item.description.length > 2000) throw new NativeError("Invalid config option description.");
          option.description = item.description;
        }
        for (const flag of ["disabled", "supportsFast"]) {
          const enabled = item[flag];
          if (enabled === undefined) continue;
          if (typeof enabled !== "boolean") throw new NativeError("Invalid config option flag.");
          option[flag] = enabled;
        }
        const { provider, efforts } = item;
        if (provider !== undefined) {
          if (typeof provider !== "string" || !provider.trim() || provider.length > 500) {
            throw new NativeError("Invalid config option provider.");
          }
          option.provider = provider;
        }
        if (efforts !== undefined) {
          if (!arrayIsArray(efforts) || efforts.length > REASONING_EFFORTS.length) {
            throw new NativeError("Invalid model efforts.");
          }
          const levels = copyJsonValue(efforts, new Set(), 0, { value: 0 });
          if (!arrayIsArray(levels) || levels.some(level => !REASONING_EFFORTS.includes(level)) ||
              new Set(levels).size !== levels.length) throw new NativeError("Invalid model efforts.");
          option.efforts = levels;
        }
        copied.push(objectFreeze(option));
      }
      options[key] = objectFreeze(copied);
    }
    result.options = objectFreeze(options);
  }

  if (value.actions !== undefined) {
    if (!arrayIsArray(value.actions)) throw new NativeError("Config actions must be an array.");
    const actions: ConfigAction[] = [];
    const ids = new Set<string>();
    for (const action of value.actions) {
      if (!record(action) || typeof action.id !== "string" || !action.id || action.id.length > 128 ||
          typeof action.title !== "string" || !action.title || action.title.length > 500 || ids.has(action.id)) {
        throw new NativeError("Config actions require unique IDs and titles.");
      }
      ids.add(action.id);
      const copy: Record<string, unknown> = objectCreate(null);
      copy.id = action.id;
      copy.title = action.title;
      for (const field of ["description", "group", "confirmation"] as const) {
        const fieldValue = action[field];
        if (fieldValue !== undefined) {
          if (typeof fieldValue !== "string" || fieldValue.length > 2000) throw new NativeError("Invalid config action text.");
          copy[field] = fieldValue;
        }
      }
      if (action.disabled !== undefined) {
        if (typeof action.disabled !== "boolean") throw new NativeError("Invalid config action disabled flag.");
        copy.disabled = action.disabled;
      }
      if (action.input !== undefined) {
        if (!record(action.input)) throw new NativeError("Config action input schema must be an object.");
        const inputSchema = copyJsonRecord(action.input, "Config action input schema");
        privateInputs.set(action.id, inputSchema);
        copy.input = publicActionInputSchema(inputSchema);
      }
      actions.push(objectFreeze(copy) as unknown as ConfigAction);
    }
    result.actions = objectFreeze(actions) as unknown as ConfigAction[];
  }

  if (value.displays !== undefined) {
    if (!arrayIsArray(value.displays)) throw new NativeError("Config displays must be an array.");
    const displays: NonNullable<ConfigDetails["displays"]>[number][] = [];
    for (const display of value.displays) {
      if (!record(display) || typeof display.title !== "string" || !display.title || display.title.length > 500 ||
          typeof display.text !== "string" || display.text.length > 4000) {
        throw new NativeError("Config displays require a title and text.");
      }
      const copy: Record<string, unknown> = objectCreate(null);
      copy.title = display.title;
      copy.text = display.text;
      for (const field of ["group", "href"] as const) {
        const fieldValue = display[field];
        if (fieldValue !== undefined) {
          if (typeof fieldValue !== "string" || fieldValue.length > 2000 ||
              (field === "href" && !isSafeHref(fieldValue))) throw new NativeError("Invalid config display link or group.");
          copy[field] = fieldValue;
        }
      }
      if (display.tone !== undefined) {
        if (!["neutral", "success", "warning", "danger"].includes(display.tone as string)) throw new NativeError("Invalid config display tone.");
        copy.tone = display.tone;
      }
      displays.push(objectFreeze(copy) as unknown as NonNullable<ConfigDetails["displays"]>[number]);
    }
    result.displays = objectFreeze(displays);
  }

  const details = objectFreeze(result) as ConfigDetails;
  actionInputSchemas.set(details, privateInputs);
  return details;
}

export function createConfigRuntime(options: ConfigRuntimeOptions) {
  const path = join(options.home, "config.toml");
  const plugins = new Map<string, ConfigPlugin>();
  const contexts = createConfigContexts({
    home: options.home,
    store: options.store,
    plugins,
    check: plugin => ensureRunning(plugin, false),
    copy: copyJsonRecord,
    patch: applyPatch,
    validate: (plugin, values): Promise<void> => contexts.global(() => validateSlice(plugin, values)),
  });
  let storedConfig = options.initial;
  let watcher: FSWatcher | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const pendingHints = new Set<string>();
  let invalidationDepth = 0;
  let queue = Promise.resolve();
  const transaction = new AsyncLocalStorage<{ active: boolean }>();

  function enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    // Installation edits and their listeners must never inherit a caller's overrides.
    const current = { active: true };
    const isolated = () => transaction.run(current, async () => {
      try { return await contexts.global(operation); }
      finally { current.active = false; }
    });
    const result = queue.then(isolated, isolated);
    queue = result.then(() => undefined, () => undefined);
    return result;
  }

  function ensureRunning(plugin?: ConfigPlugin, requireStarted = true): void {
    options.checkRunning();
    if (!plugin) return;
    plugin.checkActive();
    if (plugins.get(plugin.name) !== plugin || (requireStarted && !plugin.started)) throw new NativeError("Plugin configuration is unavailable.");
  }

  function verifyPermission(caller: ConfigPlugin, token: string, target: string, scope: "read" | "write" | "action", action?: string): string {
    ensureRunning(caller);
    if (typeof token !== "string" || token.length === 0) throw new NativeError("Permission denied.");
    let userId: string;
    try {
      userId = options.tokens.verify(token).userId;
    } catch {
      throw new NativeError("Permission denied.");
    }
    const node = scope === "action" ? configPermissions.action(target, action!) : configPermissions[scope](target);
    if (!options.store.hasPermission(userId, node)) throw new NativeError("Permission denied.");
    const callerUserId = options.store.resolvePrincipal(caller.principal);
    if (callerUserId !== null && !options.store.hasPermission(callerUserId, node)) throw new NativeError("Permission denied.");
    return userId;
  }

  function incrementRevision(plugin: ConfigPlugin): void {
    if (!reflectApply(numberIsSafeInteger, NativeNumber, [plugin.revision + 1])) throw new NativeError("Config revision limit reached.");
    plugin.revision++;
  }

  async function notifyChanges(changes: readonly { plugin: ConfigPlugin; next: ConfigRecord; previous: ConfigRecord }[]): Promise<void> {
    for (const change of changes) {
      for (const listener of [...change.plugin.changes]) {
        try {
          await listener(change.next, change.previous);
        } catch {
          options.log(`Plugin ${jsonStringify(change.plugin.name)} config change listener failed.`);
        }
      }
    }
  }

  async function notifyInvalidations(pluginName: string): Promise<void> {
    pendingHints.delete(pluginName);
    if (invalidationDepth > 0) return;
    invalidationDepth++;
    try {
      for (const listenerPlugin of plugins.values()) {
        for (const listener of [...listenerPlugin.invalidations]) {
          try {
            await listener(pluginName);
          } catch {
            options.log(`Plugin ${jsonStringify(listenerPlugin.name)} config invalidation listener failed.`);
          }
        }
      }
    } finally {
      invalidationDepth--;
    }
  }

  function activeWithLiveValues(plugin: ConfigPlugin, nextStored: ConfigRecord): ConfigRecord {
    const result = objectCreate(null) as Record<string, ConfigValue>;
    for (const key of objectKeys(plugin.active)) {
      const value = objectGetOwnPropertyDescriptor(plugin.active, key)?.value;
      if (value !== undefined) result[key] = value;
    }
    const keys = new Set([...objectKeys(plugin.active), ...objectKeys(nextStored)]);
    for (const key of keys) {
      if (!configKeyIsLive(plugin.schema, key)) continue;
      if (objectHasOwn(nextStored, key)) result[key] = objectGetOwnPropertyDescriptor(nextStored, key)?.value as ConfigValue;
      else delete result[key];
    }
    return copyConfigRecord(result);
  }

  function pendingRestart(plugin: ConfigPlugin): string[] {
    const keys = new Set([...objectKeys(plugin.active), ...objectKeys(plugin.stored)]);
    const editable = new Set(editableConfigKeys(plugin.schema));
    return [...keys].filter((key) => editable.has(key) && !isEqual(plugin.active[key], plugin.stored[key])).sort();
  }

  async function validateAll(config: object): Promise<void> {
    for (const plugin of plugins.values()) {
      const values = configSlice(config, plugin.name);
      if (!isEqual(plugin.stored, values)) await validateCandidate(plugin, values);
    }
  }

  async function acceptConfig(config: object): Promise<void> {
    const invalidated: string[] = [];
    const changes: { plugin: ConfigPlugin; next: ConfigRecord; previous: ConfigRecord }[] = [];
    for (const plugin of plugins.values()) {
      const nextStored = configSlice(config, plugin.name);
      const nextActive = activeWithLiveValues(plugin, nextStored);
      const storedChanged = !isEqual(plugin.stored, nextStored);
      const activeChanged = !isEqual(plugin.active, nextActive);
      if (!storedChanged && !activeChanged) continue;
      const previous = plugin.active;
      plugin.stored = nextStored;
      plugin.active = nextActive;
      incrementRevision(plugin);
      invalidated.push(plugin.name);
      if (activeChanged) changes.push({ plugin, next: nextActive, previous });
    }
    storedConfig = config;
    await notifyChanges(changes);
    for (const name of invalidated) await notifyInvalidations(name);
  }

  async function reloadFromDisk(): Promise<void> {
    if (closed) return;
    let candidate: object;
    try {
      candidate = await readConfig(options.home);
      await validateAll(candidate);
    } catch {
      options.log("Ignoring invalid config.toml update; keeping the last good configuration.");
      return;
    }
    if (isEqual(storedConfig, candidate)) return;
    await acceptConfig(candidate);
  }

  function scheduleReload(): void {
    if (closed) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = undefined;
      void enqueue(reloadFromDisk).catch(() => {
        if (!closed) options.log("Cannot reload config.toml; keeping the last good configuration.");
      });
    }, 40);
  }

  async function reconcileDisk(): Promise<void> {
    let candidate: object;
    try {
      candidate = await readConfig(options.home);
    } catch {
      throw new NativeError("Cannot read config.toml; keeping the last good configuration.");
    }
    if (isEqual(storedConfig, candidate)) return;
    try {
      await validateAll(candidate);
    } catch {
      options.log("Ignoring invalid config.toml update; keeping the last good configuration.");
      throw new NativeError("config.toml has an invalid update. Fix the file and retry.");
    }
    await acceptConfig(candidate);
  }

  function refresh(): Promise<object> {
    return enqueue(async () => {
      await reconcileDisk();
      return storedConfig;
    });
  }

  async function detailsFor(plugin: ConfigPlugin, values: ConfigRecord, userId: string): Promise<ConfigDetails> {
    try {
      return normalizeDetails(await plugin.extension?.describe?.({ values, userId }));
    } catch {
      throw new NativeError("Cannot describe plugin configuration.");
    }
  }

  async function makeDescription(caller: ConfigPlugin, token: string, name: string, draft?: ConfigPatch): Promise<ConfigDescription> {
    const userId = verifyPermission(caller, token, name, "read");
    const plugin = plugins.get(name);
    if (!plugin || (plugin.schema === undefined && plugin.extension === undefined)) {
      throw new NativeError("Plugin configuration is unavailable.");
    }
    ensureRunning(plugin);
    const cleanDraft = draft === undefined ? undefined : editableConfigPatch(plugin.schema, copyJsonRecord(draft, "Config draft"));
    for (let attempt = 0; attempt < 2; attempt++) {
      const revision = plugin.revision;
      const proposed = cleanDraft === undefined ? plugin.stored : applyPatch(plugin.stored, cleanDraft);
      const details = await detailsFor(plugin, proposed, userId);
      ensureRunning(plugin);
      verifyPermission(caller, token, name, "read");
      if (plugin.revision !== revision) continue;

      // A user may be allowed to run an action without editing the file.
      const can = (scope: "write" | "action", id?: string) => {
        try {
          verifyPermission(caller, token, name, scope, id);
          return true;
        } catch {
          return false;
        }
      };
      const actions = details.actions?.filter(action => can("action", action.id));
      return description(plugin, actions ? { ...details, actions: objectFreeze(actions) } : details, can("write"));
    }
    throw new NativeError("Config changed while describing it. Reload and retry.");
  }

  function configHeading(plugin: ConfigPlugin) {
    return {
      plugin: plugin.name,
      title: typeof plugin.schema?.title === "string" ? plugin.schema.title : plugin.name,
    };
  }

  function description(plugin: ConfigPlugin, details: ConfigDetails, writable: boolean): ConfigDescription {
    const schema = publicEditableConfigSchema(plugin.schema);
    return objectFreeze({
      ...configHeading(plugin),
      revision: plugin.revision,
      schema,
      values: editableConfigValues(plugin.schema, plugin.stored),
      writable,
      restartPending: objectFreeze(pendingRestart(plugin)),
      ...details,
    }) as ConfigDescription;
  }

  async function validateSlice(plugin: ConfigPlugin, values: ConfigRecord): Promise<void> {
    validateSchema(plugin.schema, values, plugin.name);
    try {
      await plugin.extension?.validate?.(values);
    } catch (error) {
      throw new ConfigValidationError(safeFailure(error, "Config validation failed."));
    }
  }

  async function validateCandidate(plugin: ConfigPlugin, values: ConfigRecord): Promise<void> {
    await validateSlice(plugin, values);
    // A live edit must also work against the running restart-only fields.
    const active = activeWithLiveValues(plugin, values);
    if (!isEqual(active, values) && !isEqual(active, plugin.active)) await validateSlice(plugin, active);
  }

  async function patch(caller: ConfigPlugin, token: string, name: string, revision: number, input: ConfigPatch): Promise<ConfigDescription> {
    verifyPermission(caller, token, name, "read");
    verifyPermission(caller, token, name, "write");
    return enqueue(async () => {
      ensureRunning(caller);
      await reconcileDisk();
      verifyPermission(caller, token, name, "read");
      verifyPermission(caller, token, name, "write");
      const plugin = plugins.get(name);
      if (!plugin) throw new NativeError("Plugin configuration is unavailable.");
      ensureRunning(plugin);
      if (!reflectApply(numberIsSafeInteger, NativeNumber, [revision]) || revision !== plugin.revision) throw new NativeError("Config revision is stale. Reload and retry.");
      const clean = editableConfigPatch(plugin.schema, copyJsonRecord(input, "Config patch"));
      await savePatch(plugin, clean, () => {
        verifyPermission(caller, token, name, "read");
        verifyPermission(caller, token, name, "write");
      });
      return makeDescription(caller, token, name);
    });
  }

  function setupConfig(name: string, token: string, isInvocationActive: () => boolean): { patch(input: ConfigPatch): Promise<void> } {
    const plugin = plugins.get(name);
    if (!plugin) throw new NativeError("Plugin configuration is unavailable.");
    const revision = plugin.revision;
    const user = options.store.resolvePrincipal(plugin.principal);
    return objectFreeze({
      __proto__: null,
      async patch(input: ConfigPatch): Promise<void> {
        if (transaction.getStore()?.active) throw new NativeError("Cannot edit config from a config transaction.");
        const authorize = () => {
          if (!isInvocationActive()) throw new NativeError("Plugin setup invocation has ended.");
          if (verifyPermission(plugin, token, name, "read") !== ROOT_USER_ID ||
              verifyPermission(plugin, token, name, "write") !== ROOT_USER_ID ||
              options.store.resolvePrincipal(plugin.principal) !== user) {
            throw new NativeError("Permission denied.");
          }
        };
        authorize();
        let clean: ConfigRecord;
        try {
          clean = copyJsonRecord(input, "Config patch");
        } catch {
          throw new NativeError("Invalid setup config patch.");
        }
        const editable = new Set(editableConfigKeys(plugin.schema));
        const keys = objectKeys(clean);
        if (keys.some(key => !editable.has(key) && !configKeyAllowsSetup(plugin.schema, key))) {
          throw new NativeError("Config field is not editable through CLI setup.");
        }
        await enqueue(async () => {
          authorize();
          await reconcileDisk();
          authorize();
          if (revision !== plugin.revision || keys.some(key => !isEqual(plugin.active[key], plugin.stored[key]))) {
            throw new NativeError("Config revision is stale. Reload and retry setup.");
          }
          await savePatch(plugin, clean, authorize, { redactErrors: true });
        });
      },
    });
  }

  // Writers run in the same queue. Recheck authority after async plugin
  // validation, immediately before the synchronous compare-and-replace.
  async function savePatch(
    plugin: ConfigPlugin, clean: ConfigRecord, authorize: () => void,
    { edit, redactErrors = false }: { edit?: NestedEdit; redactErrors?: boolean } = {},
  ): Promise<boolean> {
    const next = applyPatch(plugin.stored, clean);
    try {
      await validateCandidate(plugin, next);
    } catch (error) {
      if (redactErrors) throw new ConfigValidationError("Setup config validation failed.");
      throw error;
    }
    ensureRunning(plugin);
    authorize();
    if (isEqual(next, plugin.stored)) return false;
    try {
      patchConfig(path, plugin.name, plugin.stored, clean as ConfigPatch, edit);
    } catch (error) {
      try { await reconcileDisk(); } catch {}
      const fallback = "Cannot save config.toml.";
      throw new NativeError(redactErrors ? fallback : safeFailure(error, fallback));
    }
    let candidate: object;
    try {
      candidate = await readConfig(options.home);
      await validateAll(candidate);
    } catch {
      throw new NativeError("Config was written but the resulting file could not be accepted. Reload Core after fixing config.toml.");
    }
    await acceptConfig(candidate);
    return true;
  }

  async function editOwn(
    plugin: ConfigPlugin, input: ConfigPath, change: { value: ConfigValue; ifAbsent?: boolean } | undefined,
  ): Promise<boolean> {
    // A validator or change listener is awaited by the current transaction.
    if (transaction.getStore()?.active) throw new NativeError("Cannot edit config from a config transaction.");
    ensureRunning(plugin);
    const user = options.store.resolvePrincipal(plugin.principal);
    const permission = configPermissions.write(plugin.name);
    function authorize() {
      ensureRunning(plugin);
      if (user === null || options.store.resolvePrincipal(plugin.principal) !== user ||
          !options.store.hasPermission(user, permission)) throw new NativeError("Permission denied.");
    }
    authorize();
    const parts = snapshotPath(input);
    const root = parts[0];
    if (typeof root !== "string" || !editableConfigKeys(plugin.schema).includes(root)) throw new NativeError("Config field is not editable.");
    const value = change && copyJsonValue(change.value, new Set(), parts.length, { value: 0 });
    return enqueue(async () => {
      await reconcileDisk();
      authorize();
      const patch = editConfigPath(plugin.stored, parts, value, change?.ifAbsent);
      if (!objectKeys(patch).length) return false;
      return savePatch(plugin, patch, authorize, parts.length > 1 ? { edit: { parts, value } } : undefined);
    });
  }

  async function action(
    caller: ConfigPlugin,
    token: string,
    name: string,
    revision: number,
    id: string,
    rawInput?: ConfigRecord,
    confirmed?: boolean,
  ): Promise<ConfigDescription> {
    verifyPermission(caller, token, name, "read");
    if (typeof id !== "string" || !id) throw new NativeError("Unknown config action.");
    verifyPermission(caller, token, name, "action", id);
    return enqueue(async () => {
      ensureRunning(caller);
      await reconcileDisk();
      const userId = verifyPermission(caller, token, name, "read");
      verifyPermission(caller, token, name, "action", id);
      const plugin = plugins.get(name);
      if (!plugin?.extension?.action) throw new NativeError("Unknown config action.");
      ensureRunning(plugin);
      if (!reflectApply(numberIsSafeInteger, NativeNumber, [revision]) || revision !== plugin.revision) throw new NativeError("Config revision is stale. Reload and retry.");
      const details = await detailsFor(plugin, plugin.stored, userId);
      const advertised = details.actions?.find((candidate) => candidate.id === id);
      if (!advertised || advertised.disabled) throw new NativeError("Unknown or unavailable config action.");
      if (advertised.confirmation && confirmed !== true) throw new NativeError("This config action requires confirmation.");
      const input = rawInput === undefined ? objectFreeze(objectCreate(null)) as ConfigRecord : copyJsonRecord(rawInput, "Config action input");
      if (advertised.input === undefined) {
        if (objectKeys(input).length > 0) throw new NativeError("This config action does not accept input.");
      } else {
        const validationSchema = actionInputSchemas.get(details)?.get(id) ?? advertised.input;
        const result = validateJsonSchema(validationSchema, input);
        if (!result.valid) throw new NativeError(result.message ?? "Invalid config action input.");
      }
      // The file watcher is queued behind this action. Check for a manual
      // edit made while an asynchronous description was being prepared.
      await reconcileDisk();
      ensureRunning(plugin);
      verifyPermission(caller, token, name, "read");
      verifyPermission(caller, token, name, "action", id);
      if (revision !== plugin.revision) throw new NativeError("Config revision is stale. Reload and retry.");
      try {
        await plugin.extension.action({ id, input, values: plugin.stored, userId });
      } catch {
        incrementRevision(plugin);
        await notifyInvalidations(plugin.name);
        throw new NativeError("Config action failed.");
      }
      incrementRevision(plugin);
      await notifyInvalidations(plugin.name);
      return makeDescription(caller, token, name);
    });
  }

  function registerPlugin(input: {
    name: string;
    principal: string;
    schema?: JsonSchema;
    extension?: ConfigExtension;
    checkActive: () => void;
  }): { handle: ConfigHandle; started(): void; unregister(): void } {
    const plugin: ConfigPlugin = {
      ...input,
      active: configSlice(storedConfig, input.name),
      stored: configSlice(storedConfig, input.name),
      revision: 0,
      started: false,
      changes: new Set(),
      invalidations: new Set(),
    };
    plugins.set(plugin.name, plugin);

    const local = contexts.forPlugin(plugin);
    const handle: ConfigHandle = objectFreeze({
      ...local,
      getPath: (parts: ConfigPath) => readConfigPath(local.get(), snapshotPath(parts)),
      set: (parts: ConfigPath, value: ConfigValue, options?: { ifAbsent?: boolean }) =>
        editOwn(plugin, parts, { value, ifAbsent: options?.ifAbsent }),
      unset: (parts: ConfigPath) => editOwn(plugin, parts, undefined),
      onChange(listener: (values: ConfigRecord, previous: ConfigRecord) => void | Promise<void>) {
        ensureRunning(plugin, false);
        if (typeof listener !== "function") throw new NativeError("Config change listener must be a function.");
        plugin.changes.add(listener);
        return () => plugin.changes.delete(listener);
      },
      onInvalidate(listener: (plugin: string) => void | Promise<void>) {
        ensureRunning(plugin, false);
        if (typeof listener !== "function") throw new NativeError("Config invalidation listener must be a function.");
        plugin.invalidations.add(listener);
        return () => plugin.invalidations.delete(listener);
      },
      invalidate() {
        // A final unload hook can still announce a catalog change during shutdown.
        if (closed) return;
        ensureRunning(plugin, false);
        if (invalidationDepth > 0 || pendingHints.has(plugin.name)) return;
        pendingHints.add(plugin.name);
        void enqueue(async () => {
          // An intervening commit or action has already sent the refresh.
          if (!pendingHints.delete(plugin.name)) return;
          ensureRunning(plugin);
          await notifyInvalidations(plugin.name);
        }).catch(() => {});
      },
      list: async (token: string, query?: { includeTitles: true; contextualOnly?: boolean }) => {
        const includeTitles = query?.includeTitles === true;
        const contextualOnly = query?.contextualOnly === true;
        ensureRunning(plugin);
        if (typeof token !== "string" || !token) throw new NativeError("Permission denied.");
        try { options.tokens.verify(token); } catch { throw new NativeError("Permission denied."); }
        const names: string[] = [];
        for (const target of plugins.values()) {
          if (!target.started) continue;
          if ((contextualOnly || !target.extension?.describe) && !editableConfigKeys(target.schema, contextualOnly).length) continue;
          try {
            verifyPermission(plugin, token, target.name, "read");
            names.push(target.name);
          } catch {}
        }
        names.sort();
        return includeTitles ? names.map(name => configHeading(plugins.get(name)!)) : names;
      },
      describe: (token: string, name: string, draft?: ConfigPatch) => contexts.global(() => makeDescription(plugin, token, name, draft)),
      patch: (token: string, name: string, revision: number, patchValue: ConfigPatch) => patch(plugin, token, name, revision, patchValue),
      action: (token: string, name: string, revision: number, id: string, input?: ConfigRecord, confirmed?: boolean) =>
        action(plugin, token, name, revision, id, input, confirmed),
    }) as ConfigHandle;

    return {
      handle,
      started() { plugin.started = true; },
      unregister() {
        plugin.started = false;
        plugin.changes.clear();
        plugin.invalidations.clear();
        plugins.delete(plugin.name);
      },
    };
  }

  function startWatching(): void {
    if (watcher || closed) return;
    try {
      watcher = watch(options.home, { persistent: false }, (_event, filename) => {
        if (filename === null || filename.toString() === "config.toml") scheduleReload();
      });
    } catch {
      options.log("Cannot watch config.toml for changes.");
      return;
    }
    // Catch an edit made while plugins were initializing.
    scheduleReload();
    watcher.on("error", () => {
      if (!closed) options.log("Cannot watch config.toml for changes.");
    });
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    watcher?.close();
    watcher = undefined;
    if (debounce) clearTimeout(debounce);
    debounce = undefined;
    await queue;
    contexts.close();
    for (const plugin of plugins.values()) {
      plugin.started = false;
      plugin.changes.clear();
      plugin.invalidations.clear();
    }
    plugins.clear();
  }

  return {
    registerPlugin,
    setupConfig,
    refresh,
    startWatching,
    close,
    async validateInitial(name: string, schema: JsonSchema | undefined, extension: ConfigExtension | undefined, values: ConfigRecord) {
      validateSchema(schema, values, name);
      if (extension?.validate) await extension.validate(values);
    },
  };
}
