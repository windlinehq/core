const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetOwnPropertyNames = Object.getOwnPropertyNames;
const objectGetOwnPropertySymbols = Object.getOwnPropertySymbols;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const objectPrototype = Object.prototype;
const isPrototypeOf = objectPrototype.isPrototypeOf;
const arrayIsArray = Array.isArray;
const arraySort = Array.prototype.sort;
const arrayJoin = Array.prototype.join;
const reflectApply = Reflect.apply;
const clone = structuredClone;
const stringify = JSON.stringify;
const NativeError = Error;
const NativeTypeError = TypeError;
const NativeWeakSet = WeakSet;
const weakSetHas = WeakSet.prototype.has;
const weakSetAdd = WeakSet.prototype.add;
const NativeUint8Array = Uint8Array;
const isView = ArrayBuffer.isView;
const typedArrayPrototype = objectGetPrototypeOf(NativeUint8Array.prototype);
const dataViewPrototype = DataView.prototype;
const datePrototype = Date.prototype;
const dateGetTime = datePrototype.getTime;
const regexpPrototype = RegExp.prototype;

function getter(prototype: object, key: string): () => unknown {
  return objectGetOwnPropertyDescriptor(prototype, key)!.get!;
}

const typedArrayBuffer = getter(typedArrayPrototype, "buffer");
const typedArrayOffset = getter(typedArrayPrototype, "byteOffset");
const typedArrayLength = getter(typedArrayPrototype, "byteLength");
const dataViewBuffer = getter(dataViewPrototype, "buffer");
const dataViewOffset = getter(dataViewPrototype, "byteOffset");
const dataViewLength = getter(dataViewPrototype, "byteLength");
const regexpSource = getter(regexpPrototype, "source");
const regexpFlags = [
  getter(regexpPrototype, "hasIndices"),
  getter(regexpPrototype, "global"),
  getter(regexpPrototype, "ignoreCase"),
  getter(regexpPrototype, "multiline"),
  getter(regexpPrototype, "dotAll"),
  getter(regexpPrototype, "unicode"),
  getter(regexpPrototype, "unicodeSets"),
  getter(regexpPrototype, "sticky"),
];

export type PatchOp =
  | { readonly kind: "set"; readonly path: readonly string[]; readonly value: unknown }
  | { readonly kind: "delete"; readonly path: readonly string[] };

export interface EditorDraft {
  readonly by: string;
  readonly draft: unknown;
}

export type MergeResult =
  | { readonly ok: true; readonly value: unknown; readonly changed: boolean }
  | { readonly ok: false; readonly by: string; readonly reason: string };

export type CompiledEditableFields = readonly (readonly string[])[];

export interface MergeDraftsOptions {
  readonly editableFields?: readonly string[];
  readonly compiledEditableFields?: CompiledEditableFields;
}

export const AUTHORITY_FIELDS = objectFreeze(["caller", "ownerUserId", "delegation"] as const);

export function parseJsonPointer(pointer: string): readonly string[] {
  if (typeof pointer !== "string") {
    throw new NativeTypeError("JSON Pointer must be a string.");
  }
  if (pointer.length === 0) return objectFreeze([]);
  if (pointer[0] !== "/") {
    throw new NativeError(`Invalid JSON Pointer ${stringify(pointer)}. Expected "" or a string starting with "/".`);
  }
  const segments: string[] = [];
  let segment = "";
  for (let i = 1; i < pointer.length; i++) {
    const ch = pointer[i];
    if (ch === "/") {
      append(segments, segment);
      segment = "";
    } else if (ch === "~") {
      const next = pointer[i + 1];
      if (next === "0") {
        segment += "~";
        i++;
      } else if (next === "1") {
        segment += "/";
        i++;
      } else {
        throw new NativeError(`Invalid JSON Pointer ${stringify(pointer)}. Escape "~" must be followed by "0" or "1".`);
      }
    } else {
      segment += ch;
    }
  }
  append(segments, segment);
  return objectFreeze(segments);
}

export function formatJsonPointer(path: readonly string[]): string {
  if (path.length === 0) return "";
  let result = "";
  for (let i = 0; i < path.length; i++) {
    result += "/";
    const segment = path[i];
    for (let j = 0; j < segment.length; j++) {
      const ch = segment[j];
      if (ch === "~") result += "~0";
      else if (ch === "/") result += "~1";
      else result += ch;
    }
  }
  return result;
}

export function compileEditableFields(pointers: unknown): CompiledEditableFields {
  if (!arrayIsArray(pointers)) {
    throw new NativeTypeError("Editable fields must be an array of JSON Pointers.");
  }
  const parsed: (readonly string[])[] = [];
  for (let i = 0; i < pointers.length; i++) {
    const property = objectGetOwnPropertyDescriptor(pointers, i);
    if (!property || !objectHasOwn(property, "value") || typeof property.value !== "string") {
      throw new NativeTypeError(`Editable field entry at index ${i} must be a JSON Pointer string.`);
    }
    append(parsed, parseJsonPointer(property.value));
  }
  return objectFreeze(parsed);
}

function isPathPrefix(prefix: readonly string[], target: readonly string[]): boolean {
  if (prefix.length > target.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== target[i]) return false;
  }
  return true;
}

function isPathAllowed(path: readonly string[], allowed: CompiledEditableFields): boolean {
  for (let i = 0; i < allowed.length; i++) {
    if (isPathPrefix(allowed[i], path)) return true;
  }
  return false;
}

function firstDisallowedPath(ops: readonly PatchOp[], allowed: CompiledEditableFields): readonly string[] | undefined {
  for (let i = 0; i < ops.length; i++) {
    const path = ops[i].path;
    if (!isPathAllowed(path, allowed)) return path;
  }
  return undefined;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isPlainObject(value: unknown): value is object {
  if (!isObject(value) || arrayIsArray(value)) return false;
  const prototype = objectGetPrototypeOf(value);
  return prototype === null || prototype === objectPrototype;
}

function ownValue(value: unknown, key: PropertyKey): unknown {
  if (!isObject(value)) return undefined;
  const property = objectGetOwnPropertyDescriptor(value, key);
  return property && objectHasOwn(property, "value") ? property.value : undefined;
}

function setOwn(target: object, key: PropertyKey, value: unknown): void {
  const property = {
    __proto__: null, value, enumerable: true, configurable: true, writable: true,
  };
  objectDefineProperty(target, key, property);
}

function append<T>(list: T[], value: T): void {
  setOwn(list, list.length, value);
}

function viewBytes(view: ArrayBufferView): Uint8Array {
  const dataView = reflectApply(isPrototypeOf, dataViewPrototype, [view]);
  const buffer = reflectApply(dataView ? dataViewBuffer : typedArrayBuffer, view, []);
  const offset = reflectApply(dataView ? dataViewOffset : typedArrayOffset, view, []);
  const length = reflectApply(dataView ? dataViewLength : typedArrayLength, view, []);
  return new NativeUint8Array(buffer as ArrayBuffer, offset as number, length as number);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b || (a !== a && b !== b)) return true;
  if (!isObject(a) || !isObject(b)) return false;

  if (arrayIsArray(a) || arrayIsArray(b)) {
    if (!arrayIsArray(a) || !arrayIsArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(ownValue(a, i), ownValue(b, i))) return false;
    }
    return true;
  }

  if (isView(a) || isView(b)) {
    if (!isView(a) || !isView(b) ||
        ownValue(objectGetPrototypeOf(a), "constructor") !== ownValue(objectGetPrototypeOf(b), "constructor")) {
      return false;
    }
    const aBytes = viewBytes(a);
    const bBytes = viewBytes(b);
    const length = reflectApply(typedArrayLength, aBytes, []);
    if (length !== reflectApply(typedArrayLength, bBytes, [])) return false;
    for (let i = 0; i < (length as number); i++) {
      if (aBytes[i] !== bBytes[i]) return false;
    }
    return true;
  }

  const aDate = reflectApply(isPrototypeOf, datePrototype, [a]);
  const bDate = reflectApply(isPrototypeOf, datePrototype, [b]);
  if (aDate || bDate) {
    return aDate && bDate && deepEqual(reflectApply(dateGetTime, a, []), reflectApply(dateGetTime, b, []));
  }

  const aRegExp = reflectApply(isPrototypeOf, regexpPrototype, [a]);
  const bRegExp = reflectApply(isPrototypeOf, regexpPrototype, [b]);
  if (aRegExp || bRegExp) {
    if (!aRegExp || !bRegExp || reflectApply(regexpSource, a, []) !== reflectApply(regexpSource, b, [])) {
      return false;
    }
    for (let i = 0; i < regexpFlags.length; i++) {
      const flag = regexpFlags[i];
      if (reflectApply(flag, a, []) !== reflectApply(flag, b, [])) return false;
    }
    return true;
  }

  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = objectKeys(a);
  if (keys.length !== objectKeys(b).length) return false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!objectGetOwnPropertyDescriptor(b, key)?.enumerable ||
        !deepEqual(ownValue(a, key), ownValue(b, key))) return false;
  }
  return true;
}

export function deepFreeze<T>(value: T): T {
  const seen = new NativeWeakSet<object>();

  function visit(current: unknown): void {
    if (!isObject(current) || reflectApply(weakSetHas, seen, [current])) return;
    if (!arrayIsArray(current) && !isPlainObject(current)) {
      throw new TypeError("Event payload objects must be plain records or arrays to freeze safely.");
    }
    reflectApply(weakSetAdd, seen, [current]);
    const names = objectGetOwnPropertyNames(current);
    const symbols = objectGetOwnPropertySymbols(current);
    for (let i = 0; i < names.length; i++) visit(ownValue(current, names[i]));
    for (let i = 0; i < symbols.length; i++) visit(ownValue(current, symbols[i]));
    objectFreeze(current);
  }

  visit(value);
  return value;
}

/** Clone the supported event payload graph and freeze it during the same walk. */
export function cloneAndFreeze<T>(value: T): T {
  const copies = new WeakMap<object, object>();

  function copy(current: unknown): unknown {
    if (current === null || (typeof current !== "object" && typeof current !== "function")) {
      if (typeof current === "symbol" || typeof current === "function") {
        throw new NativeTypeError("Event payload contains a value that cannot be cloned.");
      }
      return current;
    }

    const existing = copies.get(current);
    if (existing) return existing;

    if (!arrayIsArray(current) && !isPlainObject(current)) {
      throw new NativeTypeError("Event payload objects must be plain records or arrays to freeze safely.");
    }

    const target: object = arrayIsArray(current) ? new Array(current.length) : {};
    copies.set(current, target);
    const keys = objectKeys(current);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      // Structured cloning only copies an array's indexed elements.
      if (arrayIsArray(current)) {
        const index = Number(key);
        if (!Number.isInteger(index) || index < 0 || index >= current.length || String(index) !== key) continue;
      }
      const descriptor = objectGetOwnPropertyDescriptor(current, key);
      if (!descriptor?.enumerable) continue;
      const cloned = copy(Reflect.get(current, key));
      const property = {
        __proto__: null, value: cloned, enumerable: true, configurable: true, writable: true,
      };
      objectDefineProperty(target, key, property);
    }
    objectFreeze(target);
    return target;
  }

  return copy(value) as T;
}

function extendPath(path: readonly string[], key: string): string[] {
  const extended: string[] = [];
  for (let i = 0; i < path.length; i++) append(extended, path[i]);
  append(extended, key);
  return extended;
}

export function diffDraft(original: unknown, draft: unknown): PatchOp[] {
  const ops: PatchOp[] = [];

  function diff(before: unknown, after: unknown, path: readonly string[]): void {
    if (!isPlainObject(before) || !isPlainObject(after)) {
      if (deepEqual(before, after)) return;
      append(ops, { kind: "set", path, value: after });
      return;
    }

    const beforeKeys = objectKeys(before);
    for (let i = 0; i < beforeKeys.length; i++) {
      const key = beforeKeys[i];
      if (!objectGetOwnPropertyDescriptor(after, key)?.enumerable) {
        append(ops, { kind: "delete", path: extendPath(path, key) });
      }
    }
    const afterKeys = objectKeys(after);
    for (let i = 0; i < afterKeys.length; i++) {
      const key = afterKeys[i];
      const nextPath = extendPath(path, key);
      const afterValue = ownValue(after, key);
      if (objectGetOwnPropertyDescriptor(before, key)?.enumerable) diff(ownValue(before, key), afterValue, nextPath);
      else append(ops, { kind: "set", path: nextPath, value: afterValue });
    }
  }

  diff(original, draft, []);
  return ops;
}

function authorityMutation(original: unknown, draft: unknown): string | undefined {
  const originalAuthority = ownValue(original, "authority");
  const draftAuthority = ownValue(draft, "authority");

  function fieldChanged(before: unknown, after: unknown, key: string): boolean {
    const beforeHas = isObject(before) && objectHasOwn(before, key);
    const afterHas = isObject(after) && objectHasOwn(after, key);
    return beforeHas !== afterHas || !deepEqual(ownValue(before, key), ownValue(after, key));
  }

  for (let i = 0; i < AUTHORITY_FIELDS.length; i++) {
    const key = AUTHORITY_FIELDS[i];
    if (fieldChanged(original, draft, key) || fieldChanged(originalAuthority, draftAuthority, key)) return key;
  }
}

function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  for (let i = 0; i < a.length && i < b.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function applyOp(root: unknown, op: PatchOp): unknown {
  const { path } = op;
  if (path.length === 0) return op.kind === "set" ? clone(op.value) : undefined;
  if (op.kind === "delete" && !isPlainObject(root)) return root;
  const result = isPlainObject(root) ? root : objectCreate(null) as object;
  let parent = result;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i];
    const child = ownValue(parent, key);
    if (isPlainObject(child)) {
      parent = child;
    } else if (op.kind === "delete") {
      return result;
    } else {
      const replacement = objectCreate(null) as object;
      setOwn(parent, key, replacement);
      parent = replacement;
    }
  }
  const key = path[path.length - 1];
  if (op.kind === "set") setOwn(parent, key, clone(op.value));
  else delete (parent as Record<string, unknown>)[key];
  return result;
}

export function mergeDrafts(
  original: unknown,
  edits: readonly EditorDraft[],
  options?: MergeDraftsOptions,
): MergeResult {
  let allowedPaths: CompiledEditableFields | undefined;
  if (options !== undefined) {
    const compiled = ownValue(options, "compiledEditableFields");
    if (compiled !== undefined) {
      allowedPaths = compiled as CompiledEditableFields;
    } else {
      const raw = ownValue(options, "editableFields");
      if (raw !== undefined) {
        allowedPaths = compileEditableFields(raw);
      }
    }
  }

  const sorted: EditorDraft[] = [];
  for (let i = 0; i < edits.length; i++) append(sorted, edits[i]);
  reflectApply(arraySort, sorted, [(a: EditorDraft, b: EditorDraft) => a.by < b.by ? -1 : a.by > b.by ? 1 : 0]);

  const patches: { by: string; ops: PatchOp[] }[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const { by, draft } = sorted[i];
    const field = authorityMutation(original, draft);
    if (field !== undefined) {
      return { ok: false, by, reason: `Edit hook cannot mutate authority field ${stringify(field)}.` };
    }
    const ops = diffDraft(original, draft);
    if (allowedPaths !== undefined) {
      const disallowed = firstDisallowedPath(ops, allowedPaths);
      if (disallowed !== undefined) {
        return {
          ok: false,
          by,
          reason: `Edit hook ${by} cannot edit field ${stringify(formatJsonPointer(disallowed))}.`,
        };
      }
    }
    if (ops.length > 0) append(patches, { by, ops });
  }

  for (let i = 0; i < patches.length; i++) {
    const a = patches[i];
    for (let j = i + 1; j < patches.length; j++) {
      const b = patches[j];
      if (a.by === b.by) continue;
      for (let m = 0; m < a.ops.length; m++) {
        const aPath = a.ops[m].path;
        for (let n = 0; n < b.ops.length; n++) {
          const bPath = b.ops[n].path;
          if (!pathsOverlap(aPath, bPath)) continue;
          const shared = aPath.length <= bPath.length ? aPath : bPath;
          const path = shared.length === 0 ? "<root>" : reflectApply(arrayJoin, shared, ["."]);
          return { ok: false, by: "core", reason: `Conflicting edits at path ${stringify(path)} between ${a.by} and ${b.by}.` };
        }
      }
    }
  }

  let value = clone(original);
  for (let i = 0; i < patches.length; i++) {
    const { ops } = patches[i];
    for (let j = 0; j < ops.length; j++) value = applyOp(value, ops[j]);
  }
  // Applying a patch can also update an authority field through a shared reference.
  const field = authorityMutation(original, value);
  if (field !== undefined) {
    return { ok: false, by: "core", reason: `Edit hook cannot mutate authority field ${stringify(field)}.` };
  }
  if (allowedPaths !== undefined) {
    const finalOps = diffDraft(original, value);
    const disallowed = firstDisallowedPath(finalOps, allowedPaths);
    if (disallowed !== undefined) {
      return {
        ok: false,
        by: "core",
        reason: `Merged edit cannot modify field ${stringify(formatJsonPointer(disallowed))}.`,
      };
    }
  }
  return { ok: true, value, changed: patches.length > 0 };
}
