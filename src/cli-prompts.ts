import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Option } from "@clack/prompts";
import { commands, type Field } from "./cli-help";
import { findConfigSlice, readConfig } from "./config";
import { parseConfigPath } from "./config-path";
import { terminalLine } from "./errors";
import { listPluginFolders, readPluginManifest } from "./manifest";
import { isValidPermissionNode } from "./permissions-match";
import { coreDbPath, openPermissionsStore, ROOT_USER_ID } from "./permissions-store";

export interface Prompts {
  select(message: string, options: Option<string>[], searchable?: boolean): Promise<string>;
  text(message: string, placeholder: string | undefined, validate?: (input: string) => string | undefined): Promise<string>;
  confirm(message: string): Promise<boolean>;
}

export class PromptCancelled extends Error {}

function answer<T extends string | boolean>(value: T | symbol): T {
  if (typeof value === "symbol") throw new PromptCancelled("Cancelled.");
  return value;
}

const terminal: Prompts = {
  async select(message, options, searchable) {
    const clack = await import("@clack/prompts");
    if (searchable && options.length > 8) {
      return answer<string>(await clack.autocomplete({ message, options, placeholder: "Type to filter", maxItems: 8 }));
    }
    // On narrow terminals Clack shows just the highlighted item's hint.
    if (!searchable && process.stdout.columns >= 70) {
      options = options.map(option => option.hint
        ? { value: option.value, label: option.value.padEnd(13) + option.hint }
        : option);
    }
    return answer<string>(await clack.select({ message, options }));
  },
  async text(message, placeholder, validate) {
    const clack = await import("@clack/prompts");
    const check = (value?: string) => value?.trim() ? validate?.(value.trim()) : "Enter a value.";
    const input = placeholder !== undefined
      ? await clack.text({ message, placeholder, validate: check })
      : await clack.password({ message, validate: check });
    return answer<string>(input).trim();
  },
  async confirm(message) {
    const clack = await import("@clack/prompts");
    return answer<boolean>(await clack.confirm({ message, initialValue: false }));
  },
};

async function choose(prompts: Prompts, label: string, values: string[], empty: string) {
  if (!values.length) throw new Error(empty);
  return prompts.select(label, values.map(value => ({ value, label: terminalLine(value) })), true);
}

function accountChoices(home: string, field: Field, [command, action, id]: string[]) {
  // Browsing a fresh home should not create the permissions database.
  const exists = lstatSync(coreDbPath(home), { throwIfNoEntry: false });
  const store = exists ? openPermissionsStore(home) : undefined;
  try {
    if (field === "group-id") return store?.listGroups().map(group => group.id) ?? [];
    if (field === "provider") {
      return [...new Set(store?.listAuthAttachments(id).map(link => link.provider))];
    }
    if (command === "group" && action === "remove") return store?.getGroupMembers(id) ?? [];
    const users = store?.listUsers().map(user => user.id) ?? [ROOT_USER_ID];
    if (action === "delete" || (command === "permission" && action !== "check" && action !== "list")) {
      return users.filter(user => user !== ROOT_USER_ID);
    }
    return users;
  } finally {
    store?.close();
  }
}

async function configField(prompts: Prompts, home: string, field: Field, [, action, plugin]: string[]) {
  if (field === "value") {
    return prompts.text('TOML value (hidden, e.g. true, 42 or "text")', undefined, input => {
      try {
        Bun.TOML.parse("value = " + input);
      } catch {
        return 'Enter a TOML value. Put quotes around strings.';
      }
    });
  }
  const label = field === "plugin" ? "Plugin" : "Config key";
  const file = lstatSync(join(home, "config.toml"), { throwIfNoEntry: false });
  if (file && !file.isFile()) throw new Error("Expected config.toml to be a regular file.");
  const config = file ? await readConfig(home) : {};
  const slice = field === "key" ? findConfigSlice(config, plugin) : undefined;
  const keys = field === "plugin"
    ? Object.keys(config).filter(key => findConfigSlice(config, key))
    : Object.keys(slice ?? {});
  const bare = (key: string) => /^[A-Za-z0-9_-]+$/.test(key);
  const choices = keys.filter(bare);
  if (action === "unset" && !choices.some(key => typeof slice?.[key] === "object")) {
    return choose(prompts, label, choices, "No matching config keys. Try windline config show.");
  }
  if (choices.length) {
    const selected = await prompts.select(label, [
      ...choices.map(value => ({ value })), { value: "", label: field === "key" ? "Enter a key path" : "Enter a new name" },
    ], true);
    if (selected) return selected;
  }
  if (field === "plugin") return prompts.text(label, "agent",
    value => bare(value) ? undefined : "Use letters, digits, underscores or hyphens.");
  return prompts.text(label, "routes[0].mode", value => {
    try { parseConfigPath(value); }
    catch { return "Enter a key or path such as routes[0].mode."; }
  });
}

async function promptField(prompts: Prompts, home: string, field: Field, args: string[]): Promise<string[]> {
  const [command, action] = args;
  if (command === "config") return [await configField(prompts, home, field, args)];
  if (field === "plugin") {
    if (!lstatSync(join(home, "plugins")).isDirectory()) throw new Error("Expected plugins/ to be a directory.");
    const plugins: string[] = [];
    for (const folder of await listPluginFolders(home)) {
      if (action !== "enable" && action !== "disable" && action !== "reload" &&
          !await readPluginManifest(home, folder).catch(() => undefined)) continue;
      plugins.push(folder);
    }
    const label = action === "enable" || action === "disable" || action === "reload"
      ? "Plugin" : "Run a plugin as root";
    const empty = action === "enable" || action === "disable" || action === "reload"
      ? "No plugins installed. Try windline plugin install."
      : "No valid plugins. Try windline plugin install.";
    return [await choose(prompts, label, plugins, empty)];
  }
  if (field === "principal") return [await prompts.text("Principal", "plugin:windline-agent")];
  if (field === "node") {
    const single = action === "check";
    const nodes = await prompts.text(single ? "Permission node" : "Permission nodes (space-separated)",
      single ? "agent.projects.read" : "agent.projects.read inference.models.read", input =>
        (single ? [input] : input.split(/\s+/)).every(isValidPermissionNode) ? undefined : "Enter valid permission nodes.");
    return nodes.split(/\s+/);
  }
  const group = field === "group-id";
  if (action === "create") {
    return [await prompts.text(group ? "New group ID" : "New user ID", group ? "editors" : "asher")];
  }
  const choices = accountChoices(home, field, args);
  if (field === "provider" && !choices.length) return [await prompts.text("Sign-in provider", "windline-local")];
  const label = group ? "Group" : field === "provider" ? "Sign-in provider" : "User";
  const empty = group ? "No groups yet. Try windline group create."
    : action === "remove" ? "This group has no members." : "No eligible users. Try windline user create.";
  return [await choose(prompts, label, choices, empty)];
}

async function menu(prompts: Prompts, name?: string): Promise<string[] | undefined> {
  while (true) {
    name ??= await prompts.select("Windline", [
      ...commands.map(({ name, hint }) => ({ value: name, hint })),
      { value: "exit", label: "Exit" },
    ]);
    if (name === "exit") return;
    const command = commands.find(c => c.name === name);
    if (!command?.actions) return [name];
    const action = await prompts.select(`windline ${name}`, [
      ...command.actions.map(({ name, hint }) => ({ value: name, hint })),
      { value: "back", label: "Back to commands" },
    ]);
    if (action !== "back") return [name, action];
    name = undefined;
  }
}

export async function completeCommand(input: string[], home: string, prompts = terminal): Promise<string[] | undefined> {
  // Bare runtime already means start. Other command groups need an action.
  const browse = !input.length || (input.length === 1 && input[0] !== "runtime" &&
    commands.some(c => c.name === input[0] && c.actions));
  const args = browse ? await menu(prompts, input[0]) : input;
  if (!args) return;
  const command = commands.find(c => c.name === args[0]);
  const action = command?.actions?.find(a => a.name === args[1]);
  const missing = action?.fields?.slice(args.length - 2) ?? [];
  if (!browse && !missing.length) return input;
  const completed = [...args];
  for (const field of missing) completed.push(...await promptField(prompts, home, field, completed));

  const [name, verb, target, value] = completed;
  let confirmation: string | undefined;
  if (verb === "delete") confirmation = `Permanently delete ${name} "${target}"?`;
  if (verb === "unset") confirmation = `Remove ${target}.${value} from config.toml?`;
  if (verb === "detach") confirmation = `Detach "${target}"?`;
  if (name === "user" && verb === "revoke") confirmation = `Sign out "${target}" from all identities on "${value}"?`;
  if (verb === "uninstall") confirmation = "Stop and uninstall the Windline service?";
  if (name === "update") confirmation = "Stash local changes and update Core and plugins?";
  if (confirmation && !await prompts.confirm(terminalLine(confirmation))) return;
  return completed;
}
