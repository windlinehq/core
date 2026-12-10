import { lstat, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { findConfigSlice, readConfig } from "./config";
import { editConfig } from "./config-edit";
import { errorMessage } from "./errors";
import { resolveHome } from "./home";
import { listPluginFolders, readPluginManifest } from "./manifest";
import { installPlugin, parsePluginSource } from "./plugin-install";

const usage = `Usage
  windline home
  windline config path
  windline config show [plugin]
  windline config validate
  windline config set <plugin> <key> <value>
  windline config unset <plugin> <key>
  windline plugin list
  windline plugin install <source>
  windline schema [plugin]
  windline --help`;
const schemaNotice = "Config schema validation is unavailable.";

function terminalLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    `\\u{${character.codePointAt(0)!.toString(16)}}`);
}

export async function runCli(
  args: string[],
  io: { out(line: string): void; err(line: string): void },
  options?: { home?: string },
): Promise<number> {
  const [command, second, third, key, value] = args;
  const count = args.length;
  if (command === "--help" && count === 1) {
    io.out(usage);
    return 0;
  }

  const validate = command === "config" && second === "validate" && count === 2;
  const edit = command === "config" && (
    (second === "set" && count === 5) || (second === "unset" && count === 4)
  );
  const install = command === "plugin" && second === "install" && third !== undefined && count === 3;
  const valid = (command === "home" && count === 1) || validate || edit || install ||
    (command === "config" && second === "path" && count === 2) ||
    (command === "config" && second === "show" && (count === 2 || count === 3)) ||
    (command === "plugin" && second === "list" && count === 2) ||
    (command === "schema" && (count === 1 || count === 2));
  if (!valid) {
    io.err(usage);
    return 2;
  }

  try {
    const repo = install ? parsePluginSource(third) : undefined;
    const home = resolveHome(options);
    const directory = await stat(home).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        throw new Error(`Windline home does not exist at ${JSON.stringify(home)}.`);
      }
      throw error;
    });
    if (!directory.isDirectory()) throw new Error(`Windline home at ${JSON.stringify(home)} must be a directory.`);

    if (command === "home") {
      io.out(home);
      return 0;
    }

    if (command === "config") {
      const path = join(home, "config.toml");
      if (second === "path") {
        io.out(path);
        return 0;
      }
      if (edit) {
        editConfig(path, third, key, value);
        return 0;
      }
      if (!(await lstat(path)).isFile()) throw new Error("Expected config.toml to be a regular file.");
      if (validate) {
        await readConfig(home);
        io.out(`ok. ${schemaNotice}`);
      } else if (third === undefined) {
        io.out(await readFile(path, "utf8"));
      } else {
        const slice = findConfigSlice(await readConfig(home), third);
        if (slice === undefined) throw new Error(`No config table for plugin ${JSON.stringify(third)}.`);
        io.out(JSON.stringify(slice, null, 2));
      }
      return 0;
    }

    if (!(await lstat(join(home, "plugins"))).isDirectory()) throw new Error("Expected plugins/ to be a directory.");
    if (repo !== undefined) {
      const name = await installPlugin(home, repo);
      io.out(terminalLine(`Installed plugin ${JSON.stringify(name)}.`));
      return 0;
    }
    const folders = await listPluginFolders(home);
    if (command === "plugin") {
      for (const folder of folders) {
        let status = "ok";
        try {
          await readPluginManifest(home, folder);
        } catch (error) {
          status = `rejected. ${errorMessage(error)}`;
        }
        io.out(terminalLine(`${JSON.stringify(folder)} ${status}`));
      }
    } else if (second !== undefined) {
      if (!folders.includes(second)) throw new Error(`Unknown plugin ${JSON.stringify(second)}.`);
      const { manifest } = await readPluginManifest(home, second);
      if (manifest.config === undefined) {
        throw new Error(`Plugin ${JSON.stringify(second)} has no declared config schema.`);
      }
      io.out(JSON.stringify(manifest.config, null, 2));
    } else {
      const schemas = Object.create(null) as Record<string, object>;
      for (const folder of folders) {
        const plugin = await readPluginManifest(home, folder).catch(() => undefined);
        if (plugin?.manifest.config !== undefined) schemas[folder] = plugin.manifest.config;
      }
      io.out(JSON.stringify(schemas, null, 2));
    }
    return 0;
  } catch (error) {
    const message = errorMessage(error);
    io.err(install || edit ? terminalLine(message) : message);
    if (validate) io.err(schemaNotice);
    return 1;
  }
}
