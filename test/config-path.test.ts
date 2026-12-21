import { expect, test } from "bun:test";
import { editConfigPath, parseConfigPath, readConfigPath, snapshotPath } from "../src/config-path";
import { copyConfigRecord } from "../src/config";

test("guild, channel and fallback keys stay distinct from array positions", () => {
  const guild = "1492224698254360616";
  const channel = "1557762158287134921";
  const prefix = `guilds.${guild}.channels`;
  const record = copyConfigRecord({
    guilds: { [guild]: { channels: { "*": { requireMention: true } } } },
    allowFrom: ["*"],
  });
  const path = parseConfigPath(`${prefix}.${channel}.requireMention`);
  expect(path).toEqual(["guilds", guild, "channels", channel, "requireMention"]);
  const changed = editConfigPath(record, path, false);
  expect(readConfigPath(changed, path)).toBe(false);
  expect(readConfigPath(changed, parseConfigPath(prefix + ".*.requireMention"))).toBe(true);
  expect(editConfigPath(changed, path, true, true)).toEqual({});
  expect(readConfigPath(record, path)).toBeUndefined();
  expect(editConfigPath(record, parseConfigPath("allowFrom.1"), "user")).toEqual({ allowFrom: ["*", "user"] });
  expect(editConfigPath({}, parseConfigPath("routes[0].mode"), "reply")).toEqual({ routes: [{ mode: "reply" }] });
});

test("paths use own data fields, ignore inherited keys and reject sparse writes", () => {
  const record = copyConfigRecord({ routes: [{ mode: "reply" }] });
  expect(readConfigPath(record, ["routes", 0, "constructor"])).toBeUndefined();
  const changed = editConfigPath(record, ["guilds", "__proto__", "enabled"], true);
  expect(readConfigPath(changed, ["guilds", "__proto__", "enabled"])).toBe(true);
  expect(Object.hasOwn(Object.prototype, "enabled")).toBe(false);
  expect(() => editConfigPath(record, ["routes", 2], {})).toThrow();
  expect(() => editConfigPath(record, ["routes", "length"], 0)).toThrow();
  expect(() => editConfigPath(record, ["routes", 0, "mode", "key"], true)).toThrow();
  expect(() => editConfigPath(record, ["routes", 0, "missing"], undefined)).toThrow();
  for (const key of ["", ".key", "a..b", "a.", "a[1]b", "a[-1]", "a[01]", "a[9007199254740993]"]) {
    expect(() => parseConfigPath(key)).toThrow();
  }
  const keys = ["routes", "0"];
  let read = false;
  Object.defineProperty(keys, 1, { get() { read = true; return "mode"; } });
  expect(() => snapshotPath(keys)).toThrow();
  expect(read).toBe(false);
});
