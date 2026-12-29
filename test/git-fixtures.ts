import { mkdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { writeTestTool } from "./tool-fixtures";

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, stderr: "pipe", stdout: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_PARAMETERS: undefined },
  });
  if (!result.success) throw new Error(result.stderr.toString());
}

export function commitFixture(repo: string) {
  git(repo, "init", "--template=");
  git(repo, "add", "--", ".");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture", "-c", "commit.gpgsign=false",
    "commit", "-m", "Add plugin fixture");
}

export async function writeFakeGit(bin: string, script: string) {
  const git = Bun.which("git");
  if (!git) throw new Error("Git is required for the clone tests.");
  await writeTestTool(bin, "git", `
    import { writeFileSync } from "node:fs";
    const bun = ${JSON.stringify(process.execPath)};
    const marker = name => ${JSON.stringify(bin)} + "/" + name;
    const report = message => process.stderr.write(message);
    ${script}
    const result = Bun.spawnSync([${JSON.stringify(git)}, ...process.argv.slice(2)], {
      stdout: "inherit", stderr: "inherit",
    });
    process.exit(result.exitCode);
  `);
}

export async function withFakeGit(root: string, script: string, run: (bin: string) => Promise<void>) {
  const previous = process.env.PATH;
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFakeGit(bin, script);
  process.env.PATH = previous === undefined ? bin : bin + delimiter + previous;
  try {
    await run(bin);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
}
