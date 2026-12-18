import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { terminalLine } from "./errors";

export type ServiceAction = "install" | "uninstall" | "start" | "stop" | "restart";
const unit = "windline.service";
const marker = "Managed by the Windline CLI";
const cli = join(import.meta.dir, "../bin/windline.ts");
const command = [process.execPath, cli, "runtime", "start"];

function query(args: string[]) {
  return Bun.spawnSync(args, { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
}

function run(...args: string[]) {
  const result = query(args);
  if (!result.success) throw new Error(result.stderr.toString().trim() || `${args[0]} exited with status ${result.exitCode}.`);
  return result.stdout;
}

function prepareFile(action: ServiceAction, path: string, header: string, definition: string) {
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current) {
    if (!current.isFile()) throw new Error(`Expected a regular file at ${path}.`);
    const text = readFileSync(path, "utf8");
    if (!text.split(/\r?\n/).includes(header)) throw new Error(`Refusing to change an unmanaged service at ${path}.`);
    if (action === "install" && text !== definition) {
      throw new Error(`Service already installed at ${path}. Uninstall it before changing its configuration.`);
    }
  } else if (action === "install") {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, definition, { flag: "wx", mode: 0o600 });
  } else if (action === "uninstall") {
    return false;
  } else {
    throw new Error("Windline service is not installed.");
  }
  return true;
}

export async function serviceLogs(
  watch: boolean,
  io: { out(line: string): void; err(line: string): void },
  platform = process.platform,
): Promise<number> {
  if (platform !== "linux") throw new Error("Service logs are available on Linux with the systemd user journal.");
  const journalctl = Bun.which("journalctl");
  if (!journalctl) throw new Error("Cannot read service logs. Install journalctl or add it to PATH.");

  const args = [journalctl, "--user", "-u", unit, "--no-pager", "-n", "100"];
  if (watch) args.push("--follow");
  const child = Bun.spawn(args, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let stopped: number | undefined;
  const interrupt = () => { stopped = 130; child.kill("SIGINT"); };
  const terminate = () => { stopped = 143; child.kill("SIGTERM"); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    const [code] = await Promise.all([
      child.exited,
      relay(child.stdout, line => io.out(line)),
      relay(child.stderr, line => io.err(line)),
    ]);
    return stopped ?? (code === 0 ? 0 : 1);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

async function relay(stream: ReadableStream<Uint8Array>, write: (line: string) => void) {
  const lines = createInterface({ input: Readable.from(stream), crlfDelay: Infinity });
  for await (const line of lines) write(terminalLine(line));
}

function systemd(action: ServiceAction, home: string) {
  const xdg = process.env.XDG_CONFIG_HOME;
  const config = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config");
  const path = join(config, "systemd", "user", unit);
  const header = `# ${marker}`;
  const quote = (arg: string) => JSON.stringify(arg.replaceAll("%", "%%"));
  const definition = `${header}
[Unit]
Description=Windline runtime

[Service]
Type=simple
ExecStart=:${command.map(quote).join(" ")}
Environment=${quote("WINDLINE_HOME=" + home)}
Environment=${quote("PATH=" + (process.env.PATH ?? "/usr/bin:/bin"))}
Restart=on-failure

[Install]
WantedBy=default.target
`;
  if (!prepareFile(action, path, header, definition)) return;
  const systemctl = (...args: string[]) => run("systemctl", "--user", ...args);
  if (action === "install") {
    systemctl("daemon-reload");
    systemctl("enable", "--now", unit);
  } else if (action === "uninstall") {
    systemctl("disable", "--now", unit);
    unlinkSync(path);
    systemctl("daemon-reload");
  } else {
    systemctl(action, unit);
  }
}

function xml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function launchd(action: ServiceAction, home: string) {
  const label = "hq.windline.runtime";
  const domain = `gui/${process.getuid!()}`;
  const target = `${domain}/${label}`;
  const path = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
  const header = `<!-- ${marker} -->`;
  const definition = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
${header}
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${command.map(arg => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>WINDLINE_HOME</key><string>${xml(home)}</string>
    <key>PATH</key><string>${xml(process.env.PATH ?? "/usr/bin:/bin")}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict>
</plist>
`;
  if (!prepareFile(action, path, header, definition)) return;
  const loaded = query(["launchctl", "print", target]).success;
  if (action === "install" || action === "start") {
    if (loaded) run("launchctl", "kickstart", target);
    else run("launchctl", "bootstrap", domain, path);
  } else {
    if (loaded) run("launchctl", "bootout", target);
    if (action === "restart") run("launchctl", "bootstrap", domain, path);
    if (action === "uninstall") unlinkSync(path);
  }
}

function windows(action: ServiceAction, home: string) {
  const sid = run("whoami.exe", "/user", "/fo", "csv", "/nh").toString().match(/S-1-(?:\d+-)*\d+/)?.[0];
  if (!sid) throw new Error("Could not determine the current Windows account.");
  const task = `Windline-${sid}`;
  const current = query(["schtasks.exe", "/query", "/xml", "/tn", task]);
  const description = `<Description>${marker}</Description>`;
  if (current.success) {
    const bytes = current.stdout;
    const text = bytes[0] === 0xff || bytes[1] === 0 ? bytes.toString("utf16le") : bytes.toString();
    if (!text.includes(description)) throw new Error(`Refusing to change unmanaged task ${task}.`);
    if (action === "install") throw new Error(`Task ${task} is already installed.`);
  } else if (action !== "install") {
    if (action === "uninstall") return;
    throw new Error("Windline task is not installed or cannot be accessed.");
  }

  if (action === "install") {
    const [exe, ...args] = [...command, "--home", home];
    const quoted = args.map(arg => `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&")}"`).join(" ");
    const definition = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>${description}</RegistrationInfo>
  <Triggers><LogonTrigger><UserId>${sid}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Windline"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Windline">
    <Exec><Command>${xml(exe)}</Command><Arguments>${xml(quoted)}</Arguments><WorkingDirectory>${xml(homedir())}</WorkingDirectory></Exec>
  </Actions>
</Task>
`;
    const temp = mkdtempSync(join(tmpdir(), "windline-task-"));
    try {
      const path = join(temp, "task.xml");
      writeFileSync(path, "\ufeff" + definition, "utf16le");
      run("schtasks.exe", "/create", "/xml", path, "/tn", task);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  } else if (action !== "start") {
    run("schtasks.exe", "/end", "/tn", task);
  }
  if (action === "uninstall") run("schtasks.exe", "/delete", "/tn", task, "/f");
  else if (action !== "stop") run("schtasks.exe", "/run", "/tn", task);
}

export function serviceCommand(action: ServiceAction, home: string, platform = process.platform) {
  switch (platform) {
    case "linux": return systemd(action, home);
    case "darwin": return launchd(action, home);
    case "win32": return windows(action, home);
    default: throw new Error("Windline services are supported on Linux, macOS, and Windows.");
  }
}
