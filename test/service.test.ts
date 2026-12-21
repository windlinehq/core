import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { serviceCommand, serviceLogs } from "../src/service";
import { withTempHome } from "./plugin-fixtures";

const cli = join(import.meta.dir, "../bin/windline.ts");
const service = join(import.meta.dir, "../src/service.ts");

// Run the real CLI for Linux and exercise the other adapters against local
// stand-ins for the platform tools. Never register a service in the test user account.
function fixture(root: string, platform: "linux" | "darwin") {
  const home = join(root, "Windline % with $PATH & spaces");
  mkdirSync(home);
  const calls = join(root, "calls");
  const env = {
    ...process.env, HOME: root, XDG_CONFIG_HOME: root, WINDLINE_HOME: home,
    PATH: root + delimiter + process.env.PATH,
  };
  function tool(name: string, script = "") {
    writeFileSync(join(root, name), `#!/bin/sh
echo "${name} $*" >> "$HOME/calls"
${script}
`, { mode: 0o700 });
  }
  function invoke(action: string, code = 0) {
    const script = `import {serviceCommand} from ${JSON.stringify(service)};
      serviceCommand(process.argv[1], process.env.WINDLINE_HOME, "${platform}")`;
    const args = platform === "linux" ? [cli, "service", action] : ["-e", script, action];
    const result = Bun.spawnSync([process.execPath, ...args], { env });
    expect(result.exitCode, result.stderr.toString()).toBe(code);
    return result.stderr.toString();
  }
  return { home, env, tool, invoke, calls: () => readFileSync(calls, "utf8") };
}

test.skipIf(process.platform !== "linux")("service manages a systemd user unit and preserves unmanaged files", async () => {
  await withTempHome(async root => {
    const { home, tool, invoke, calls } = fixture(root, "linux");
    tool("systemctl");
    const path = join(root, "systemd/user/windline.service");
    invoke("install");
    const unit = readFileSync(path, "utf8");
    expect(unit).toContain(`ExecStart=:"${process.execPath}" "${cli}" "runtime" "start"`);
    expect(unit).toContain(`Environment="WINDLINE_HOME=${home.replace("%", "%%")}"`);
    expect(unit).toContain("Restart=on-failure");
    for (const action of ["stop", "start", "restart", "uninstall", "uninstall"]) invoke(action);
    expect(existsSync(path)).toBe(false);
    expect(calls().trim().split("\n")).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now windline.service",
      "systemctl --user stop windline.service",
      "systemctl --user start windline.service",
      "systemctl --user restart windline.service",
      "systemctl --user disable --now windline.service",
      "systemctl --user daemon-reload",
    ]);
    expect(invoke("start", 1)).toContain("not installed");
    writeFileSync(path, "# personal unit");
    expect(invoke("install", 1)).toContain("unmanaged");
    expect(invoke("uninstall", 1)).toContain("unmanaged");
    expect(readFileSync(path, "utf8")).toBe("# personal unit");
  });
});

test.skipIf(process.platform === "win32")("launchd installs a per-user agent and can bootstrap it again after stop", async () => {
  await withTempHome(async root => {
    const { home, tool, invoke, calls } = fixture(root, "darwin");
    tool("launchctl", `case "$1" in
      print) test -f "$HOME/loaded" ;;
      bootstrap) touch "$HOME/loaded" ;;
      bootout) rm "$HOME/loaded" ;;
    esac`);
    const path = join(root, "Library/LaunchAgents/hq.windline.runtime.plist");
    invoke("install");
    const plist = readFileSync(path, "utf8");
    expect(plist).toContain(`<string>${home.replace("&", "&amp;")}</string>`);
    expect(plist).toContain("<string>runtime</string>");
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    for (const action of ["start", "stop", "start", "restart", "uninstall"]) invoke(action);
    expect(existsSync(path)).toBe(false);
    expect(calls()).toContain(`launchctl kickstart gui/${process.getuid!()}/hq.windline.runtime`);
    expect(calls().match(/launchctl bootstrap /g)).toHaveLength(3);
    expect(calls().match(/launchctl bootout /g)).toHaveLength(3);
  });
});

test("Windows creates and controls a sign-in task scoped to the user's SID", async () => {
  await withTempHome(async root => {
    const home = join(root, "Windline % with $PATH & spaces");
    const calls: string[][] = [];
    let task: Buffer | undefined;
    // Intercept both executables in-process so a Windows test can never
    // register a task with the host's actual Task Scheduler.
    const tools = spyOn(Bun, "spawnSync").mockImplementation(((args: string[]) => {
      calls.push(args);
      const [tool, action] = args;
      if (tool === "whoami.exe") return { success: true, stdout: Buffer.from("user,S-1-5-21-123") };
      if (tool !== "schtasks.exe") throw new Error("Unexpected command " + tool);
      if (action === "/query") return { success: !!task, stdout: task };
      if (action === "/create") task = readFileSync(args[3]);
      if (action === "/delete") task = undefined;
      return { success: true };
    }) as typeof Bun.spawnSync);
    try {
      serviceCommand("install", home, "win32");
      const xml = task!.toString("utf16le");
      expect(xml).toContain("<LogonTrigger><UserId>S-1-5-21-123</UserId></LogonTrigger>");
      expect(xml).toContain(`"runtime" "start" "--home" "${home.replace("&", "&amp;")}"`);
      expect(xml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
      for (const action of ["stop", "start", "restart", "uninstall"] as const) {
        serviceCommand(action, home, "win32");
      }
      expect(task).toBeUndefined();
      const id = "Windline-S-1-5-21-123";
      const commands = calls.filter(([tool, action]) =>
        tool === "schtasks.exe" && action !== "/query" && action !== "/create");
      expect(commands.map(args => args.slice(1))).toEqual([
        ["/run", "/tn", id], ["/end", "/tn", id], ["/run", "/tn", id],
        ["/end", "/tn", id], ["/run", "/tn", id], ["/end", "/tn", id], ["/delete", "/tn", id, "/f"],
      ]);
    } finally {
      tools.mockRestore();
    }
  });
});

test.skipIf(process.platform !== "linux")("service logs reads recent entries without a working home and reports journal errors", async () => {
  await withTempHome(async root => {
    const { env, tool, calls } = fixture(root, "linux");
    env.WINDLINE_HOME = join(root, "missing");
    const args = [process.execPath, cli, "service", "logs"];
    tool("journalctl", "printf 'ready\\nplugin example: failed\\033[2J\\n'");
    const result = Bun.spawnSync(args, { env });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("ready\nplugin example: failed\\u{1b}[2J\n");
    expect(result.stderr.toString()).toBe("");
    expect(calls().trim()).toBe("journalctl --user -u windline.service --no-pager -n 100");

    tool("journalctl", "echo 'journal unavailable' >&2; exit 1");
    const failed = Bun.spawnSync(args, { env });
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr.toString()).toBe("journal unavailable\n");
    expect(failed.stdout.toString()).toBe("");

    const missing = Bun.spawnSync(args, { env: { ...env, PATH: env.WINDLINE_HOME } });
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toContain("journalctl");
    expect(existsSync(env.WINDLINE_HOME)).toBe(false);
  });
});

test.skipIf(process.platform !== "linux")("service logs --watch streams before exit and stops journalctl on Ctrl+C", async () => {
  await withTempHome(async root => {
    const { env, tool, calls } = fixture(root, "linux");
    tool("journalctl", 'echo "watching $$"; exec sleep 10');
    const child = Bun.spawn([process.execPath, cli, "service", "logs", "--watch"], {
      env, stdout: "pipe", stderr: "pipe",
    });
    try {
      const { value } = await child.stdout.getReader().read();
      const line = new TextDecoder().decode(value);
      expect(line).toMatch(/^watching \d+\n$/);
      expect(child.exitCode).toBeNull();
      expect(calls().trim()).toBe("journalctl --user -u windline.service --no-pager -n 100 --follow");
      child.kill("SIGINT");
      expect(await child.exited).toBe(130);
      expect(() => process.kill(Number(line.split(" ")[1]), 0)).toThrow();
      expect(await new Response(child.stderr).text()).toBe("");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await child.exited;
    }
  });
});

test("service logs explains the systemd requirement on other platforms", async () => {
  await expect(serviceLogs(false, { out() {}, err() {} }, "darwin")).rejects.toThrow("systemd");
});
