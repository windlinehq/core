import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pluginDataDir } from "./home";

function markerPath(directory: string, name: string): string {
  const digest = createHash("sha256").update(name, "utf8").digest("hex");
  return join(directory, `disabled-${digest}.json`);
}

async function stateDirectory(home: string, create: boolean): Promise<string | undefined> {
  const directory = join(home, "plugin-state");
  if (create) await mkdir(home, { recursive: true, mode: 0o700 });
  const homeInfo = await stat(home).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" && !create) return undefined;
    throw error;
  });
  if (!homeInfo) return undefined;
  if (!homeInfo.isDirectory()) throw new Error("Expected Windline home to be a regular directory.");
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" && !create) return undefined;
    throw error;
  });
  if (!info) return undefined;
  if (!info.isDirectory()) throw new Error("Expected plugin-state/ to be a regular directory.");
  return directory;
}

async function readMarker(path: string, expectedName: string): Promise<boolean> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return false;
  if (!info.isFile()) throw new Error("Expected a disabled plugin marker to be a regular file.");
  let name: unknown;
  try {
    name = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error(`Invalid disabled plugin marker for ${JSON.stringify(expectedName)}.`);
  }
  if (name !== expectedName) throw new Error(`Disabled plugin marker collision for ${JSON.stringify(expectedName)}.`);
  return true;
}

async function syncDirectory(path: string): Promise<void> {
  let handle;
  try {
    handle = await open(path, "r");
    await handle.sync();
  } catch (error) {
    if (process.platform !== "win32") throw error;
  } finally {
    await handle?.close();
  }
}

export async function readDisabledPlugins(home: string): Promise<Set<string>> {
  const directory = await stateDirectory(home, false);
  if (!directory) return new Set();
  const disabled = new Set<string>();
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const match = /^disabled-([a-f0-9]{64})\.json$/.exec(entry.name);
    if (!match) continue;
    const path = join(directory, entry.name);
    const info = await lstat(path);
    if (!info.isFile()) throw new Error("Expected a disabled plugin marker to be a regular file.");
    let name: unknown;
    try {
      name = JSON.parse(await readFile(path, "utf8"));
    } catch {
      throw new Error(`Invalid disabled plugin marker ${JSON.stringify(entry.name)}.`);
    }
    if (typeof name !== "string") throw new Error(`Invalid disabled plugin marker ${JSON.stringify(entry.name)}.`);
    pluginDataDir(home, name);
    if (markerPath(directory, name) !== path) {
      throw new Error(`Disabled plugin marker hash does not match ${JSON.stringify(name)}.`);
    }
    disabled.add(name);
  }
  return disabled;
}

export async function setPluginDisabled(home: string, name: string, disabled: boolean): Promise<void> {
  pluginDataDir(home, name);
  if (typeof disabled !== "boolean") throw new Error("Plugin disabled state must be a boolean.");
  const directory = await stateDirectory(home, true);
  if (!directory) throw new Error("Cannot create the plugin state directory.");
  const path = markerPath(directory, name);
  if (!disabled) {
    if (await readMarker(path, name)) {
      await unlink(path);
      await syncDirectory(directory);
    }
    return;
  }
  if (await readMarker(path, name)) return;

  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(name), "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close();
    await unlink(temporary).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" &&
        (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    if (!(await readMarker(path, name))) throw error;
  }
  await syncDirectory(directory);
}
