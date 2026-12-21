import { expect, test } from "bun:test";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { importPlugin } from "../src/plugin-import";
import { withTempHome } from "./plugin-fixtures";

test("reload reads changed imports in a linked plugin without resetting its neighbor", async () => {
  await withTempHome(async home => {
    const root = join(home, "example");
    const link = join(home, "linked");
    const neighbor = join(home, "example-other");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(neighbor);
    await symlink(root, link, process.platform === "win32" ? "junction" : "dir");
    const main = join(root, "src", "index.ts");
    const helper = join(root, "helper.ts");
    const other = join(neighbor, "main.ts");
    await writeFile(main, 'import { value } from "../helper"; export default { init() {}, value };');
    await writeFile(helper, "export const value = 1;");
    await writeFile(other, "export default { init() {} };");
    const original = (await importPlugin(other, false, neighbor)).default;
    const entry = await realpath(main);
    expect((await importPlugin(entry, false, link)).default).toMatchObject({ value: 1 });
    await writeFile(helper, "export const value = 2;");
    expect((await importPlugin(entry, true, link)).default).toMatchObject({ value: 2 });
    expect((await importPlugin(other, false, neighbor)).default).toBe(original);
    await expect(importPlugin(other, true, link)).rejects.toThrow(/outside/);
  });
});

test("a broken dependency can be fixed and reloaded in the same runtime", async () => {
  await withTempHome(async home => {
    const entry = join(home, "main.ts");
    const helper = join(home, "helper.ts");
    await writeFile(entry, 'import { value } from "./helper"; export default { init() {}, value };');
    await writeFile(helper, 'throw new Error("not ready"); export const value = 1;');
    await expect(importPlugin(entry, false, home)).rejects.toThrow("not ready");
    await writeFile(helper, "export const value = 2;");
    expect((await importPlugin(entry, true, home)).default).toMatchObject({ value: 2 });
  });
});

test("a missing export reports how to recover without executing the rejected module", async () => {
  await withTempHome(async home => {
    const entry = join(home, "main.ts");
    const marker = join(home, "executed");
    await writeFile(entry, 'import { value } from "./helper"; export default { init() {}, value };');
    await writeFile(join(home, "helper.ts"), `
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(marker)}, "ran");
      export const other = 1;
    `);
    await expect(importPlugin(entry, false, home)).rejects.toThrow(/value.*restart Windline/);
    expect(await Bun.file(marker).exists()).toBe(false);
  });
});
