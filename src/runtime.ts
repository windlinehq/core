import { Database, SQLiteError } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startCore } from "./core";
import { terminalLine } from "./errors";

const shutdownMs = 15_000;

// SQLite releases the lock even on a crash. A stop request is scoped to one
// instance, so a stale file can never signal a reused PID or a new runtime.
function acquire(home: string) {
  const path = join(home, "runtime.lock");
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && !file.isFile()) throw new Error("Expected runtime.lock to be a regular file.");
  const db = new Database(path);
  try {
    db.run("PRAGMA busy_timeout = 0");
    db.run("PRAGMA journal_mode = MEMORY");
    db.run("BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    if (error instanceof SQLiteError && error.code === "SQLITE_BUSY") return;
    throw error;
  }
}

function currentId(home: string) {
  const path = join(home, "runtime.id");
  try {
    if (!lstatSync(path).isFile()) throw new Error("Expected runtime.id to be a regular file.");
    const id = readFileSync(path, "utf8");
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid runtime.id.");
    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function claimRuntime(home: string) {
  const lock = acquire(home);
  if (!lock) throw new Error(`Windline runtime is already running for ${home}.`);
  const path = join(home, "runtime.id");
  const id = randomUUID();
  const pending = join(home, `runtime-${id}.tmp`);
  const request = join(home, `runtime-stop-${id}`);
  try {
    const previous = currentId(home);
    if (previous) rmSync(join(home, `runtime-stop-${previous}`), { force: true });
    writeFileSync(pending, id, { flag: "wx", mode: 0o600 });
    renameSync(pending, path);
  } catch (error) {
    lock.close();
    rmSync(pending, { force: true });
    throw error;
  }
  return {
    request,
    release() {
      try {
        rmSync(path, { force: true });
        rmSync(request, { force: true });
      } finally {
        lock.close();
      }
    },
  };
}

async function stopRuntime(home: string) {
  if (!existsSync(join(home, "runtime.lock"))) return false;
  const deadline = Date.now() + shutdownMs + 2_000;
  let requested: string | undefined;
  do {
    const lock = acquire(home);
    if (lock) {
      lock.close();
      return !!requested;
    }
    const id = currentId(home);
    if (id && requested && id !== requested) return true;
    if (id && !requested) {
      try {
        writeFileSync(join(home, `runtime-stop-${id}`), "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      requested = id;
    }
    await Bun.sleep(50);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for the Windline runtime to stop.");
}

export async function runtimeCommand(
  home: string, action: "start" | "stop" | "restart",
  io: { out(line: string): void; err(line: string): void },
) {
  if (action !== "start") {
    const stopped = await stopRuntime(home);
    if (action === "stop") {
      io.out(stopped ? "Windline runtime stopped." : "Windline runtime is already stopped.");
      return;
    }
  }

  const instance = claimRuntime(home);
  const stopped = Promise.withResolvers<void>();
  const timeout = Promise.withResolvers<never>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    stopped.resolve();
    timer ??= setTimeout(() => timeout.reject(new Error("Windline runtime shutdown timed out.")), shutdownMs);
  }
  const poll = setInterval(() => {
    if (existsSync(instance.request)) stop();
  }, 100);
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const starting = startCore({ home, log: line => io.err(terminalLine(line)) });
    const core = await Promise.race([starting, timeout.promise]);
    try {
      io.out(`Windline runtime started (PID ${process.pid}).`);
      await stopped.promise;
    } finally {
      await Promise.race([core.stop(), timeout.promise]);
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    clearInterval(poll);
    clearTimeout(timer);
    instance.release();
  }
}
