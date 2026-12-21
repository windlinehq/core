import type {
  CoreEventName as SdkCoreEventName, CoreEventPayloadMap, EmitOptions, EmitResult, EventCancel, EventEnd,
  EventEnvelope, EventHookError, EventHooks, JsonSchema, PluginContext, ScopeRef,
} from "@windline/sdk";
import {
  cloneAndFreeze,
  compileEditableFields,
  deepFreeze,
  mergeDrafts,
  type CompiledEditableFields,
  type EditorDraft,
} from "./event-patch";
import { compileJsonSchema, type CompiledJsonSchema } from "./schema";

export const DEFAULT_CHECK_TIMEOUT_MS = 30_000;

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectIsFrozen = Object.isFrozen;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const arraySort = Array.prototype.sort;
const stringIndexOf = String.prototype.indexOf;
const stringSlice = String.prototype.slice;
const jsonStringify = JSON.stringify;
const NativeError = Error;
const NativeRangeError = RangeError;
const NativeTypeError = TypeError;
const NativePromise = Promise;
const NativeWeakMap = WeakMap;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const promiseResolve = Promise.resolve;
const promiseThen = Promise.prototype.then;
const clone = structuredClone;
const nativeSetTimeout = setTimeout;
const nativeClearTimeout = clearTimeout;
const numberIsFinite = Number.isFinite;

const EMPTY_FROZEN_LIST = objectFreeze([] as const);
const EMPTY_EMIT_RESULT = objectFreeze({
  __proto__: null,
  cancelled: false,
  cancels: EMPTY_FROZEN_LIST,
  result: undefined,
  errors: EMPTY_FROZEN_LIST,
});
const compiledSchemaCache = new NativeWeakMap<object, CompiledJsonSchema>();
const compiledEditableFieldsCache = new NativeWeakMap<object, CompiledEditableFields>();

function getCompiledSchema(raw: JsonSchema): CompiledJsonSchema {
  if (typeof raw === "object" && raw !== null && objectIsFrozen(raw)) {
    const cached = reflectApply(weakMapGet, compiledSchemaCache, [raw]) as CompiledJsonSchema | undefined;
    if (cached !== undefined) return cached;
    const compiled = compileJsonSchema(raw);
    reflectApply(weakMapSet, compiledSchemaCache, [raw, compiled]);
    return compiled;
  }
  return compileJsonSchema(raw);
}

function getCompiledEditableFields(raw: unknown): CompiledEditableFields {
  if (typeof raw === "object" && raw !== null && objectIsFrozen(raw)) {
    const cached = reflectApply(weakMapGet, compiledEditableFieldsCache, [raw]) as CompiledEditableFields | undefined;
    if (cached !== undefined) return cached;
    const compiled = compileEditableFields(raw);
    reflectApply(weakMapSet, compiledEditableFieldsCache, [raw, compiled]);
    return compiled;
  }
  return compileEditableFields(raw);
}

export type Hook = {
  key: string;
  edit?: EventHooks["edit"];
  check?: EventHooks["check"];
  pre?: EventHooks["pre"];
  end?: EventHooks["end"];
};

export type RegisteredHook = Hook & { by: string; onFailure?: EventBusOptions["onHookFailure"] };

export interface EventSchemaEntry {
  readonly key: string;
  readonly validate: CompiledJsonSchema;
}

export interface EditableFieldsEntry {
  readonly key: string;
  readonly allowed: CompiledEditableFields;
}

export interface EventBusOptions {
  readonly checkTimeoutMs?: number;
  readonly onHookFailure?: (principal: string, key: string, stage: string) => void;
}

export type CoreLifecycleEventName = "PluginKIA" | "PluginMIA" | "PluginUnloaded";
export type CoreEventName = SdkCoreEventName;

function ownValue(value: object, key: PropertyKey): unknown {
  const property = objectGetOwnPropertyDescriptor(value, key);
  return property && objectHasOwn(property, "value") ? property.value : undefined;
}

function append<T>(list: T[], value: T): void {
  const property = {
    __proto__: null, value, enumerable: true, configurable: true, writable: true,
  };
  objectDefineProperty(list, list.length, property);
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !arrayIsArray(value);
}

export function readEventHooks(keys: string[], definition: object): Hook[] {
  const hooks = ownValue(definition, "hooks");
  const declared = hooks === undefined ? {} : hooks;
  if (!isObject(declared)) throw new NativeError("The hooks field must be an object.");

  const missing = objectCreate(null) as Record<string, boolean | undefined>;
  for (let i = 0; i < keys.length; i++) missing[keys[i]] = true;
  const checked: Hook[] = [];
  const actual = reflectOwnKeys(declared);
  for (let i = 0; i < actual.length; i++) {
    const key = actual[i];
    if (typeof key !== "string" || !missing[key]) {
      throw new NativeError(`Unexpected implementation for hook ${typeof key === "string" ? jsonStringify(key) : "symbol"}.`);
    }
    missing[key] = false;
    const hook = ownValue(declared, key);
    if (!isObject(hook)) throw new NativeError(`Implementation for hook ${jsonStringify(key)} must be an object.`);

    const checkedHook: Hook = { key, edit: undefined, check: undefined, pre: undefined, end: undefined };
    const stages = reflectOwnKeys(hook);
    for (let j = 0; j < stages.length; j++) {
      const stage = stages[j];
      if (stage !== "edit" && stage !== "check" && stage !== "pre" && stage !== "end") {
        throw new NativeError(`Unexpected stage in hook ${jsonStringify(key)}. Expected edit, check, pre, or end.`);
      }
      const fn = ownValue(hook, stage);
      if (typeof fn !== "function") {
        throw new NativeError(`Stage "${stage}" of hook ${jsonStringify(key)} must be a function.`);
      }
      if (stage === "edit") checkedHook.edit = fn as Hook["edit"];
      else if (stage === "check") checkedHook.check = fn as Hook["check"];
      else if (stage === "pre") checkedHook.pre = fn as Hook["pre"];
      else checkedHook.end = fn as Hook["end"];
    }
    if (checkedHook.pre && checkedHook.check) {
      throw new NativeError(`Hook ${jsonStringify(key)} cannot declare both "pre" and "check".`);
    }
    append(checked, checkedHook);
  }
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (missing[key]) throw new NativeError(`Missing implementation for hook ${jsonStringify(key)}.`);
  }
  return checked;
}

export function readEventSchemas(provides: ScopeRef[], definition: object): EventSchemaEntry[] {
  const eventSchemas = ownValue(definition, "eventSchemas");
  if (eventSchemas === undefined) return [];
  if (!isObject(eventSchemas)) throw new NativeError("The eventSchemas field must be an object.");

  const allowedScopes = objectCreate(null) as Record<string, true | undefined>;
  for (let i = 0; i < provides.length; i++) allowedScopes[provides[i]] = true;

  const compiled: EventSchemaEntry[] = [];
  const actual = reflectOwnKeys(eventSchemas);
  for (let i = 0; i < actual.length; i++) {
    const key = actual[i];
    if (typeof key !== "string") {
      throw new NativeError("Unexpected event schema symbol.");
    }
    const separator = reflectApply(stringIndexOf, key, [":"]);
    const scopeRef = separator > 0 ? reflectApply(stringSlice, key, [0, separator]) : "";
    const eventName = separator > 0 ? reflectApply(stringSlice, key, [separator + 1]) : "";
    if (separator <= 0 || eventName.length === 0 || !allowedScopes[scopeRef]) {
      throw new NativeError(`Unexpected event schema ${jsonStringify(key)}. Expected "<scopeRef>:<eventName>" for a provided scope.`);
    }
    const schema = ownValue(eventSchemas, key);
    const validate = compileJsonSchema(schema as JsonSchema);
    append(compiled, objectFreeze({ __proto__: null, key, validate }));
  }
  return compiled;
}

export function readEditableFields(provides: ScopeRef[], definition: object): EditableFieldsEntry[] {
  const editableFields = ownValue(definition, "editableFields");
  if (editableFields === undefined) return [];
  if (!isObject(editableFields)) throw new NativeError("The editableFields field must be an object.");

  const allowedScopes = objectCreate(null) as Record<string, true | undefined>;
  for (let i = 0; i < provides.length; i++) allowedScopes[provides[i]] = true;

  const compiled: EditableFieldsEntry[] = [];
  const actual = reflectOwnKeys(editableFields);
  for (let i = 0; i < actual.length; i++) {
    const key = actual[i];
    if (typeof key !== "string") {
      throw new NativeError("Unexpected editableFields symbol.");
    }
    const separator = reflectApply(stringIndexOf, key, [":"]);
    const scopeRef = separator > 0 ? reflectApply(stringSlice, key, [0, separator]) : "";
    const eventName = separator > 0 ? reflectApply(stringSlice, key, [separator + 1]) : "";
    if (separator <= 0 || eventName.length === 0 || !allowedScopes[scopeRef]) {
      throw new NativeError(
        `Unexpected editableFields entry ${jsonStringify(key)}. Expected "<scopeRef>:<eventName>" for a provided scope.`,
      );
    }
    const rawList = ownValue(editableFields, key);
    const allowed = compileEditableFields(rawList);
    append(compiled, objectFreeze({ __proto__: null, key, allowed }));
  }
  return compiled;
}

function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  try {
    const message = (error as { message?: unknown } | null)?.message;
    if (typeof message === "string") return message;
  } catch {}
  return "Unknown error.";
}

function reportHookFailure(hook: RegisteredHook, stage: string) {
  try { hook.onFailure?.(hook.by, hook.key, stage); } catch { /* Preserve hook settlement. */ }
}

async function runEdit(
  hook: RegisteredHook,
  ref: ScopeRef,
  event: string,
  emitter: string,
  draft: unknown,
  drafts: EditorDraft[],
  cancels: EventCancel[],
): Promise<void> {
  const { by, edit } = hook;
  const envelope = objectFreeze({ __proto__: null, scope: ref, event, emitter, data: draft }) as EventEnvelope<unknown, ScopeRef>;
  try {
    await edit?.(envelope);
    append(drafts, { by, draft: cloneAndFreeze(draft) });
  } catch (error) {
    reportHookFailure(hook, "edit failed");
    append(cancels, objectFreeze({ __proto__: null, by, reason: errorMessage(error) }));
  }
}

async function runCheckWithTimeout(
  hook: RegisteredHook,
  fn: NonNullable<EventHooks["check"]>,
  envelope: EventEnvelope,
  cancels: EventCancel[],
  checkTimeoutMs: number,
): Promise<void> {
  const { by } = hook;
  function applyDecision(decision: unknown): void {
    if (decision && typeof decision === "object" && ownValue(decision, "cancel") === true) {
      const reason = ownValue(decision, "reason");
      append(cancels, objectFreeze({ __proto__: null, by, ...(typeof reason === "string" ? { reason } : {}) }));
    }
  }

  function fail(error: unknown, timedOut: boolean): void {
    reportHookFailure(hook, `${hook.check ? "check" : "pre"} ${timedOut ? `timed out after ${checkTimeoutMs}ms` : "failed"}`);
    const reason = timedOut ? `Check hook timed out after ${checkTimeoutMs}ms.` : errorMessage(error);
    append(cancels, objectFreeze({ __proto__: null, by, reason }));
  }

  let result: unknown;
  let then: unknown;
  let nativePromise = false;
  try {
    result = fn(envelope);
    if (result === null || (typeof result !== "object" && typeof result !== "function")) {
      applyDecision(result);
      return;
    }
    nativePromise = result instanceof NativePromise &&
      (result as { constructor?: unknown }).constructor === NativePromise;
    if (!nativePromise) {
      then = (result as { then?: unknown }).then;
      if (typeof then !== "function") {
        applyDecision(result);
        return;
      }
    }
  } catch (error) {
    fail(error, false);
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  try {
    const hookPromise = nativePromise
      ? result as Promise<unknown>
      : reflectApply(promiseResolve, NativePromise, [{
        then(resolve: (value: unknown) => void, reject: (reason: unknown) => void) {
          reflectApply(then as (...args: unknown[]) => unknown, result, [resolve, reject]);
        },
      }]) as Promise<unknown>;

    const timeoutPromise = new NativePromise<never>((_, reject) => {
      timer = nativeSetTimeout(() => {
        timedOut = true;
        reject(new NativeError(`Check hook timed out after ${checkTimeoutMs}ms.`));
      }, checkTimeoutMs);
    });

    const decision = await new NativePromise<unknown>((resolve, reject) => {
      reflectApply(promiseThen, hookPromise, [resolve, reject]);
      reflectApply(promiseThen, timeoutPromise, [resolve, reject]);
    });
    applyDecision(decision);
  } catch (error) {
    fail(error, timedOut);
  } finally {
    if (timer !== undefined) nativeClearTimeout(timer);
  }
}

async function runEnd(hook: RegisteredHook, endInfo: EventEnd, errors: EventHookError[]): Promise<void> {
  const { by, end } = hook;
  try {
    await end?.(endInfo);
  } catch (error) {
    reportHookFailure(hook, "end failed");
    append(errors, objectFreeze({ __proto__: null, by, message: errorMessage(error) }));
  }
}

async function finishStage<T extends { readonly by: string }>(jobs: Promise<void>[], results: T[]): Promise<void> {
  if (jobs.length > 0) {
    for (let i = 0; i < jobs.length; i++) await jobs[i];
  }
  if (results.length > 1) {
    reflectApply(arraySort, results, [(a: T, b: T) => a.by < b.by ? -1 : a.by > b.by ? 1 : 0]);
  }
  objectFreeze(results);
}

export function createEventBus(options?: EventBusOptions) {
  if (options !== undefined && !isObject(options)) {
    throw new NativeTypeError("Event bus options must be an object.");
  }
  const rawTimeout = options === undefined ? DEFAULT_CHECK_TIMEOUT_MS : ownValue(options, "checkTimeoutMs");
  const candidateTimeout = rawTimeout === undefined ? DEFAULT_CHECK_TIMEOUT_MS : rawTimeout;
  if (typeof candidateTimeout !== "number" || !numberIsFinite(candidateTimeout) || candidateTimeout <= 0) {
    throw new NativeRangeError("Event bus checkTimeoutMs must be a positive finite number.");
  }
  const checkTimeoutMs: number = candidateTimeout;
  const onFailure = options && ownValue(options, "onHookFailure") as EventBusOptions["onHookFailure"];

  const entries = objectCreate(null) as Record<string, RegisteredHook[] | undefined>;
  const schemas = objectCreate(null) as Record<string, CompiledJsonSchema | undefined>;
  const editableFieldsMap = objectCreate(null) as Record<string, CompiledEditableFields | undefined>;

  function bindEmitter(principal: string, provides: ScopeRef[], checkActive: () => void) {
    const refs = objectCreate(null) as Partial<Record<ScopeRef, true>>;
    for (let i = 0; i < provides.length; i++) refs[provides[i]] = true;
    let started = false;

    const emit: PluginContext["emit"] = async <Data, Result = undefined>(
      ref: ScopeRef,
      event: string,
      data: Data,
      run?: (envelope: EventEnvelope<Data, ScopeRef>) => Result | Promise<Result>,
      emitOptions?: EmitOptions,
    ): Promise<EmitResult<Result>> => {
      checkActive();
      if (typeof ref !== "string") throw new NativeTypeError("Event scope reference must be a string.");
      if (!refs[ref]) throw new NativeError(`${principal} cannot emit for scope ${jsonStringify(ref)}. It does not provide that scope.`);
      if (!started) throw new NativeError(`${principal} cannot emit for scope ${jsonStringify(ref)} before it starts.`);
      if (typeof event !== "string" || event.length === 0) throw new NativeTypeError("Event name must be a non-empty string.");
      if (run !== undefined && typeof run !== "function") throw new NativeTypeError("Event run must be a function.");

      let perEmitValidator: CompiledJsonSchema | undefined;
      let perEmitEditableFields: CompiledEditableFields | undefined;
      if (emitOptions !== undefined) {
        if (!isObject(emitOptions)) throw new NativeTypeError("Event emit options must be an object.");
        const rawSchema = ownValue(emitOptions, "schema");
        if (rawSchema !== undefined) {
          perEmitValidator = getCompiledSchema(rawSchema as JsonSchema);
        }
        const rawEditableFields = ownValue(emitOptions, "editableFields");
        if (rawEditableFields !== undefined) {
          perEmitEditableFields = getCompiledEditableFields(rawEditableFields);
        }
      }

      const key = `${ref}:${event}`;
      const hooks = entries[key] ?? [];
      const hookCount = hooks.length;
      const schemaValidator = perEmitValidator ?? schemas[`${principal}::${key}`];
      const allowedEditableFields = perEmitEditableFields ?? editableFieldsMap[`${principal}::${key}`];

      // Fast path: when no hooks are registered and there is no run callback,
      // nothing can observe or mutate the envelope. Still enforce schema validation.
      if (hookCount === 0 && run === undefined) {
        if (schemaValidator === undefined) {
          return EMPTY_EMIT_RESULT as unknown as EmitResult<Result>;
        }
        try {
          const validation = schemaValidator(data);
          if (validation.valid) {
            return EMPTY_EMIT_RESULT as unknown as EmitResult<Result>;
          }
          const cancel = objectFreeze({
            __proto__: null,
            by: "core",
            reason: `Event payload failed schema validation. ${validation.message ?? "Validation failed."}`,
          });
          return objectFreeze({
            __proto__: null,
            cancelled: true,
            cancels: objectFreeze([cancel]),
            result: undefined,
            errors: EMPTY_FROZEN_LIST,
          }) as unknown as EmitResult<Result>;
        } catch (error) {
          const cancel = objectFreeze({ __proto__: null, by: "core", reason: errorMessage(error) });
          return objectFreeze({
            __proto__: null,
            cancelled: true,
            cancels: objectFreeze([cancel]),
            result: undefined,
            errors: EMPTY_FROZEN_LIST,
          }) as unknown as EmitResult<Result>;
        }
      }

      let hasEdit = false;
      let hasCheck = false;
      let hasPre = false;
      let hasEnd = false;
      for (let i = 0; i < hookCount; i++) {
        const h = hooks[i];
        if (h.edit) hasEdit = true;
        if (h.check) hasCheck = true;
        if (h.pre) hasPre = true;
        if (h.end) hasEnd = true;
      }
      const hasSchema = schemaValidator !== undefined;
      const useQ15 = hasEdit || hasCheck || hasSchema;

      const cancels: EventCancel[] = [];
      let envelope: EventEnvelope<Data, ScopeRef>;

      if (useQ15) {
        let originalSnapshot: unknown;
        try {
          originalSnapshot = cloneAndFreeze(data);
        } catch (error) {
          throw new NativeError(`Cannot snapshot event payload for the pre-hook pipeline. ${errorMessage(error)}`);
        }

        let candidateData: unknown = originalSnapshot;

        if (hasEdit) {
          const drafts: EditorDraft[] = [];
          const editJobs: Promise<void>[] = [];
          for (let i = 0; i < hookCount; i++) {
            const hook = hooks[i];
            if (!hook.edit) continue;
            const draft = clone(originalSnapshot);
            append(editJobs, runEdit(hook, ref, event, principal, draft, drafts, cancels));
          }
          for (let i = 0; i < editJobs.length; i++) await editJobs[i];

          if (cancels.length === 0) {
            try {
              const mergeOptions = allowedEditableFields !== undefined
                ? { compiledEditableFields: allowedEditableFields }
                : undefined;
              const merged = mergeDrafts(originalSnapshot, drafts, mergeOptions);
              if (!merged.ok) {
                append(cancels, objectFreeze({ __proto__: null, by: merged.by, reason: merged.reason }));
              } else {
                candidateData = deepFreeze(merged.value);
              }
            } catch (error) {
              append(cancels, objectFreeze({ __proto__: null, by: "core", reason: errorMessage(error) }));
            }
          }
        }

        if (cancels.length === 0 && schemaValidator) {
          try {
            const validation = schemaValidator(candidateData);
            if (!validation.valid) {
              append(cancels, objectFreeze({
                __proto__: null,
                by: "core",
                reason: `Event payload failed schema validation. ${validation.message ?? "Validation failed."}`,
              }));
            }
          } catch (error) {
            append(cancels, objectFreeze({ __proto__: null, by: "core", reason: errorMessage(error) }));
          }
        }

        const approvedData = (cancels.length === 0 ? candidateData : originalSnapshot) as Data;
        envelope = objectFreeze({ __proto__: null, scope: ref, event, emitter: principal, data: approvedData }) as EventEnvelope<Data, ScopeRef>;
        if (cancels.length === 0 && (hasCheck || hasPre)) {
          const checkJobs: Promise<void>[] = [];
          for (let i = 0; i < hookCount; i++) {
            const fn = hooks[i].check ?? hooks[i].pre;
            if (fn) append(checkJobs, runCheckWithTimeout(hooks[i], fn, envelope, cancels, checkTimeoutMs));
          }
          await finishStage(checkJobs, cancels);
        } else {
          if (cancels.length > 1) {
            reflectApply(arraySort, cancels, [(a: EventCancel, b: EventCancel) => a.by < b.by ? -1 : a.by > b.by ? 1 : 0]);
          }
          objectFreeze(cancels);
        }
      } else {
        envelope = objectFreeze({ __proto__: null, scope: ref, event, emitter: principal, data }) as EventEnvelope<Data, ScopeRef>;
        if (hasPre) {
          const preJobs: Promise<void>[] = [];
          for (let i = 0; i < hookCount; i++) {
            const fn = hooks[i].pre;
            if (fn) append(preJobs, runCheckWithTimeout(hooks[i], fn, envelope, cancels, checkTimeoutMs));
          }
          await finishStage(preJobs, cancels);
        } else {
          objectFreeze(cancels);
        }
      }

      const cancelled = cancels.length > 0;

      let result: Result | undefined;
      let runFailure: { error: unknown } | undefined;
      let runInfo: Pick<EventEnd, "result" | "runError"> = {};
      if (!cancelled && run) {
        try {
          result = await run(envelope);
          runInfo = { result };
        } catch (error) {
          runFailure = { error };
          runInfo = { runError: errorMessage(error) };
        }
      }

      let errors: readonly EventHookError[] = EMPTY_FROZEN_LIST;
      if (hasEnd) {
        const endInfo: EventEnd = objectFreeze({ __proto__: null, envelope, cancelled, cancels, ...runInfo });
        const endErrors: EventHookError[] = [];
        const endJobs: Promise<void>[] = [];
        for (let i = 0; i < hookCount; i++) {
          if (hooks[i].end) append(endJobs, runEnd(hooks[i], endInfo, endErrors));
        }
        await finishStage(endJobs, endErrors);
        errors = endErrors;
      }
      if (runFailure) throw runFailure.error;
      return objectFreeze({ __proto__: null, cancelled, cancels, result, errors });
    };

    return {
      emit,
      start(hooks: Hook[], eventSchemas?: EventSchemaEntry[], editableFields?: EditableFieldsEntry[]) {
        for (let i = 0; i < hooks.length; i++) {
          const hook = hooks[i];
          const registered = entries[hook.key] ??= [];
          append(registered, { ...hook, by: principal, onFailure });
        }
        if (eventSchemas) {
          for (let i = 0; i < eventSchemas.length; i++) {
            const entry = eventSchemas[i];
            schemas[`${principal}::${entry.key}`] = entry.validate;
          }
        }
        if (editableFields) {
          for (let i = 0; i < editableFields.length; i++) {
            const entry = editableFields[i];
            editableFieldsMap[`${principal}::${entry.key}`] = entry.allowed;
          }
        }
        started = true;
      },
      unregister(keys: string[], eventSchemaKeys?: string[], editableFieldKeys?: string[]) {
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          const registered = entries[key] ?? [];
          const remaining: RegisteredHook[] = [];
          for (let j = 0; j < registered.length; j++) {
            if (registered[j].by !== principal) append(remaining, registered[j]);
          }
          // Emits already in progress still use the previous array.
          if (remaining.length) entries[key] = remaining;
          else delete entries[key];
        }
        if (eventSchemaKeys) {
          for (let i = 0; i < eventSchemaKeys.length; i++) {
            delete schemas[`${principal}::${eventSchemaKeys[i]}`];
          }
        }
        if (editableFieldKeys) {
          for (let i = 0; i < editableFieldKeys.length; i++) {
            delete editableFieldsMap[`${principal}::${editableFieldKeys[i]}`];
          }
        }
      },
    };
  }

  function snapshotHooks(key: string): readonly RegisteredHook[] {
    const registered = entries[key] ?? [];
    const copy: RegisteredHook[] = [];
    for (let i = 0; i < registered.length; i++) append(copy, registered[i]);
    return copy;
  }

  function validateCoreEventData(event: CoreEventName, data: CoreEventPayloadMap[CoreEventName]): void {
    if (event !== "PluginPreLoad" && event !== "PluginLoaded" && event !== "PluginPostLoad") return;
    if (!isObject(data)) throw new NativeTypeError(`Core event ${jsonStringify(event)} payload must be an object.`);

    function isStringList(value: unknown): boolean {
      if (!arrayIsArray(value)) return false;
      for (let i = 0; i < value.length; i++) {
        if (typeof ownValue(value, `${i}`) !== "string") return false;
      }
      return true;
    }

    if (event === "PluginPreLoad" || event === "PluginLoaded") {
      const plugin = ownValue(data, "plugin");
      const scopes = ownValue(data, "scopes");
      if (typeof plugin !== "string" || plugin.length === 0 || !isStringList(scopes)) {
        throw new NativeTypeError(`Core event ${jsonStringify(event)} payload must contain a plugin name and scopes array.`);
      }
      return;
    }

    const plugins = ownValue(data, "plugins");
    const failed = ownValue(data, "failed");
    if (!isStringList(plugins) || !isStringList(failed)) {
      throw new NativeTypeError('Core event "PluginPostLoad" payload must contain plugins and failed string arrays.');
    }
  }

  async function emitCore<EventName extends CoreEventName>(
    event: EventName,
    data: CoreEventPayloadMap[EventName],
    options?: { hooks?: readonly RegisteredHook[]; excludePrincipal?: string },
  ): Promise<EmitResult<undefined>> {
    validateCoreEventData(event, data as CoreEventPayloadMap[CoreEventName]);
    const envelope: EventEnvelope<CoreEventPayloadMap[EventName], "core"> = objectFreeze({
      __proto__: null,
      scope: "core" as const,
      event,
      emitter: "core",
      data: cloneAndFreeze(data),
    });
    const sourceHooks = options?.hooks ?? (entries[`core:${event}`] ?? []);
    const exclude = options?.excludePrincipal;
    const hooks: RegisteredHook[] = [];
    for (let i = 0; i < sourceHooks.length; i++) {
      if (exclude === undefined || sourceHooks[i].by !== exclude) {
        append(hooks, sourceHooks[i]);
      }
    }
    const hookCount = hooks.length;
    const cancels: EventCancel[] = [];
    const checkJobs: Promise<void>[] = [];
    for (let i = 0; i < hookCount; i++) {
      const fn = hooks[i].check ?? hooks[i].pre;
      if (fn) append(checkJobs, runCheckWithTimeout(hooks[i], fn, envelope, cancels, checkTimeoutMs));
    }
    await finishStage(checkJobs, cancels);
    const cancelled = cancels.length > 0;

    const endInfo: EventEnd = objectFreeze({ __proto__: null, envelope, cancelled, cancels });
    const errors: EventHookError[] = [];
    const endJobs: Promise<void>[] = [];
    for (let i = 0; i < hookCount; i++) {
      if (hooks[i].end) append(endJobs, runEnd(hooks[i], endInfo, errors));
    }
    await finishStage(endJobs, errors);
    return objectFreeze({ __proto__: null, cancelled, cancels, result: undefined, errors });
  }

  return { bindEmitter, snapshotHooks, emitCore };
}
