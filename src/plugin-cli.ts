import type {
  CliChoice,
  CliCommandSpec,
  CliDocSpec,
  CliErrorOptions,
  CliFlagSpec,
  CliIo,
  CliMultiselectOptions,
  CliPasswordOptions,
  CliPrompts,
  CliStdinOptions,
  CliTableOptions,
  CliTextOptions,
  CliTone,
  CliUi,
  PluginCliHost,
} from "@windline/sdk";
import { PromptCancelled } from "./cli-prompts";
import { errorMessage, terminalLine } from "./errors";
import { withProgress } from "./spinner";
import { createUi, type Ui } from "./ui";

export interface PluginCliHostOptions {
  readonly interactive?: boolean;
  readonly ui?: Ui;
  readonly io?: CliIo;
  readonly prompts?: CliPrompts;
}

function defaultIo(): CliIo {
  return {
    out(line: string) {
      console.log(line);
    },
    err(line: string) {
      console.error(line);
    },
  };
}

function unwrapClack<T>(value: T | symbol): T {
  if (typeof value === "symbol") throw new PromptCancelled("Cancelled.");
  return value;
}

function normalizeChoice<T extends string>(choice: CliChoice<T>): { value: T; label: string; hint?: string } {
  const label = terminalLine(choice.label ?? choice.value);
  return choice.hint !== undefined
    ? { value: choice.value, label, hint: terminalLine(choice.hint) }
    : { value: choice.value, label };
}

export const terminalCliPrompts: CliPrompts = Object.freeze({
  async select<T extends string = string>(
    message: string,
    options: readonly CliChoice<T>[],
    searchable?: boolean,
  ): Promise<T> {
    const clack = await import("@clack/prompts");
    let mapped = options.map(normalizeChoice);
    if (searchable && mapped.length > 8) {
      return unwrapClack<T>(await clack.autocomplete({
        message: terminalLine(message),
        options: mapped as unknown as Parameters<typeof clack.autocomplete<T>>[0]["options"],
        placeholder: "Type to filter",
        maxItems: 8,
      }) as T | symbol);
    }
    if (!searchable && (process.stdout.columns ?? 0) >= 70) {
      const width = Math.max(13, ...mapped.map((item) => item.label.length + 2));
      mapped = mapped.map((item) =>
        item.hint
          ? { value: item.value, label: item.label.padEnd(width) + item.hint }
          : item,
      );
    }
    return unwrapClack<T>(await clack.select({
      message: terminalLine(message),
      options: mapped as unknown as Parameters<typeof clack.select<T>>[0]["options"],
    }) as T | symbol);
  },

  async multiselect<T extends string = string>(
    message: string,
    options: readonly CliChoice<T>[],
    optionsConfig?: CliMultiselectOptions<T>,
  ): Promise<T[]> {
    const clack = await import("@clack/prompts");
    const mapped = options.map(normalizeChoice);
    return unwrapClack<T[]>(await clack.multiselect({
      message: terminalLine(message),
      options: mapped as unknown as Parameters<typeof clack.multiselect<T>>[0]["options"],
      required: optionsConfig?.required ?? false,
      ...(optionsConfig?.initialValues ? { initialValues: [...optionsConfig.initialValues] } : {}),
    }) as T[] | symbol);
  },

  async text(message: string, options: CliTextOptions = {}): Promise<string> {
    const clack = await import("@clack/prompts");
    const check = (raw?: string) => {
      const trimmed = (raw ?? "").trim();
      if (!trimmed && !options.allowEmpty) return "Enter a value.";
      return options.validate?.(trimmed);
    };
    const input = await clack.text({
      message: terminalLine(message),
      ...(options.placeholder !== undefined ? { placeholder: options.placeholder } : {}),
      ...(options.initialValue !== undefined ? { initialValue: options.initialValue } : {}),
      ...(options.defaultValue !== undefined ? { defaultValue: options.defaultValue } : {}),
      validate: check,
    });
    return unwrapClack<string>(input as string | symbol).trim();
  },

  async password(message: string, options: CliPasswordOptions = {}): Promise<string> {
    const clack = await import("@clack/prompts");
    const check = (raw?: string) => {
      const value = raw ?? "";
      if (!value) return "Enter a value.";
      return options.validate?.(value);
    };
    const input = await clack.password({
      message: terminalLine(message),
      validate: check,
    });
    return unwrapClack<string>(input as string | symbol);
  },

  async confirm(message: string, initialValue = false): Promise<boolean> {
    const clack = await import("@clack/prompts");
    return unwrapClack<boolean>(await clack.confirm({
      message: terminalLine(message),
      initialValue,
    }) as boolean | symbol);
  },
});

function allCommands(doc: CliDocSpec): CliCommandSpec[] {
  return doc.sections.flatMap((section) => section.commands);
}

export function parsePluginHelpTopic(args: readonly string[], doc: CliDocSpec): string[] | undefined {
  if (!args.length) return undefined;
  if (args[0] === "help") return args.slice(1);
  const stop = args.indexOf("--");
  const active = stop === -1 ? args : args.slice(0, stop);
  const flag = active.at(-1);
  if (flag !== "-h" && flag !== "--help") return undefined;
  const before = active.slice(0, -1);
  if (before.length === 0) return [];
  const commands = allCommands(doc);
  const command = commands.find((item) => item.name === before[0]);
  if (!command) return before;
  if (before.length === 1) return [command.name];
  if (before.length === 2 && command.actions?.some((action) => action.name === before[1])) {
    return [command.name, before[1]!];
  }
  return undefined;
}

function renderFlags(ui: CliUi, flags?: readonly CliFlagSpec[]): string[] {
  if (!flags?.length) return [];
  const width = Math.max(16, ...flags.map((item) => item.flag.length + 2));
  const lines = ["", ui.pc.bold("Options")];
  for (const item of flags) {
    lines.push(`  ${ui.pc.cyan(item.flag.padEnd(width))}${item.hint}`);
  }
  return lines;
}

function renderExamples(ui: CliUi, examples?: readonly string[]): string[] {
  if (!examples?.length) return [];
  const lines = ["", ui.pc.bold("Examples")];
  for (const example of examples) lines.push(`  ${ui.pc.dim(example)}`);
  return lines;
}

export function renderPluginHelp(ui: CliUi, doc: CliDocSpec, topic: readonly string[] = []): string | undefined {
  const { bold, cyan, dim } = ui.pc;
  const [name, verb, extra] = topic;
  const commands = allCommands(doc);

  if (name === undefined) {
    const pad = Math.max(13, ...commands.map((item) => item.name.length + 2));
    const lines = [bold(cyan(doc.title)) + "  " + dim(`${doc.command} <command> [options]`)];
    if (doc.summary) lines.push(dim(doc.summary));
    for (const section of doc.sections) {
      lines.push("", bold(section.title));
      for (const command of section.commands) {
        lines.push(`  ${cyan(command.name.padEnd(pad))}${command.hint}`);
      }
    }
    lines.push(
      "",
      `Run ${bold(doc.command)} for the menu or ${bold(`${doc.command} <command> --help`)} for details.`,
    );
    if (doc.tip) lines.push(dim(doc.tip));
    return lines.join("\n");
  }

  const command = commands.find((item) => item.name === name);
  const action = command?.actions?.find((item) => item.name === verb);
  if (!command || extra !== undefined || (verb !== undefined && !action)) return undefined;

  const prefix = `${doc.command} ${command.name}`;
  const lines = [`${bold(cyan(prefix))}  ${command.hint}`, ""];
  if (command.actions?.length) {
    for (const item of action ? [action] : command.actions) {
      lines.push(
        `  ${bold(`${prefix} ${item.name}`)}${item.args ? ` ${dim(item.args)}` : ""}`,
        `    ${item.hint}`,
      );
    }
    if (action) {
      lines.push(...renderFlags(ui, action.flags));
      lines.push(...renderExamples(ui, action.examples));
      if (action.tip) lines.push("", dim(action.tip));
    } else if (command.tip) {
      lines.push("", dim(command.tip));
    }
  } else {
    lines.push(`  ${bold(prefix)}${command.args ? ` ${dim(command.args)}` : ""}`);
    lines.push(...renderFlags(ui, command.flags));
    lines.push(...renderExamples(ui, command.examples));
    if (command.tip) lines.push("", dim(command.tip));
  }
  return lines.join("\n");
}

export async function browsePluginMenu(
  doc: CliDocSpec,
  prompts: CliPrompts = terminalCliPrompts,
  initialCommand?: string,
): Promise<string[] | undefined> {
  const commands = allCommands(doc);
  let selected = initialCommand;
  while (true) {
    if (selected === undefined) {
      const choice = await prompts.select<string>(doc.title, [
        ...commands.map(({ name, hint }) => ({ value: name, label: name, hint })),
        { value: "__exit__", label: "Exit" },
      ]);
      if (choice === "__exit__") return undefined;
      selected = choice;
    }
    const command = commands.find((item) => item.name === selected);
    if (!command) return [selected];
    if (!command.actions?.length) return [command.name];
    const action = await prompts.select<string>(`${doc.command} ${command.name}`, [
      ...command.actions.map(({ name, hint }) => ({ value: name, label: name, hint })),
      { value: "__back__", label: "Back to commands" },
    ]);
    if (action !== "__back__") return [command.name, action];
    selected = undefined;
  }
}

export function formatCliBadge(ui: CliUi, text: string, tone: CliTone = "neutral"): string {
  const safe = terminalLine(text);
  if (!ui.color) return safe;
  switch (tone) {
    case "success": return ui.pc.green(safe);
    case "warning": return ui.pc.yellow(safe);
    case "danger": return ui.pc.red(safe);
    case "info": return ui.pc.cyan(safe);
    default: return ui.pc.dim(safe);
  }
}

export function formatCliKeyValues(
  ui: CliUi,
  entries: readonly (readonly [string, string])[],
  indent = "",
): string {
  if (!entries.length) return "";
  const width = Math.max(...entries.map(([key]) => terminalLine(key).length)) + 2;
  return entries
    .map(([key, value]) => {
      const safeKey = terminalLine(key).padEnd(width);
      return `${indent}${ui.color ? ui.pc.dim(safeKey) : safeKey}${value}`;
    })
    .join("\n");
}

export function formatCliTable(
  ui: CliUi,
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  options: CliTableOptions = {},
): string {
  const indent = options.indent ?? "";
  const rawSet = new Set(options.rawColumns ?? []);
  const sanitize = (value: string, col: number) => (rawSet.has(col) ? value : terminalLine(value));
  const plainLen = (value: string) => value.replace(/\x1b\[[0-9;]*m/g, "").length;
  const safeHeaders = headers.map((header) => terminalLine(header));
  const safeRows = rows.map((row) => row.map((cell, index) => sanitize(cell, index)));
  const widths = safeHeaders.map((header, index) =>
    Math.max(header.length, ...safeRows.map((row) => plainLen(row[index] ?? ""))),
  );
  const padCell = (value: string, width: number, isLast: boolean) => {
    if (isLast) return value;
    const missing = Math.max(0, width - plainLen(value));
    return value + " ".repeat(missing + 2);
  };
  const headerLine = indent + safeHeaders
    .map((header, index) => {
      const cell = padCell(header, widths[index]!, index === safeHeaders.length - 1);
      return ui.color ? ui.pc.dim(cell) : cell;
    })
    .join("");
  const bodyLines = safeRows.map((row) =>
    indent + widths
      .map((width, index) => padCell(row[index] ?? "", width, index === widths.length - 1))
      .join(""),
  );
  return [headerLine, ...bodyLines].join("\n");
}

export function formatCliEmptyHint(ui: CliUi, message: string, command?: string): string {
  const safe = terminalLine(message);
  if (!command) return safe;
  return `${safe} Try ${ui.pc.cyan(command)}.`;
}

export async function readCliStdinText(options: CliStdinOptions = {}): Promise<string> {
  const stream = options.stdin ?? process.stdin;
  if (options.requirePiped !== false && stream.isTTY) {
    throw new Error("Redirect the value into stdin.");
  }
  const maxBytes = options.maxBytes ?? 65_536;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const encoder = new TextEncoder();
  for await (const chunk of stream) {
    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    size += bytes.byteLength;
    if (size > maxBytes + 2) throw new Error("Input exceeds maximum allowed size.");
    chunks.push(bytes);
  }
  const combined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(combined)
    .replace(/\r?\n$/, "");
  if (!value) throw new Error("No value received on stdin.");
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new Error("Input exceeds maximum allowed size.");
  }
  if (options.singleLine && /[\r\n]/.test(value)) {
    throw new Error("Expected a single line of input.");
  }
  return value;
}

export function formatCliError(error: unknown, options: CliErrorOptions = {}): string {
  let message = errorMessage(error);
  if (!message || message === "Unknown error.") {
    if (options.fallback) message = options.fallback;
  }
  if (options.redact) {
    for (const secret of options.redact) {
      if (secret) message = message.split(secret).join("[redacted]");
    }
  }
  return terminalLine(message);
}

export interface PluginOverview {
  readonly name: string;
  readonly shortname?: string;
  readonly displayName?: string;
  readonly provides: readonly string[];
  readonly hasRun: boolean;
  readonly configSchema?: Record<string, unknown>;
  readonly displays?: readonly {
    readonly title: string;
    readonly text: string;
    readonly tone?: string;
    readonly group?: string;
  }[];
  readonly actions?: readonly {
    readonly id: string;
    readonly title: string;
    readonly description?: string;
    readonly group?: string;
  }[];
}

export function renderPluginOverview(ui: Ui, overview: PluginOverview): string {
  const { bold, cyan, dim } = ui.pc;
  const title = terminalLine(overview.displayName ?? overview.name);
  const meta = overview.shortname
    ? `${terminalLine(overview.name)} (shortname: ${terminalLine(overview.shortname)})`
    : terminalLine(overview.name);
  const lines = [bold(cyan(title)) + "  " + dim(meta)];

  const schemaDesc = overview.configSchema && typeof overview.configSchema.description === "string"
    ? terminalLine(overview.configSchema.description)
    : undefined;
  if (schemaDesc) lines.push(schemaDesc);
  if (overview.provides.length) {
    lines.push(dim(`Provides: ${overview.provides.map(terminalLine).join(", ")}`));
  }
  lines.push("", "This plugin has no CLI subcommands. Manage it through Core configuration.");

  if (overview.displays?.length) {
    lines.push("", bold("Status"));
    const pairs = overview.displays.map((item) => {
      const text = item.tone === "danger"
        ? formatCliBadge(ui, item.text, "danger")
        : item.tone === "warning"
          ? formatCliBadge(ui, item.text, "warning")
          : terminalLine(item.text);
      return [item.title, text] as const;
    });
    lines.push(formatCliKeyValues(ui, pairs, "  "));
  }

  const properties = overview.configSchema &&
    typeof overview.configSchema.properties === "object" &&
    overview.configSchema.properties !== null &&
    !Array.isArray(overview.configSchema.properties)
    ? Object.entries(overview.configSchema.properties as Record<string, unknown>)
    : [];
  if (properties.length) {
    const pad = Math.max(13, ...properties.map(([key]) => terminalLine(key).length + 2));
    lines.push("", bold("Configuration"));
    for (const [key, raw] of properties) {
      const prop = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
      const desc = typeof prop.title === "string"
        ? prop.title
        : typeof prop.description === "string"
          ? prop.description
          : "";
      const type = typeof prop.type === "string"
        ? prop.type
        : Array.isArray(prop.type)
          ? prop.type.filter((item): item is string => typeof item === "string").join("|")
          : "";
      const detail = [desc, type ? dim(`(${type})`) : ""].filter(Boolean).join(" ");
      lines.push(`  ${cyan(terminalLine(key).padEnd(pad))}${detail}`);
    }
  }

  if (overview.actions?.length) {
    const pad = Math.max(13, ...overview.actions.map((item) => terminalLine(item.title).length + 2));
    lines.push("", bold("Actions (UI)"));
    for (const action of overview.actions) {
      const hint = action.description ? terminalLine(action.description) : "";
      lines.push(`  ${cyan(terminalLine(action.title).padEnd(pad))}${hint}`);
    }
  }

  lines.push(
    "",
    bold("Commands"),
    `  ${bold(`windline config show ${terminalLine(overview.name)}`)}`,
    `    Show the current config table`,
    `  ${bold(`windline config set ${terminalLine(overview.name)}`)} ${dim("<key> <value>")}`,
    `    Set a configuration value`,
    `  ${bold(`windline config unset ${terminalLine(overview.name)}`)} ${dim("<key>")}`,
    `    Remove a configuration value`,
  );
  if (overview.configSchema) {
    lines.push(
      `  ${bold(`windline schema ${terminalLine(overview.name)}`)}`,
      `    Print the full JSON configuration schema`,
    );
  }
  return lines.join("\n");
}

export function createPluginCliHost(options: PluginCliHostOptions = {}): PluginCliHost {
  const ui = options.ui ?? createUi();
  const frozenUi: CliUi = Object.freeze({
    color: ui.color,
    animate: ui.animate,
    pc: Object.freeze({
      bold: ui.pc.bold,
      dim: ui.pc.dim,
      cyan: ui.pc.cyan,
      green: ui.pc.green,
      yellow: ui.pc.yellow,
      red: ui.pc.red,
      gray: ui.pc.gray,
    }),
    stderr: ui.stderr,
  });
  const io = Object.freeze({ ...(options.io ?? defaultIo()) });
  const prompts = Object.freeze({ ...(options.prompts ?? terminalCliPrompts) });
  const interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);

  const host: PluginCliHost = {
    interactive,
    ui: frozenUi,
    io,
    prompts,
    parseHelpTopic: (args, doc) => parsePluginHelpTopic(args, doc),
    renderHelp: (doc, topic) => renderPluginHelp(frozenUi, doc, topic),
    browseMenu: (doc, initialCommand) => browsePluginMenu(doc, prompts, initialCommand),
    withProgress: (label, work, delayMs) => withProgress(ui, label, work, delayMs),
    terminalLine,
    badge: (text, tone) => formatCliBadge(frozenUi, text, tone),
    keyValues: (entries, indent) => formatCliKeyValues(frozenUi, entries, indent),
    table: (headers, rows, opts) => formatCliTable(frozenUi, headers, rows, opts),
    emptyHint: (message, command) => formatCliEmptyHint(frozenUi, message, command),
    readStdinText: (opts) => readCliStdinText(opts),
    isCancelled: (error) => error instanceof PromptCancelled,
    formatError: (error, opts) => formatCliError(error, opts),
    printUsageError(message, doc, topic) {
      io.err(frozenUi.pc.red(terminalLine(message)));
      if (doc) {
        const help = renderPluginHelp(frozenUi, doc, topic ?? []);
        if (help) io.err(help);
      }
      return 2;
    },
    printError(error, opts) {
      if (error instanceof PromptCancelled) {
        io.err(frozenUi.pc.dim(terminalLine(error.message)));
        return 130;
      }
      io.err(frozenUi.pc.red(formatCliError(error, opts)));
      return 1;
    },
  };

  return Object.freeze(host);
}
