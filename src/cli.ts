import { lstat, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { findConfigSlice, readConfig } from "./config";
import { editConfig } from "./config-edit";
import { errorMessage, terminalLine } from "./errors";
import { resolveHome } from "./home";
import { listPluginFolders, readPluginManifest } from "./manifest";
import { installPlugin, parsePluginSource } from "./plugin-install";
import { formatGitProgress } from "./git-progress";
import { withProgress } from "./spinner";
import { createUi } from "./ui";
import type { Ui } from "./ui";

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

function styledUsage(ui: Ui): string {
  if (!ui.color) return usage;
  return usage.split("\n").map((line) => {
    if (line === "Usage") return ui.pc.bold(line);
    return line.replace(/\[[^\]]+\]|<[^>]+>|[^\s]+|\s+/g, (part) => {
      if (/^\s+$/.test(part)) return part;
      return part.startsWith("[") || part.startsWith("<") ? ui.pc.dim(part) : ui.pc.bold(part);
    });
  }).join("\n");
}

function pluginListLine(ui: Ui, folder: string, status: string): string {
  const safeFolder = terminalLine(JSON.stringify(folder));
  const safeStatus = terminalLine(status);
  if (!ui.color) return `${safeFolder} ${safeStatus}`;
  if (safeStatus === "ok") return `${ui.pc.bold(safeFolder)} ${ui.pc.green("ok")}`;
  const rejected = "rejected.";
  return `${ui.pc.bold(safeFolder)} ${ui.pc.red(rejected)}${safeStatus.slice(rejected.length)}`;
}

export async function runCli(
  args: string[],
  io: { out(line: string): void; err(line: string): void },
  options?: { home?: string; stallMs?: number; spinnerDelayMs?: number; ui?: Ui },
): Promise<number> {
  const ui = options?.ui ?? createUi();
  const [command, second, third, key, value] = args;
  const count = args.length;
  if (command === "--help" && count === 1) {
    io.out(styledUsage(ui));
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
    const message = styledUsage(ui);
    io.err(ui.color ? ui.pc.red(message) : message);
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
        io.out(ui.color ? `${ui.pc.green("ok.")} ${schemaNotice}` : `ok. ${schemaNotice}`);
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
      const repoName = basename(repo).replace(/\.git$/, "");
      const name = await withProgress(ui, `Installing ${repoName}`, (update) => installPlugin(home, repo, {
        ...(options?.stallMs === undefined ? {} : { stallMs: options.stallMs }),
        onProgress: (event) => update(formatGitProgress(event)),
      }), options?.spinnerDelayMs);
      const line = terminalLine(`Installed plugin ${JSON.stringify(name)}.`);
      io.out(ui.color ? ui.pc.green(line) : line);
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
        io.out(pluginListLine(ui, folder, status));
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
    const displayMessage = install || edit ? terminalLine(message) : message;
    io.err(ui.color ? ui.pc.red(terminalLine(displayMessage)) : displayMessage);
    if (validate) io.err(ui.color ? ui.pc.red(schemaNotice) : schemaNotice);
    return 1;
  }
}
