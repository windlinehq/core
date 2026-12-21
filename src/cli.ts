import { lstat, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { CliPrompts } from "@windline/sdk";
import { parseAdminCommand } from "./admin-cli";
import { commandHelp, commands, helpTopic } from "./cli-help";
import { completeCommand, PromptCancelled, type Prompts } from "./cli-prompts";
import { configSlice, findConfigSlice, readConfig } from "./config";
import { editConfig } from "./config-edit";
import { startCore } from "./core";
import { errorMessage, terminalLine } from "./errors";
import { resolveHome } from "./home";
import { listPluginFolders, readPluginManifest } from "./manifest";
import { openPermissionsStore } from "./permissions-store";
import { createPluginCliHost, renderPluginOverview } from "./plugin-cli";
import { installPlugin } from "./plugin-install";
import { installArgs, installHelp, InstallCancelled, InstallUsageError } from "./plugin-install-args";
import { readDisabledPlugins, setPluginDisabled } from "./plugin-state";
import { formatGitProgress } from "./git-progress";
import { requestPluginAction, runtimeCommand } from "./runtime";
import { checkScopeCardinality } from "./scopes";
import { serviceCommand, serviceLogs } from "./service";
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
  windline service logs [--watch]
  windline user create <id>
  windline user list
  windline user info <id>
  windline user delete <id>
  windline user revoke <id> <provider> [external-id]
  windline permission grant <user-id> <node> [node...]
  windline permission <revoke|deny|undeny> <user-id> <node> [node...]
  windline permission list <user-id>
  windline permission check <user-id> <node>
  windline group <create|info|delete> <group-id>
  windline group list
  windline group <add|remove> <group-id> <user-id>
  windline group <grant|revoke|deny|undeny> <group-id> <node> [node...]
  windline principal attach <principal> <user-id>
  windline principal <resolve|detach> <principal>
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
  windline plugin <enable|disable|reload> <name-or-shortname>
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
  if (safeStatus === "disabled") return `${ui.pc.bold(safeFolder)} ${ui.pc.yellow("disabled")}`;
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

async function resolveInstalledPlugin(home: string, identifier: string): Promise<string> {
  const folders = await listPluginFolders(home);
  if (folders.includes(identifier)) return identifier;
  const matches: string[] = [];
  for (const folder of folders) {
    let shortname: string | undefined;
    try {
      const { manifest } = await readPluginManifest(home, folder);
      if ("shortname" in manifest && typeof manifest.shortname === "string") shortname = manifest.shortname;
    } catch {
      // An invalid manifest still reserves its canonical folder name.
    }
    if (shortname === identifier) matches.push(folder);
  }

  if (matches.length > 1) {
    const candidates = matches.map((name) => JSON.stringify(name)).join(", ");
    throw new Error(`Plugin identifier ${JSON.stringify(identifier)} is ambiguous. It matches ${candidates}.`);
  }
  if (!matches.length) throw new Error(`Unknown installed plugin ${JSON.stringify(identifier)}.`);
  return matches[0]!;
}

async function checkOfflineEnable(home: string, name: string) {
  const disabled = await readDisabledPlugins(home);
  const manifests = [(await readPluginManifest(home, name)).manifest];
  for (const folder of await listPluginFolders(home)) {
    if (folder === name || disabled.has(folder)) continue;
    // Startup rejects an invalid manifest individually before checking for conflicts.
    const plugin = await readPluginManifest(home, folder).catch(() => undefined);
    if (plugin) manifests.push(plugin.manifest);
  }
  checkScopeCardinality(manifests);
}

function quotePluginArgument(name: string): string {
  if (/^[A-Za-z0-9_.-]+$/.test(name)) return name;
  if (process.platform === "win32") return `'${name.replaceAll("'", "''")}'`;
  return `'${name.replaceAll("'", "'\\''")}'`;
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

export async function runCli(
  args: string[],
  io: { out(line: string): void; err(line: string): void },
  options?: {
    home?: string;
    interactive?: boolean;
    prompts?: Prompts;
    pluginPrompts?: CliPrompts;
    onCommand?(args: readonly string[]): void;
    stallMs?: number;
    spinnerDelayMs?: number;
    ui?: Ui;
  },
): Promise<number> {
  const ui = options?.ui ?? createUi();
  const topic = helpTopic(args);
  if (topic) {
    const help = !topic.length && !options?.interactive ? styledUsage(ui) : commandHelp(ui, topic);
    if (help) {
      io.out(help);
      return 0;
    }
    io.err(ui.pc.red("Unknown help topic. Try windline --help."));
    return 2;
  }
  const supplied = args.length;
  if (options?.interactive) {
    try {
      const completed = await completeCommand(args, resolveHome(options), options.prompts);
      if (!completed) return 0;
      args = completed;
    } catch (error) {
      if (error instanceof PromptCancelled) {
        io.err(ui.pc.dim(error.message));
        return 130;
      }
      io.err(ui.pc.red(terminalLine(errorMessage(error))));
      return 1;
    }
  }
  options?.onCommand?.(args);
  const [command, second, third, key, value] = args;
  const count = args.length;

  const validate = command === "config" && second === "validate" && count === 2;
  const edit = command === "config" && (
    (second === "set" && count === 5) || (second === "unset" && count === 4)
  );
  const install = command === "plugin" && second === "install";
  const pluginRun = command === "plugin" && second === "run" && third !== undefined && count >= 3;
  const pluginList = command === "plugin" && second === "list" && count === 2;
  const pluginAction = command === "plugin" && (second === "enable" || second === "disable" || second === "reload") &&
    third !== undefined && count === 3;
  const pluginVerb = command === "plugin" && (second === "list" || second === "install" || second === "run" ||
    second === "enable" || second === "disable" || second === "reload");
  const pluginCommand = command === "plugin" && second !== undefined && !pluginVerb;
  const update = command === "update" && count === 1;
  const lifecycle = second === "start" || second === "stop" || second === "restart";
  const runtimeHome = command === "runtime" && second === "start" && third === "--home" && count === 4 && key !== "";
  const runtime = command === "runtime" && (count === 1 || (lifecycle && count === 2) || runtimeHome);
  const service = command === "service" && count === 2 && (lifecycle || second === "install" || second === "uninstall");
  const logs = command === "service" && second === "logs" && (count === 2 || (count === 3 && third === "--watch"));
  const admin = parseAdminCommand(args);
  const valid = admin || update || runtime || service || logs || validate || edit || install || pluginRun || pluginAction || pluginCommand ||
    (command === "home" && count === 1) ||
    (command === "config" && second === "path" && count === 2) ||
    (command === "config" && second === "show" && (count === 2 || count === 3)) ||
    pluginList ||
    (command === "schema" && (count === 1 || count === 2));
  if (!valid) {
    if (options?.interactive) {
      const known = commands.find(c => c.name === command);
      const action = known?.actions?.find(a => a.name === second);
      const message = !known ? `Unknown command "${command}".`
        : known.actions && !action ? `Unknown ${command} action "${second}".` : "Check the arguments for this command.";
      io.err(ui.pc.red(terminalLine(message)));
      io.err(commandHelp(ui, args.slice(0, action ? 2 : known ? 1 : 0))!);
    } else {
      io.err(ui.pc.red(styledUsage(ui)));
    }
    return 2;
  }

  try {
    if (logs) return await serviceLogs(third === "--watch", io);
    const request = install ? await installArgs(args.slice(2), options?.interactive ?? false) : undefined;
    if (install && !request) {
      io.out(installHelp);
      return 0;
    }
    const home = resolveHome({ home: runtimeHome ? key : request?.home ?? options?.home });
    if (!service || second === "install") await checkHome(home);

    // Local administration must also work when a provider is missing or cannot start.
    if (admin) {
      const store = openPermissionsStore(home);
      try {
        let printed = false;
        const code = admin(store, line => {
          printed = true;
          if (!options?.interactive || second === "info" || second === "list" || second === "resolve") io.out(line);
          else io.out(line === "denied" ? ui.pc.red(line) : ui.pc.green(line));
        }, line => io.err(options?.interactive ? ui.pc.yellow(line) : line));
        if (options?.interactive && !printed && command === "group" && second === "list") {
          io.out("No groups yet. Try " + ui.pc.cyan("windline group create") + ".");
        }
        return code ?? 0;
      } finally {
        store.close();
      }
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
        if (count > supplied) io.out(ui.pc.green(`${value === undefined ? "Removed" : "Saved"} ${third}.${key}.`));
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
    if (pluginAction) {
      const pluginName = await resolveInstalledPlugin(home, third!);
      const action = second as "enable" | "disable" | "reload";
      const succeeded = await requestPluginAction(home, action, pluginName);
      if (succeeded) {
        io.out(ui.pc.green(`Plugin ${JSON.stringify(pluginName)} ${action === "reload" ? "reloaded" : `${action}d`}.`));
        return 0;
      }
      if (action === "reload") {
        throw new Error(`Windline runtime is stopped. Start it with "windline runtime" before reloading plugin ${JSON.stringify(pluginName)}.`);
      }
      if (action === "enable") await checkOfflineEnable(home, pluginName);
      await setPluginDisabled(home, pluginName, action === "disable");
      io.out(ui.pc.green(`Plugin ${JSON.stringify(pluginName)} ${action}d. Windline runtime is stopped; the change applies on next start.`));
      return 0;
    }
    if (pluginRun || pluginCommand) {
      const pluginName = pluginRun ? third! : await resolvePluginCommand(home, second!);
      const pluginArgs = args.slice(pluginRun ? 3 : 2);
      const cliHost = createPluginCliHost({
        interactive: Boolean(options?.interactive),
        ui,
        io,
        ...(options?.pluginPrompts ? { prompts: options.pluginPrompts } : {}),
      });
      const core = await startCore({ home, log: (line) => io.err(terminalLine(line)), cliInvocation: true });
      try {
        const wantsHelp =
          (pluginArgs.length === 1 && (pluginArgs[0] === "--help" || pluginArgs[0] === "-h" || pluginArgs[0] === "help")) ||
          (pluginArgs.length === 0 && Boolean(options?.interactive));
        const overview = wantsHelp ? await core.describePluginOverview(pluginName) : undefined;
        if (overview) {
          io.out(renderPluginOverview(ui, overview));
          return 0;
        }
        return await core.runPlugin(pluginName, pluginArgs, cliHost);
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
      try {
        const loaded = await requestPluginAction(home, "load", name);
        if (loaded) {
          const loadedLine = terminalLine(`Installed and loaded plugin ${JSON.stringify(name)}.`);
          io.out(ui.color ? ui.pc.green(loadedLine) : loadedLine);
        } else {
          io.out(ui.color ? ui.pc.green(line) : line);
        }
      } catch (error) {
        io.out(ui.color ? ui.pc.green(line) : line);
        const disabled = await readDisabledPlugins(home).then(names => names.has(name), () => false);
        const recovery = disabled
          ? `The plugin is disabled. Resolve the conflict, then run "windline plugin enable ${quotePluginArgument(name)}".`
          : `Retry with "windline plugin reload ${quotePluginArgument(name)}" or "windline runtime restart".`;
        const message = terminalLine(
          `Plugin ${JSON.stringify(name)} was installed, but runtime activation failed: ${errorMessage(error)} ${recovery}`,
        );
        io.err(ui.color ? ui.pc.red(message) : message);
        return 1;
      }
      return 0;
    }
    const folders = await listPluginFolders(home);
    if (command === "plugin") {
      const disabled = await readDisabledPlugins(home);
      if (options?.interactive && !folders.length) io.out("No plugins installed. Try " + ui.pc.cyan("windline plugin install") + ".");
      for (const folder of folders) {
        let status = "ok";
        try {
          await readPluginManifest(home, folder);
          if (disabled.has(folder)) status = "disabled";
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
    if (error instanceof PromptCancelled) {
      io.err(ui.pc.dim(terminalLine(error.message)));
      return 130;
    }
    const message = errorMessage(error);
    const sanitize = admin || install || edit || pluginRun || pluginAction || pluginCommand || update || runtime || service || logs;
    const displayMessage = sanitize ? terminalLine(message) : message;
    io.err(ui.color ? ui.pc.red(terminalLine(displayMessage)) : displayMessage);
    if (error instanceof InstallUsageError) {
      io.err(installHelp);
      return 2;
    }
    return error instanceof InstallCancelled ? 130 : 1;
  }
}
