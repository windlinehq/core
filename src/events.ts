import type {
  EmitResult, EventCancel, EventEnd, EventEnvelope, EventHookError, EventHooks, PluginContext, ScopeRef,
} from "@windline/sdk";

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const arraySort = Array.prototype.sort;
const jsonStringify = JSON.stringify;
const NativeError = Error;
const NativeTypeError = TypeError;

type Hook = { key: string; pre?: EventHooks["pre"]; end?: EventHooks["end"] };
type RegisteredHook = Hook & { by: string };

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

    const checkedHook: Hook = { key, pre: undefined, end: undefined };
    const stages = reflectOwnKeys(hook);
    for (let j = 0; j < stages.length; j++) {
      const stage = stages[j];
      if (stage !== "pre" && stage !== "end") {
        throw new NativeError(`Unexpected stage in hook ${jsonStringify(key)}. Expected pre or end.`);
      }
      const fn = ownValue(hook, stage);
      if (typeof fn !== "function") {
        throw new NativeError(`Stage "${stage}" of hook ${jsonStringify(key)} must be a function.`);
      }
      if (stage === "pre") checkedHook.pre = fn as Hook["pre"];
      else checkedHook.end = fn as Hook["end"];
    }
    append(checked, checkedHook);
  }
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (missing[key]) throw new NativeError(`Missing implementation for hook ${jsonStringify(key)}.`);
  }
  return checked;
}

function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  try {
    const message = (error as { message?: unknown } | null)?.message;
    if (typeof message === "string") return message;
  } catch {}
  return "Unknown error.";
}

async function runPre(hook: RegisteredHook, envelope: EventEnvelope, cancels: EventCancel[]): Promise<void> {
  const { by, pre } = hook;
  try {
    const decision = await pre?.(envelope);
    if (decision && ownValue(decision, "cancel") === true) {
      const reason = ownValue(decision, "reason");
      append(cancels, objectFreeze({ __proto__: null, by, ...(typeof reason === "string" ? { reason } : {}) }));
    }
  } catch (error) {
    append(cancels, objectFreeze({ __proto__: null, by, reason: errorMessage(error) }));
  }
}

async function runEnd(hook: RegisteredHook, endInfo: EventEnd, errors: EventHookError[]): Promise<void> {
  const { by, end } = hook;
  try {
    await end?.(endInfo);
  } catch (error) {
    append(errors, objectFreeze({ __proto__: null, by, message: errorMessage(error) }));
  }
}

async function finishStage<T extends { readonly by: string }>(jobs: Promise<void>[], results: T[]): Promise<void> {
  for (let i = 0; i < jobs.length; i++) await jobs[i];
  reflectApply(arraySort, results, [(a: T, b: T) => a.by < b.by ? -1 : a.by > b.by ? 1 : 0]);
  objectFreeze(results);
}

export function createEventBus() {
  const entries = objectCreate(null) as Record<string, RegisteredHook[] | undefined>;

  function bindEmitter(principal: string, provides: ScopeRef[], checkActive: () => void) {
    const refs = objectCreate(null) as Partial<Record<ScopeRef, true>>;
    for (let i = 0; i < provides.length; i++) refs[provides[i]] = true;
    let started = false;

    const emit: PluginContext["emit"] = async <Data, Result>(
      ref: ScopeRef,
      event: string,
      data: Data,
      run?: (envelope: EventEnvelope<Data>) => Result | Promise<Result>,
    ): Promise<EmitResult<Result>> => {
      checkActive();
      if (typeof ref !== "string") throw new NativeTypeError("Event scope reference must be a string.");
      if (!refs[ref]) throw new NativeError(`${principal} cannot emit for scope ${jsonStringify(ref)}. It does not provide that scope.`);
      if (!started) throw new NativeError(`${principal} cannot emit for scope ${jsonStringify(ref)} before it starts.`);
      if (typeof event !== "string" || event.length === 0) throw new NativeTypeError("Event name must be a non-empty string.");
      if (run !== undefined && typeof run !== "function") throw new NativeTypeError("Event run must be a function.");

      const envelope = objectFreeze({ __proto__: null, scope: ref, event, emitter: principal, data });
      const hooks = entries[`${ref}:${event}`] ?? [];
      const hookCount = hooks.length;
      const cancels: EventCancel[] = [];
      const preJobs: Promise<void>[] = [];
      for (let i = 0; i < hookCount; i++) {
        if (hooks[i].pre) append(preJobs, runPre(hooks[i], envelope, cancels));
      }
      // Combining edits from concurrent pre hooks is still undecided.
      await finishStage(preJobs, cancels);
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

      const endInfo: EventEnd = objectFreeze({ __proto__: null, envelope, cancelled, cancels, ...runInfo });
      const errors: EventHookError[] = [];
      const endJobs: Promise<void>[] = [];
      for (let i = 0; i < hookCount; i++) {
        if (hooks[i].end) append(endJobs, runEnd(hooks[i], endInfo, errors));
      }
      await finishStage(endJobs, errors);
      if (runFailure) throw runFailure.error;
      return objectFreeze({ __proto__: null, cancelled, cancels, result, errors });
    };

    return {
      emit,
      start(hooks: Hook[]) {
        for (let i = 0; i < hooks.length; i++) {
          const hook = hooks[i];
          const registered = entries[hook.key] ??= [];
          append(registered, { ...hook, by: principal });
        }
        started = true;
      },
      unregister(keys: string[]) {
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
      },
    };
  }

  return { bindEmitter };
}
