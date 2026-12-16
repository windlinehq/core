import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { withTempHome } from "./plugin-fixtures";

const cli = join(import.meta.dir, "../bin/windline.ts");
const service = join(import.meta.dir, "../src/service.ts");

// Run the real CLI for Linux and exercise the other adapters against local
// stand-ins for the platform tools. Never register a service in the test user account.
function fixture(root: string, platform: "linux" | "darwin" | "win32") {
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
  return { home, tool, invoke, calls: () => readFileSync(calls, "utf8") };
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

test.skipIf(process.platform === "win32")("Windows creates and controls a sign-in task scoped to the user's SID", async () => {
  await withTempHome(async root => {
    const { home, tool, invoke, calls } = fixture(root, "win32");
    tool("whoami.exe", 'echo "user,S-1-5-21-123"');
    tool("schtasks.exe", `case "$1" in
      /query) cat "$HOME/task" ;;
      /create) cp "$3" "$HOME/task" ;;
      /delete) rm "$HOME/task" ;;
    esac`);
    invoke("install");
    const path = join(root, "task");
    const xml = readFileSync(path, "utf16le");
    expect(xml).toContain("<LogonTrigger><UserId>S-1-5-21-123</UserId></LogonTrigger>");
    expect(xml).toContain(`"runtime" "start" "--home" "${home.replace("&", "&amp;")}"`);
    expect(xml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    for (const action of ["stop", "start", "restart", "uninstall"]) invoke(action);
    expect(existsSync(path)).toBe(false);
    expect(calls().match(/\/run \/tn Windline-S-1-5-21-123/g)).toHaveLength(3);
    expect(calls().match(/\/end \/tn Windline-S-1-5-21-123/g)).toHaveLength(3);
    expect(calls()).toContain("/delete /tn Windline-S-1-5-21-123 /f");
  });
});
