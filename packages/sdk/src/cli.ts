export interface CliWritable {
  isTTY?: boolean;
  columns?: number;
  write(chunk: string): unknown;
}

export interface CliColors {
  bold(text: string): string;
  dim(text: string): string;
  cyan(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  red(text: string): string;
  gray(text: string): string;
}

export interface CliUi {
  readonly color: boolean;
  readonly animate: boolean;
  readonly pc: CliColors;
  readonly stderr: CliWritable;
}

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface CliChoice<T extends string = string> {
  readonly value: T;
  readonly label?: string;
  readonly hint?: string;
}

export interface CliTextOptions {
  readonly placeholder?: string;
  readonly initialValue?: string;
  readonly defaultValue?: string;
  readonly allowEmpty?: boolean;
  readonly validate?: (input: string) => string | undefined;
}

export interface CliPasswordOptions {
  readonly validate?: (input: string) => string | undefined;
}

export interface CliMultiselectOptions<T extends string = string> {
  readonly required?: boolean;
  readonly initialValues?: readonly T[];
}

export interface CliPrompts {
  select<T extends string = string>(
    message: string,
    options: readonly CliChoice<T>[],
    searchable?: boolean,
  ): Promise<T>;
  multiselect<T extends string = string>(
    message: string,
    options: readonly CliChoice<T>[],
    optionsConfig?: CliMultiselectOptions<T>,
  ): Promise<T[]>;
  text(message: string, options?: CliTextOptions): Promise<string>;
  password(message: string, options?: CliPasswordOptions): Promise<string>;
  confirm(message: string, initialValue?: boolean): Promise<boolean>;
}

export interface CliFlagSpec {
  readonly flag: string;
  readonly hint: string;
}

export interface CliActionSpec {
  readonly name: string;
  readonly hint: string;
  readonly args?: string;
  readonly flags?: readonly CliFlagSpec[];
  readonly examples?: readonly string[];
  readonly tip?: string;
}

export interface CliCommandSpec {
  readonly name: string;
  readonly hint: string;
  readonly args?: string;
  readonly flags?: readonly CliFlagSpec[];
  readonly actions?: readonly CliActionSpec[];
  readonly examples?: readonly string[];
  readonly tip?: string;
}

export interface CliSectionSpec {
  readonly title: string;
  readonly commands: readonly CliCommandSpec[];
}

export interface CliDocSpec {
  readonly title: string;
  readonly command: string;
  readonly summary?: string;
  readonly sections: readonly CliSectionSpec[];
  readonly tip?: string;
}

export type CliTone = "success" | "warning" | "danger" | "neutral" | "info";

export interface CliTableOptions {
  readonly indent?: string;
  readonly rawColumns?: readonly number[];
}

export interface CliStdinOptions {
  readonly maxBytes?: number;
  readonly stdin?: AsyncIterable<Uint8Array | string> & { isTTY?: boolean };
  readonly requirePiped?: boolean;
  readonly singleLine?: boolean;
}

export interface CliErrorOptions {
  readonly fallback?: string;
  readonly redact?: readonly string[];
}

export interface PluginCliHost {
  readonly interactive: boolean;
  readonly ui: CliUi;
  readonly io: CliIo;
  readonly prompts: CliPrompts;

  parseHelpTopic(args: readonly string[], doc: CliDocSpec): string[] | undefined;
  renderHelp(doc: CliDocSpec, topic?: readonly string[]): string | undefined;
  browseMenu(doc: CliDocSpec, initialCommand?: string): Promise<string[] | undefined>;

  withProgress<T>(
    label: string,
    work: (update: (detail: string) => void) => Promise<T>,
    delayMs?: number,
  ): Promise<T>;
  terminalLine(text: string): string;

  badge(text: string, tone?: CliTone): string;
  keyValues(entries: readonly (readonly [string, string])[], indent?: string): string;
  table(headers: readonly string[], rows: readonly (readonly string[])[], options?: CliTableOptions): string;
  emptyHint(message: string, command?: string): string;

  readStdinText(options?: CliStdinOptions): Promise<string>;
  isCancelled(error: unknown): boolean;
  formatError(error: unknown, options?: CliErrorOptions): string;
  printUsageError(message: string, doc?: CliDocSpec, topic?: readonly string[]): 2;
  printError(error: unknown, options?: CliErrorOptions): 1 | 130;
}
