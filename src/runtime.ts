import { Database, SQLiteError } from "bun:sqlite";
import { createConnection, createServer, type Socket } from "node:net";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { startCore } from "./core";
import { errorMessage, terminalLine } from "./errors";
import { pluginDataDir } from "./home";

const shutdownMs = 15_000;
const pluginActionTimeoutMs = 30_000;
const pluginActionConnectRetryMs = 50;
const maxPluginActionMessageBytes = 16_384;
type PluginAction = "load" | "enable" | "disable" | "reload";
type PluginActionCore = Record<PluginAction, (name: string) => Promise<void>>;
type PluginActionReply = { ok: true } | { ok: false; error: string };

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

function ipcAddress(id: string): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\windline-${id}`
    : join("/tmp", `windline-${id}.sock`);
}

function currentAuth(home: string): string | undefined {
  const path = join(home, "runtime.auth");
  try {
    if (!lstatSync(path).isFile()) throw new Error("Expected runtime.auth to be a regular file.");
    const auth = readFileSync(path, "utf8");
    if (!/^[a-f0-9]{64}$/.test(auth)) throw new Error("Invalid runtime.auth.");
    return auth;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function runtimeIsLocked(home: string): boolean {
  if (!existsSync(join(home, "runtime.lock"))) return false;
  const lock = acquire(home);
  if (!lock) return true;
  lock.close();
  return false;
}

function isPluginAction(value: unknown): value is PluginAction {
  return value === "load" || value === "enable" || value === "disable" || value === "reload";
}

function sendReply(socket: Socket, reply: PluginActionReply) {
  if (!socket.destroyed) socket.end(`${JSON.stringify(reply)}\n`);
}

async function servePluginActions(home: string, id: string, auth: string, core: unknown) {
  const address = ipcAddress(id);
  const actions = core as PluginActionCore;
  let queue = Promise.resolve();
  const sockets = new Set<Socket>();
  const busySockets = new Set<Socket>();
  let closing: Promise<void> | undefined;
  const server = createServer((socket) => {
    let body = "";
    let handled = false;
    sockets.add(socket);
    socket.setTimeout(5_000, () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    socket.on("data", (chunk) => {
      if (handled) return;
      body += chunk.toString("utf8");
      if (Buffer.byteLength(body, "utf8") > maxPluginActionMessageBytes) {
        handled = true;
        sendReply(socket, { ok: false, error: "Plugin action request is too large." });
        return;
      }
      const newline = body.indexOf("\n");
      if (newline === -1) return;
      handled = true;
      socket.setTimeout(pluginActionTimeoutMs + 1_000, () => socket.destroy());
      void handle(body.slice(0, newline), socket);
    });
    socket.on("error", () => {});
  });

  async function handle(source: string, socket: Socket) {
    let request: unknown;
    try {
      request = JSON.parse(source);
    } catch {
      sendReply(socket, { ok: false, error: "Invalid plugin action request." });
      return;
    }
    const candidateAuth = request && typeof request === "object" ? (request as { auth?: unknown }).auth : undefined;
    if (!request || typeof request !== "object" ||
        (request as { id?: unknown }).id !== id ||
        typeof candidateAuth !== "string" || !/^[a-f0-9]{64}$/.test(candidateAuth) ||
        !timingSafeEqual(Buffer.from(candidateAuth, "hex"), Buffer.from(auth, "hex")) ||
        !isPluginAction((request as { action?: unknown }).action) ||
        typeof (request as { name?: unknown }).name !== "string") {
      sendReply(socket, { ok: false, error: "Invalid or expired plugin action request." });
      return;
    }
    const { action, name } = request as { action: PluginAction; name: string };
    try {
      pluginDataDir(home, name);
      if (typeof actions[action] !== "function") throw new Error("This runtime does not support plugin hotplug actions.");
      const operation = queue.then(() => {
        if (socket.destroyed || socket.writableEnded) return;
        busySockets.add(socket);
        return actions[action](name);
      });
      queue = operation.then(() => undefined, () => undefined);
      try {
        await operation;
        sendReply(socket, { ok: true });
      } finally {
        busySockets.delete(socket);
      }
    } catch (error) {
      sendReply(socket, { ok: false, error: errorMessage(error) });
    }
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(address);
  });
  try {
    if (process.platform !== "win32") await chmod(address, 0o600);
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (process.platform !== "win32") rmSync(address, { force: true });
    throw error;
  }

  function closeServer(): Promise<void> {
    if (!closing) {
      closing = new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
    return closing;
  }

  return {
    abort() {
      for (const socket of sockets) socket.destroy();
      void closeServer().catch(() => {});
      if (process.platform !== "win32") rmSync(address, { force: true });
    },
    async close() {
      for (const socket of sockets) {
        if (!busySockets.has(socket)) socket.destroy();
      }
      await closeServer();
      await queue;
      if (process.platform !== "win32") rmSync(address, { force: true });
    },
  };
}

function exchangePluginAction(address: string, id: string, auth: string, action: PluginAction, name: string): Promise<PluginActionReply> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(address);
    let connected = false;
    let settled = false;
    let body = "";
    const timer = setTimeout(() => finish(new Error("Timed out waiting for the Windline runtime.")), pluginActionTimeoutMs);
    function finish(error?: Error, reply?: PluginActionReply) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) {
        Object.assign(error, { connected });
        reject(error);
      }
      else resolve(reply!);
    }
    socket.once("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify({ id, auth, action, name })}\n`);
    });
    socket.on("data", (chunk) => {
      body += chunk.toString("utf8");
      if (Buffer.byteLength(body, "utf8") > maxPluginActionMessageBytes) {
        finish(new Error("Invalid response from the Windline runtime."));
        return;
      }
      const newline = body.indexOf("\n");
      if (newline === -1) return;
      try {
        const reply = JSON.parse(body.slice(0, newline)) as PluginActionReply;
        if (!reply || typeof reply !== "object" || typeof reply.ok !== "boolean" ||
            (!reply.ok && typeof reply.error !== "string")) {
          throw new Error("Invalid response from the Windline runtime.");
        }
        finish(undefined, reply);
      } catch (error) {
        finish(error instanceof Error ? error : new Error("Invalid response from the Windline runtime."));
      }
    });
    socket.once("error", (error) => {
      finish(error);
    });
    socket.once("close", () => {
      if (!settled) finish(new Error("The Windline runtime closed the plugin action connection without replying."));
    });
  });
}

export async function requestPluginAction(home: string, action: PluginAction, name: string): Promise<boolean> {
  if (!isPluginAction(action)) throw new Error(`Invalid plugin action ${JSON.stringify(action)}.`);
  pluginDataDir(home, name);
  const deadline = Date.now() + pluginActionTimeoutMs;
  let id: string | undefined;
  while (Date.now() < deadline) {
    if (!runtimeIsLocked(home)) return false;
    const observed = currentId(home);
    if (observed) {
      if (id && observed !== id) return false;
      id = observed;
      const auth = currentAuth(home);
      if (!auth || currentId(home) !== id) {
        if (currentId(home) !== id) return false;
        await Bun.sleep(pluginActionConnectRetryMs);
        continue;
      }
      let reply: PluginActionReply;
      try {
        reply = await exchangePluginAction(ipcAddress(id), id, auth, action, name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException & { connected?: boolean }).connected) {
          if (!runtimeIsLocked(home) || currentId(home) !== id) return false;
          throw new Error(`Windline runtime failed while handling plugin ${JSON.stringify(name)} ${action}: ${errorMessage(error)}`);
        }
        if (!runtimeIsLocked(home) || currentId(home) !== id) return false;
        await Bun.sleep(pluginActionConnectRetryMs);
        continue;
      }
      if (reply.ok) return true;
      throw new Error(`Windline runtime rejected plugin ${JSON.stringify(name)} ${action}: ${reply.error}`);
    }
    await Bun.sleep(pluginActionConnectRetryMs);
  }
  throw new Error(`Timed out waiting for the Windline runtime to acknowledge plugin ${JSON.stringify(name)} ${action}.`);
}

function claimRuntime(home: string) {
  const lock = acquire(home);
  if (!lock) throw new Error(`Windline runtime is already running for ${home}.`);
  const path = join(home, "runtime.id");
  const authPath = join(home, "runtime.auth");
  const id = randomUUID();
  const auth = randomBytes(32).toString("hex");
  const pending = join(home, `runtime-${id}.tmp`);
  const pendingAuth = join(home, `runtime-auth-${id}.tmp`);
  const request = join(home, `runtime-stop-${id}`);
  try {
    const previous = currentId(home);
    if (previous) {
      rmSync(join(home, `runtime-stop-${previous}`), { force: true });
      if (process.platform !== "win32") rmSync(ipcAddress(previous), { force: true });
    }
    rmSync(authPath, { force: true });
    writeFileSync(pendingAuth, auth, { flag: "wx", mode: 0o600 });
    renameSync(pendingAuth, authPath);
    writeFileSync(pending, id, { flag: "wx", mode: 0o600 });
    renameSync(pending, path);
  } catch (error) {
    lock.close();
    rmSync(pending, { force: true });
    rmSync(pendingAuth, { force: true });
    rmSync(authPath, { force: true });
    throw error;
  }
  return {
    id,
    auth,
    request,
    release() {
      try {
        rmSync(path, { force: true });
        rmSync(authPath, { force: true });
        rmSync(request, { force: true });
        if (process.platform !== "win32") rmSync(ipcAddress(id), { force: true });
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
  let ipc: Awaited<ReturnType<typeof servePluginActions>> | undefined;
  function stop() {
    stopped.resolve();
    timer ??= setTimeout(() => {
      timeout.reject(new Error("Windline runtime shutdown timed out."));
      ipc?.abort();
    }, shutdownMs);
  }
  const poll = setInterval(() => {
    if (existsSync(instance.request)) stop();
  }, 100);
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let core: Awaited<ReturnType<typeof startCore>> | undefined;
  try {
    const starting = startCore({ home, log: line => io.err(terminalLine(line)) });
    core = await Promise.race([starting, timeout.promise]);
    ipc = await servePluginActions(home, instance.id, instance.auth, core);
    io.out(`Windline runtime started (PID ${process.pid}).`);
    await stopped.promise;
  } finally {
    try {
      try {
        if (ipc) await Promise.race([ipc.close(), timeout.promise]);
      } finally {
        if (core) await Promise.race([core.stop(), timeout.promise]);
      }
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      clearInterval(poll);
      clearTimeout(timer);
      instance.release();
    }
  }
}
