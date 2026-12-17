import { lstat, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { configSlice, findConfigSlice, readConfig } from "./config";
import { editConfig } from "./config-edit";
import { startCore } from "./core";
import { errorMessage, terminalLine } from "./errors";
import { resolveHome } from "./home";
import { listPluginFolders, readPluginManifest } from "./manifest";
import { openPermissionsStore, ROOT_USER_ID } from "./permissions-store";
import { installPlugin } from "./plugin-install";
import { installArgs, installHelp, InstallCancelled, InstallUsageError } from "./plugin-install-args";
import { formatGitProgress } from "./git-progress";
import { runtimeCommand } from "./runtime";
import { serviceCommand } from "./service";
import { validateJsonSchema } from "./schema";
import { withProgress } from "./spinner";
import { updateRepositories } from "./update";
import { createUi } from "./ui";
import type { Ui } from "./ui";

const usage = `Usage
  windline home
  windline update
  windline runtime [start|stop|restart]
  windline service <install|uninstall|start|stop|restart>
  windline user create <id>
  windline user list
  windline user info <id>
  windline user delete <id>
  windline user revoke <id> <provider> [external-id]
  windline config path
  windline config show [plugin]
  windline config validate
  windline config set <plugin> <key> <value>
  windline config unset <plugin> <key>
  windline plugin list
  windline plugin install
  windline plugin install --git <remote>
  windline plugin install --local <dir> (--copy | --symlink)
  windline plugin install <source>
  windline plugin run <plugin> [args...]
  windline plugin <plugin> [args...]
  windline schema [plugin]
  windline --help`;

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

async function resolvePluginCommand(home: string, identifier: string): Promise<string> {
  const matches: string[] = [];
  for (const folder of await listPluginFolders(home)) {
    let shortname: string | undefined;
    try {
      const { manifest } = await readPluginManifest(home, folder);
      if ("shortname" in manifest && typeof manifest.shortname === "string") {
        shortname = manifest.shortname;
      }
    } catch {
      // The folder still reserves its canonical identifier if its manifest is invalid.
    }
    if (folder === identifier || shortname === identifier) matches.push(folder);
  }

  if (matches.length > 1) {
    const candidates = matches.map((name) => JSON.stringify(name)).join(", ");
    throw new Error(
      `Plugin identifier ${JSON.stringify(identifier)} is ambiguous.` +
      ` It matches ${candidates}.` +
      ` Use "windline plugin run <canonical-name>" to select one explicitly.`,
    );
  }
  return matches[0] ?? identifier;
}

async function checkHome(home: string) {
  const directory = await stat(home).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      throw new Error(`Windline home does not exist at ${JSON.stringify(home)}.`);
    }
    throw error;
  });
  if (!directory.isDirectory()) throw new Error(`Windline home at ${JSON.stringify(home)} must be a directory.`);
}

// Local administration must also work when a provider is missing or cannot start.
function userCommand(home: string, args: string[], out: (line: string) => void): void {
  const [, action, id, provider, externalId] = args;
  const store = openPermissionsStore(home);
  try {
    if (action === "list") {
      for (const user of store.listUsers()) out(user.id);
      return;
    }
    if (action === "create") {
      store.createUser(id);
      out(`Created user ${JSON.stringify(id)}.`);
      return;
    }
    const user = store.getUser(id);
    if (!user) throw new Error(`User ${JSON.stringify(id)} does not exist.`);
    if (action === "delete") {
      if (!store.deleteUser(id)) throw new Error(`User ${JSON.stringify(id)} does not exist.`);
      out(`Deleted user ${JSON.stringify(id)}.`);
    } else if (action === "revoke") {
      const count = store.revokeProviderTokens(id, provider, externalId, Date.now());
      out(`Revoked ${count} ${count === 1 ? "token" : "tokens"}.`);
    } else {
      out(JSON.stringify({
        ...user,
        groups: store.getUserGroups(id),
        authAttachments: store.listAuthAttachments(id),
        effectivePermissions: id === ROOT_USER_ID ? { allow: ["*"], deny: [] } : store.getEffectiveLists(id),
      }, null, 2));
    }
  } finally {
    store.close();
  }
}

export async function runCli(
  args: string[],
  io: { out(line: string): void; err(line: string): void },
  options?: { home?: string; interactive?: boolean; stallMs?: number; spinnerDelayMs?: number; ui?: Ui },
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
  const install = command === "plugin" && second === "install";
  const pluginRun = command === "plugin" && second === "run" && third !== undefined && count >= 3;
  const pluginList = command === "plugin" && second === "list" && count === 2;
  const pluginVerb = command === "plugin" && (second === "list" || second === "install" || second === "run");
  const pluginCommand = command === "plugin" && second !== undefined && !pluginVerb;
  const update = command === "update" && count === 1;
  const lifecycle = second === "start" || second === "stop" || second === "restart";
  const runtimeHome = command === "runtime" && second === "start" && third === "--home" && count === 4 && key !== "";
  const runtime = command === "runtime" && (count === 1 || (lifecycle && count === 2) || runtimeHome);
  const service = command === "service" && count === 2 && (lifecycle || second === "install" || second === "uninstall");
  const user = command === "user" && (
    (second === "list" && count === 2) ||
    (["create", "info", "delete"].includes(second) && count === 3) ||
    (second === "revoke" && (count === 4 || count === 5))
  );
  const valid = user || update || runtime || service || validate || edit || install || pluginRun || pluginCommand ||
    (command === "home" && count === 1) ||
    (command === "config" && second === "path" && count === 2) ||
    (command === "config" && second === "show" && (count === 2 || count === 3)) ||
    pluginList ||
    (command === "schema" && (count === 1 || count === 2));
  if (!valid) {
    const message = styledUsage(ui);
    io.err(ui.color ? ui.pc.red(message) : message);
    return 2;
  }

  try {
    const request = install ? await installArgs(args.slice(2), options?.interactive ?? false) : undefined;
    if (install && !request) {
      io.out(installHelp);
      return 0;
    }
    const home = resolveHome({ home: runtimeHome ? key : request?.home ?? options?.home });
    if (!service || second === "install") await checkHome(home);

    if (user) {
      userCommand(home, args, (line) => io.out(line));
      return 0;
    }
    if (runtime) {
      await runtimeCommand(home, lifecycle ? second : "start", io);
      return 0;
    }
    if (service) {
      serviceCommand(second, home);
      const status = { install: "installed", uninstall: "uninstalled", start: "started", stop: "stopped", restart: "restarted" };
      io.out(ui.pc.green(`Windline service ${status[second]}.`));
      return 0;
    }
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
        const parsed = await readConfig(home);
        const pluginsDir = join(home, "plugins");
        const pluginsStat = await lstat(pluginsDir).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (pluginsStat) {
          if (!pluginsStat.isDirectory()) throw new Error("Expected plugins/ to be a directory.");
          const folders = await listPluginFolders(home);
          for (const folder of folders) {
            const plugin = await readPluginManifest(home, folder).catch(() => undefined);
            if (!plugin?.manifest.config) continue;
            const slice = configSlice(parsed, plugin.manifest.name);
            const result = validateJsonSchema(plugin.manifest.config, slice);
            if (!result.valid) {
              throw new Error(
                `Invalid config for plugin ${JSON.stringify(plugin.manifest.name)}. ${result.message ?? "Validation failed."}`,
              );
            }
          }
        }
        io.out(ui.color ? ui.pc.green("ok.") : "ok.");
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
    if (update) return await updateRepositories(home, ui, line => io.out(line), options?.stallMs);
    if (pluginRun || pluginCommand) {
      const pluginName = pluginRun ? third! : await resolvePluginCommand(home, second!);
      const pluginArgs = args.slice(pluginRun ? 3 : 2);
      const core = await startCore({ home, log: (line) => io.err(terminalLine(line)) });
      try {
        return await core.runPlugin(pluginName, pluginArgs);
      } finally {
        await core.stop();
      }
    }
    if (request) {
      const repoName = basename(request.source.value).replace(/\.git$/, "");
      const name = await withProgress(ui, `Installing ${repoName}`, (update) => installPlugin(home, request.source, {
        ...(options?.stallMs === undefined ? {} : { stallMs: options.stallMs }),
        onStatus: update,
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
    const sanitize = user || install || edit || pluginRun || pluginCommand || update || runtime || service;
    const displayMessage = sanitize ? terminalLine(message) : message;
    io.err(ui.color ? ui.pc.red(terminalLine(displayMessage)) : displayMessage);
    if (error instanceof InstallUsageError) {
      io.err(installHelp);
      return 2;
    }
    return error instanceof InstallCancelled ? 130 : 1;
  }
}
