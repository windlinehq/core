import { expect, test } from "bun:test";
import { AUTHORITY_FIELDS, deepEqual, deepFreeze, diffDraft, mergeDrafts } from "../src/event-patch";

test("merges nested sibling edits, additions, and deletions without sharing draft values", () => {
  const original = { options: { left: 1, right: 2, remove: true } };
  const first = { options: { left: 3, right: 2, remove: true, added: { items: [1] } } };
  const second = { options: { left: 1, right: 4 } };
  const result = mergeDrafts(original, [{ by: "z", draft: first }, { by: "a", draft: second }]);
  first.options.added.items.push(2);
  expect(result).toEqual({
    ok: true, changed: true, value: { options: { left: 3, right: 4, added: { items: [1] } } },
  });
  expect(original).toEqual({ options: { left: 1, right: 2, remove: true } });
});

test("equal writes never count as changes or conflict with effective edits", () => {
  const original = { number: 1, items: [1], nested: { a: true }, caller: "member" };
  const draft = { ...original, number: 1, items: [1], nested: { a: true }, caller: "member" };
  draft.items.push(2);
  draft.items.pop();
  expect(diffDraft(original, draft)).toEqual([]);
  const noop = { by: "a", draft };
  const result = mergeDrafts(original, [noop]);
  expect(result).toEqual({ ok: true, changed: false, value: original });
  if (result.ok) expect(result.value).not.toBe(original);
  const changed = { ...original, number: 2, items: [2], nested: { a: false } };
  expect(mergeDrafts(original, [noop, { by: "z", draft: changed }])).toEqual({
    ok: true, changed: true, value: changed,
  });
});

function expectConflict(original: unknown, a: unknown, z: unknown, path: string): void {
  const aEdit = { by: "a", draft: a };
  const zEdit = { by: "z", draft: z };
  const rejection = { ok: false as const, by: "core", reason: `Conflicting edits at path "${path}" between a and z.` };
  expect(mergeDrafts(original, [aEdit, zEdit])).toEqual(rejection);
  expect(mergeDrafts(original, [zEdit, aEdit])).toEqual(rejection);
}

test("rejects same-path edits even when editors set the same value", () => {
  expectConflict({ nested: { x: 1 } }, { nested: { x: 2 } }, { nested: { x: 2 } }, "nested.x");
});

test("rejects ancestor and descendant edits, including a root replacement", () => {
  const original = { a: { b: 1 } };
  expectConflict(original, {}, { a: { b: 2 } }, "a");
  expectConflict(original, { a: 0 }, { a: { b: 2 } }, "a");
  expectConflict(original, [], { a: { b: 2 } }, "<root>");
  expect(mergeDrafts(original, [{ by: "a", draft: [3] }])).toEqual({
    ok: true, changed: true, value: [3],
  });
});

test("arrays are atomic, including changes to objects inside them", () => {
  const original = { items: [{ a: 1, b: 1 }, 1] };
  const first = { items: [{ a: 2, b: 1 }, 1] };
  expect(diffDraft(original, first)).toEqual([{ kind: "set", path: ["items"], value: first.items }]);
  expectConflict(original, first, { items: [{ a: 1, b: 1 }, 2] }, "items");
  expectConflict(original, first, { items: [{ a: 1, b: 2 }, 1] }, "items");
  expect(mergeDrafts({ left: [1], right: [2] }, [
    { by: "a", draft: { left: [3], right: [2] } },
    { by: "z", draft: { left: [1], right: [4] } },
  ])).toEqual({ ok: true, changed: true, value: { left: [3], right: [4] } });
});

test("rejects edits that add, delete, or modify any root authority field", () => {
  for (const field of AUTHORITY_FIELDS) {
    const before = { [field]: "original" };
    const after = { [field]: "changed" };
    const rejection = { ok: false as const, by: "editor", reason: `Edit hook cannot mutate authority field "${field}".` };
    expect(mergeDrafts(before, [{ by: "editor", draft: after }])).toEqual(rejection);
    expect(mergeDrafts(before, [{ by: "editor", draft: {} }])).toEqual(rejection);
    expect(mergeDrafts({}, [{ by: "editor", draft: after }])).toEqual(rejection);
    expect(mergeDrafts(before, [{ by: "editor", draft: null }])).toEqual(rejection);
    expect(mergeDrafts({}, [{ by: "editor", draft: { [field]: undefined } }])).toEqual(rejection);
  }
});

test("protects descendants and authorities under the root authority object", () => {
  const delegation = { delegation: { sig: "original" } };
  expect(mergeDrafts(delegation, [{ by: "editor", draft: { delegation: { sig: "changed" } } }])).toEqual({
    ok: false, by: "editor", reason: 'Edit hook cannot mutate authority field "delegation".',
  });
  const original = { authority: { ownerUserId: "member", label: "old" } };
  const rejection = { ok: false as const, by: "editor", reason: 'Edit hook cannot mutate authority field "ownerUserId".' };
  for (const draft of [{ authority: { ownerUserId: "alternate" } }, {}, { authority: 3 }, []]) {
    expect(mergeDrafts(original, [{ by: "editor", draft }])).toEqual(rejection);
  }
  expect(mergeDrafts({}, [{ by: "editor", draft: original }])).toEqual(rejection);
  const permitted = { authority: { ownerUserId: "member", label: "new" } };
  expect(mergeDrafts(original, [{ by: "editor", draft: permitted }])).toEqual({
    ok: true, changed: true, value: permitted,
  });
});

test("reports authority violations before conflicts in principal order", () => {
  const original = { caller: "member", other: 0 };
  const edits = [
    { by: "z", draft: { caller: "alternate", other: 0 } },
    { by: "c", draft: { caller: "member", other: 2 } },
    { by: "b", draft: { caller: "member", other: 1 } },
    { by: "a", draft: { caller: "third", other: 0 } },
  ];
  const rejection = { ok: false as const, by: "a", reason: 'Edit hook cannot mutate authority field "caller".' };
  expect(mergeDrafts(original, edits)).toEqual(rejection);
  expect(mergeDrafts(original, edits.reverse())).toEqual(rejection);
});

test("permits overlap within one principal and keeps its edit order", () => {
  expect(mergeDrafts({ x: 0 }, [
    { by: "a", draft: { x: 1 } }, { by: "a", draft: { x: 2 } },
  ])).toEqual({ ok: true, changed: true, value: { x: 2 } });
});

test("compares supported value types structurally", () => {
  const nullPrototype = Object.assign(Object.create(null), { a: [NaN, null, undefined] });
  expect(deepEqual(nullPrototype, { a: [NaN, null, undefined] })).toBe(true);
  expect(deepEqual({ a: undefined }, { b: undefined })).toBe(false);
  expect(deepEqual([1, 2], [1])).toBe(false);
  expect(deepEqual(new Date(50), new Date(50))).toBe(true);
  expect(deepEqual(new Date(50), new Date(51))).toBe(false);
  expect(deepEqual(/abc/gi, /abc/ig)).toBe(true);
  expect(deepEqual(/abc/gi, /abc/g)).toBe(false);
  expect(deepEqual(/abc/g, /abd/g)).toBe(false);
  const bytes = new Uint8Array([0, 4, 5]);
  expect(deepEqual(bytes.subarray(1), new Uint8Array([4, 5]))).toBe(true);
  expect(deepEqual(bytes, new Uint8Array([0, 4, 6]))).toBe(false);
  expect(deepEqual(bytes, new Int8Array([0, 4, 5]))).toBe(false);
  expect(deepEqual(new DataView(bytes.buffer, 1), new DataView(new Uint8Array([4, 5]).buffer))).toBe(true);
});

test("applies prototype-like keys as own data properties", () => {
  const original = {};
  const draft = { ["__proto__"]: { constructor: 1 } };
  const result = mergeDrafts(original, [{ by: "editor", draft }]);
  expect(result).toEqual({ ok: true, changed: true, value: draft });
  if (result.ok) {
    expect(Object.getPrototypeOf(result.value)).toBe(Object.prototype);
    expect(Object.hasOwn(result.value as object, "__proto__")).toBe(true);
  }
});

test("deepFreeze freezes nested objects, arrays, and cyclic references", () => {
  const symbol = Symbol();
  const nested = { enabled: true };
  const root = { data: [nested], [symbol]: {} };
  const cycle = { root };
  Object.defineProperty(nested, "cycle", { value: cycle });
  expect(deepFreeze(root)).toBe(root);
  for (const value of [root, root.data, nested, cycle, root[symbol]]) {
    expect(Object.isFrozen(value)).toBe(true);
  }
  expect(deepFreeze(null)).toBeNull();
});

test("uses captured builtins after globals are patched", () => {
  const keys = Object.keys;
  const sort = Array.prototype.sort;
  const clone = globalThis.structuredClone;
  const apply = Reflect.apply;
  const freeze = Object.freeze;
  const value = { nested: [1] };
  const fail = () => { throw new Error("Patched builtin was called"); };
  let result: ReturnType<typeof mergeDrafts>;
  try {
    Object.keys = fail;
    Array.prototype.sort = fail;
    globalThis.structuredClone = fail;
    Reflect.apply = fail;
    Object.freeze = fail;
    result = mergeDrafts({ a: 1, b: 2 }, [
      { by: "z", draft: { a: 1, b: 4 } },
      { by: "a", draft: { a: 3, b: 2 } },
    ]);
    deepFreeze(value);
  } finally {
    Object.keys = keys;
    Array.prototype.sort = sort;
    globalThis.structuredClone = clone;
    Reflect.apply = apply;
    Object.freeze = freeze;
  }
  expect(result).toEqual({ ok: true, changed: true, value: { a: 3, b: 4 } });
  expect(Object.isFrozen(value.nested)).toBe(true);
});

test("merging an edit through a shared reference cannot change authority", () => {
  const shared = { id: "original" };
  const original = { delegation: shared, metadata: shared };
  const draft = { delegation: { id: "original" }, metadata: { id: "changed" } };
  expect(mergeDrafts(original, [{ by: "editor", draft }])).toEqual({
    ok: false, by: "core", reason: 'Edit hook cannot mutate authority field "delegation".',
  });
  expect(shared.id).toBe("original");
});
