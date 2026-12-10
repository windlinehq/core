import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginDefinition, ScopeRef } from "@windline/sdk";
import { ensureHome, ensurePluginDataDir, resolveHome } from "./home";
import { readPluginManifest } from "./manifest";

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
  const registry = new Map<ScopeRef, string[]>();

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
    const next = pending.findIndex(({ manifest }) => manifest.require.every((scope) => registry.has(scope)));
    if (next === -1) break;

    const [{ manifest, entryPath, dataDir }] = pending.splice(next, 1);
    const { name } = manifest;
    try {
      const { default: definition } = await import(pathToFileURL(entryPath).href) as { default?: PluginDefinition };
      if (typeof definition !== "object" || definition === null || typeof definition.init !== "function") {
        throw new Error("Entry module must default export an object with an init function.");
      }
      const missingWantedScopes = manifest.want.filter((scope) => !registry.has(scope));
      await definition.init({ name, dataDir, missingWantedScopes });
    } catch (error) {
      reject(name, `Plugin failed to start. ${errorMessage(error)}`);
      continue;
    }

    plugins.push({ manifest, dataDir });
    // Section 3 will check how many providers a scope allows.
    for (const scope of manifest.provides) {
      const providers = registry.get(scope) ?? [];
      providers.push(name);
      registry.set(scope, providers);
    }
  }

  for (const { manifest } of pending) {
    const missing = manifest.require.filter((scope) => !registry.has(scope));
    reject(manifest.name, `No started provider for required scopes ${missing.join(", ")}.`);
  }

  return {
    home,
    plugins,
    rejected,
    providers(scope: ScopeRef): string[] {
      return [...(registry.get(scope) ?? [])];
    },
  };
}
