import { installHelp } from "./plugin-install-args";
import type { Ui } from "./ui";

export type Field = "id" | "user-id" | "group-id" | "provider" | "principal" | "node" | "plugin" | "key" | "value";

interface Action {
  name: string;
  hint: string;
  fields?: Field[];
  optional?: string;
}

interface Command {
  name: string;
  hint: string;
  actions?: Action[];
  optional?: string;
  tip?: string;
}

function rules(target: "user-id" | "group-id"): Action[] {
  return [
    ["grant", "Allow access"],
    ["revoke", "Remove an allow rule"],
    ["deny", "Block access, overriding grants"],
    ["undeny", "Remove a deny rule"],
  ].map(([name, hint]) => ({ name, hint, fields: [target, "node"], optional: "[node...]" }));
}

// Help and the interactive menus use the same actions and positional arguments.
export const sections: { title: string; commands: Command[] }[] = [
  { title: "Plugins & configuration", commands: [
    { name: "plugin", hint: "List, install, control or run plugins", actions: [
      { name: "list", hint: "Check installed, disabled and rejected plugins" },
      { name: "install", hint: "Install from Git or a local folder", optional: "[options]" },
      { name: "run", hint: "Run a plugin as root", fields: ["plugin"], optional: "[args...]" },
      { name: "enable", hint: "Enable a plugin, now or on next start", fields: ["plugin"] },
      { name: "disable", hint: "Disable a plugin, now or on next start", fields: ["plugin"] },
      { name: "reload", hint: "Reload a plugin in the running runtime", fields: ["plugin"] },
    ], tip: "Run windline plugin <name-or-shortname> --help for commands.\nFor guided setup, try windline plugin <name-or-shortname> setup if listed." },
    { name: "config", hint: "View, edit or validate config.toml", actions: [
      { name: "show", hint: "Print the file or one plugin table", optional: "[plugin]" },
      { name: "validate", hint: "Check syntax and plugin schemas" },
      { name: "path", hint: "Print the config file path" },
      { name: "set", hint: "Write a TOML value", fields: ["plugin", "key", "value"] },
      { name: "unset", hint: "Remove a setting", fields: ["plugin", "key"] },
    ], tip: "Try windline config set agent enabled true" },
    { name: "schema", hint: "Print plugin configuration schemas", optional: "[plugin]" },
  ] },
  { title: "Runtime & maintenance", commands: [
    { name: "runtime", hint: "Run Windline in this terminal", actions: [
      { name: "start", hint: "Start in the foreground", optional: "[--home <dir>]" },
      { name: "stop", hint: "Stop the foreground runtime" },
      { name: "restart", hint: "Stop and start in this terminal" },
    ], tip: "Running windline runtime starts it immediately. Press Ctrl+C to stop." },
    { name: "service", hint: "Manage the background service and logs", actions: [
      { name: "logs", hint: "Show recent entries on Linux", optional: "[--watch]" },
      { name: "start", hint: "Start the service" },
      { name: "stop", hint: "Stop the service" },
      { name: "restart", hint: "Restart the service" },
      { name: "install", hint: "Register and start the service" },
      { name: "uninstall", hint: "Stop and unregister the service" },
    ] },
    { name: "update", hint: "Stash local changes and update Core and plugins" },
    { name: "home", hint: "Print the active Windline home" },
  ] },
  { title: "Access", commands: [
    { name: "user", hint: "Manage accounts and sign-ins", actions: [
      { name: "list", hint: "List user IDs" },
      { name: "info", hint: "Show groups, sign-ins and access", fields: ["id"] },
      { name: "create", hint: "Create an account", fields: ["id"] },
      { name: "revoke", hint: "Sign out a user", fields: ["id", "provider"], optional: "[external-id]" },
      { name: "delete", hint: "Permanently remove an account", fields: ["id"] },
    ] },
    { name: "group", hint: "Manage membership and group rules", actions: [
      { name: "list", hint: "List group IDs" },
      { name: "info", hint: "Show members and rules", fields: ["group-id"] },
      { name: "create", hint: "Create a group", fields: ["group-id"] },
      { name: "add", hint: "Add a member", fields: ["group-id", "user-id"] },
      { name: "remove", hint: "Remove a member", fields: ["group-id", "user-id"] },
      ...rules("group-id"),
      { name: "delete", hint: "Remove a group and its rules", fields: ["group-id"] },
    ] },
    { name: "permission", hint: "Check access or edit user rules", actions: [
      { name: "list", hint: "Show direct rules", fields: ["user-id"] },
      { name: "check", hint: "Check effective access", fields: ["user-id", "node"] },
      ...rules("user-id"),
    ], tip: "Try windline permission check asher agent.projects.read" },
    { name: "principal", hint: "Link service identities to accounts", actions: [
      { name: "resolve", hint: "Show the linked user ID", fields: ["principal"] },
      { name: "attach", hint: "Link an identity", fields: ["principal", "user-id"] },
      { name: "detach", hint: "Remove a link", fields: ["principal"] },
    ] },
  ] },
];

export const commands = sections.flatMap(section => section.commands);

export function helpTopic(args: string[]): string[] | undefined {
  if (args[0] === "help") return args.slice(1);
  const flag = args.at(-1);
  if (flag !== "-h" && flag !== "--help") return;
  // After a plugin identifier or a positional argument, flags belong to the caller.
  if (args.length <= 2 || (args.length === 3 &&
    commands.find(c => c.name === args[0])?.actions?.some(a => a.name === args[1]))) {
    return args.slice(0, -1);
  }
}

export function commandHelp(ui: Ui, [name, verb, extra]: string[]): string | undefined {
  const { bold, cyan, dim } = ui.pc;
  if (name === undefined) {
    const lines = [bold(cyan("Windline")) + "  " + dim("windline <command> [options]")];
    for (const section of sections) {
      lines.push("", bold(section.title));
      for (const command of section.commands) lines.push(`  ${cyan(command.name.padEnd(13))}${command.hint}`);
    }
    lines.push("", "Run " + bold("windline") + " for the menu or " + bold("windline <command> --help") + " for details.");
    return lines.join("\n");
  }
  const command = commands.find(c => c.name === name);
  const action = command?.actions?.find(a => a.name === verb);
  if (!command || extra !== undefined || (verb !== undefined && !action)) return;
  if (name === "plugin" && verb === "install") return installHelp;
  const prefix = "windline " + name;
  const lines = [bold(cyan(prefix)) + "  " + command.hint, ""];
  for (const item of action ? [action] : command.actions ?? []) {
    const fields = item.fields?.map(field => `<${field}>`) ?? [];
    if (item.optional) fields.push(item.optional);
    lines.push("  " + bold(prefix + " " + item.name) + (fields.length ? " " + dim(fields.join(" ")) : ""),
      "    " + item.hint);
  }
  if (!command.actions) lines.push("  " + bold(prefix) + (command.optional ? " " + dim(command.optional) : ""));
  if (command.tip && !action) lines.push("", dim(command.tip));
  return lines.join("\n");
}
