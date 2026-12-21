import { mkdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { writeTestTool } from "./tool-fixtures";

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
