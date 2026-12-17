import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parsePluginSource, type PluginSource } from "./plugin-install";

export const installHelp = `Usage
  windline plugin install [--home <dir>]
  windline plugin install --git <remote> [--home <dir>]
  windline plugin install --local <dir> (--copy | --symlink) [--home <dir>]
  windline plugin install <source>

In a terminal, missing selections are prompted.
Git accepts HTTPS, SSH, and local Git repositories.
Copy installs production dependencies and skips .git and node_modules.
Symlink uses the working folder and its existing dependencies.`;

export class InstallUsageError extends Error {}
export class InstallCancelled extends Error {}

function flags(args: string[]) {
  try {
    return parseArgs({
      args, allowPositionals: true,
      options: {
        git: { type: "string" }, local: { type: "string" }, home: { type: "string" },
        symlink: { type: "boolean" }, copy: { type: "boolean" }, help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new InstallUsageError((error as Error).message);
  }
}

function directory(path: string) {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : resolve(path);
}

export async function installArgs(args: string[], interactive: boolean): Promise<{
  source: PluginSource;
  home?: string;
} | undefined> {
  const { values, positionals } = flags(args);
  if (values.help) return;
  const sources = [values.git, values.local, ...positionals].filter(value => value !== undefined);
  if (sources.length > 1) {
    throw new InstallUsageError("Choose one Git repository or local folder.");
  }
  if (values.symlink && values.copy) throw new InstallUsageError("Use either --symlink or --copy.");
  if (values.git !== undefined && (values.symlink || values.copy)) {
    throw new InstallUsageError("--symlink and --copy are for local folders.");
  }
  if ([values.home, ...sources].some(value => value?.trim() === "")) {
    throw new InstallUsageError("Expected a non-empty source or directory.");
  }

  async function prompt<T>(ask: (clack: typeof import("@clack/prompts")) => Promise<T | symbol>): Promise<T> {
    if (!interactive) throw new InstallUsageError("Specify --git <remote> or --local <dir> with --copy or --symlink.");
    const clack = await import("@clack/prompts");
    const answer = await ask(clack);
    if (typeof answer === "symbol") throw new InstallCancelled("Plugin installation cancelled.");
    return answer;
  }

  const home = values.home && directory(values.home);
  const mode = values.symlink ? "symlink" : values.copy ? "copy" : undefined;
  const selected = mode || values.local ? "local" : sources.length ? "git" : undefined;
  const kind = selected ?? await prompt<"git" | "local">(clack => clack.select({
    message: "Where is the plugin?",
    options: [{ value: "git", label: "Git remote" }, { value: "local", label: "Local folder" }],
  }));
  const value = sources[0] ?? await prompt<string>(clack => clack.text({
    message: kind === "git" ? "Git remote" : "Local folder",
    validate: input => input?.trim() ? undefined : "Enter a source.",
  }));
  if (kind === "git") {
    return { home, source: { kind: "git", value: parsePluginSource(value, !positionals.length) } };
  }
  const choice = mode ?? await prompt<"symlink" | "copy">(clack => clack.select({
    message: "How should we install the local folder?",
    options: [
      { value: "symlink", label: "Symlink", hint: "use the existing folder" },
      { value: "copy", label: "Copy", hint: "make an independent copy" },
    ],
  }));
  return { home, source: { kind: choice, value: directory(value) } };
}
