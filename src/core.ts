import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginDefinition, ScopeRef } from "@windline/sdk";
import { createEventBus, readEventHooks } from "./events";
import { ensureHome, ensurePluginDataDir, resolveHome } from "./home";
import { readPluginManifest } from "./manifest";
import { checkScopeCardinality, createScopeRegistry, readScopeImplementations } from "./scopes";

type ValidatedPlugin = Awaited<ReturnType<typeof readPluginManifest>>;
type RegisteredPlugin = ValidatedPlugin & { dataDir: string };

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unknown error.";
}

export async function startCore(options: { home?: string; log?: (message: string) => void } = {}) {
  const home = resolveHome(options);
  await ensureHome(home);

  const log = options.log ?? console.error;
  const plugins: Pick<RegisteredPlugin, "manifest" | "dataDir">[] = [];
  const rejected: { name: string; reason: string }[] = [];
  const registry = createScopeRegistry();
  const events = createEventBus();

  function reject(name: string, reason: string) {
    rejected.push({ name, reason });
    log(`Plugin ${JSON.stringify(name)} rejected. ${reason}`);
  }

  const entries = await readdir(join(home, "plugins"), { withFileTypes: true });
  const folders = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const valid: ValidatedPlugin[] = [];
  for (const folder of folders) {
    try {
      valid.push(await readPluginManifest(home, folder));
    } catch (error) {
      reject(folder, errorMessage(error));
    }
  }
  checkScopeCardinality(valid.map(({ manifest }) => manifest));

  const pending: RegisteredPlugin[] = [];
  for (const plugin of valid) {
    try {
      const dataDir = await ensurePluginDataDir(home, plugin.manifest.name);
      pending.push({ ...plugin, dataDir });
    } catch (error) {
      reject(plugin.manifest.name, `Cannot create the data directory. ${errorMessage(error)}`);
    }
  }

  while (pending.length > 0) {
    const next = pending.findIndex(({ manifest }) => manifest.require.every(registry.hasProvider));
    if (next === -1) break;

    const [{ manifest, entryPath, dataDir }] = pending.splice(next, 1);
    const { name } = manifest;
    const principal = `plugin:${name}`;
    const emitter = events.bindEmitter(principal, manifest.provides);
    try {
      const { default: definition } = await import(pathToFileURL(entryPath).href) as { default?: PluginDefinition };
      if (typeof definition !== "object" || definition === null || typeof definition.init !== "function") {
        throw new Error("Entry module must default export an object with an init function.");
      }
      const implementations = readScopeImplementations(manifest.provides, definition.scopes);
      const hooks = readEventHooks(manifest.hooks, definition);
      const dependencies = new Set([...manifest.require, ...manifest.want]);
      const missingWantedScopes = manifest.want.filter((scope) => !registry.hasProvider(scope));
      await definition.init({
        name,
        dataDir,
        missingWantedScopes,
        emit: emitter.emit,
        scope(ref: ScopeRef) {
          if (!dependencies.has(ref)) {
            throw new Error(`Plugin ${JSON.stringify(name)} did not declare scope "${ref}" in require or want.`);
          }
          return registry.scope(ref, principal);
        },
      });
      registry.register(name, implementations, dependencies);
      emitter.start(hooks);
    } catch (error) {
      reject(name, `Plugin failed to start. ${errorMessage(error)}`);
      continue;
    }

    plugins.push({ manifest, dataDir });
  }

  for (const { manifest } of pending) {
    const missing = manifest.require.filter((scope) => !registry.hasProvider(scope));
    reject(manifest.name, `No started provider for required scopes ${missing.join(", ")}.`);
  }

  return {
    home,
    plugins,
    rejected,
    providers: registry.providers,
    consumers: registry.consumers,
    listScopes: registry.listScopes,
  };
}
