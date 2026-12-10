# Plugins

The manifest location and format, entry module contract, and startup rules
below are provisional.

## Manifest

Core scans directories under `~/.windline/plugins/` for a regular
`windline.json` file. It skips directory links and rejects manifest links.
Each manifest is a JSON object with these fields.

- `name` must match the plugin folder name and pass the data directory name rule.
- `entry` is a relative path to a `.ts` or `.js` file. Both the path and its
  resolved target must stay inside the plugin folder and use one of those
  extensions.
- `provides`, `require`, and `want` list scope references such as `example@1`.
  Scope names start with a lowercase letter and use lowercase letters, digits,
  and hyphens. Versions are positive decimal integers without leading zeros.
  A plugin cannot require or want a scope and version it provides itself.
- `hooks` and `permissions` list non-empty strings. Core stores them as declared.
- `config` is an optional JSON object for the plugin's config schema. Core
  stores it as declared.

Omitted lists default to empty. Each list must have unique entries. Unknown
top-level fields are errors.

## Startup

Core checks all manifests and entry files, then checks scope cardinality before
creating `data/<name>/` for each valid plugin. Core imports each eligible entry in
the core process. The entry module exports an object with an `init(context)`
method as its default export. Core awaits `init`. The context contains `name`,
`dataDir`, `missingWantedScopes`, and `scope(ref)`. Plugin authors can import
the types from `@windline/sdk`.

A plugin is eligible once every required scope has a started provider for its
exact name and version. Core starts eligible plugins in plugin name order. Each
successful `init` registers the plugin for every scope in `provides`. Wanted
scopes never delay startup. `missingWantedScopes` lists the wanted scopes with
no started provider when `init` runs.

When no further plugin can start, core rejects each remaining plugin and lists
its missing required scopes. This includes cycles that have no started provider
for a required scope. Core also reports errors in manifests, data directory
creation, imports, scope implementations, and `init`, then continues starting
eligible plugins.

`startCore({ home, log })` returns the resolved `home`, started `plugins` with
their manifests and data paths, and `rejected` plugins with their names and
reasons. `log` defaults to `console.error`.

## Scopes (provisional)

The SDK exports a read-only `scopes` catalog. Each entry has `name`, `version`,
and `cardinality`. The catalog lists `agent@1` and `context@1`, both
single-provider. An unlisted scope name also allows one provider. Plugins
declare the refs they provide in the manifest. Only the SDK sets cardinality.

Cardinality applies to the scope name across versions. One plugin can provide
`agent@1` and `agent@2`. If two valid manifests provide any versions of a
single-provider scope, `startCore` throws an error that identifies the scope
and both plugins before any plugin is imported or initialized. Provider priority
and ordering are open.

### Registry

`providers(ref)` and `consumers(ref)` list plugin names in startup order. A
consumer is a started plugin that lists the exact ref in `require` or `want`.
A plugin that lists a ref in both counts once. `listScopes()` returns an array
of `{ ref, providers, consumers }` entries in the order the refs were first
registered. It includes wanted refs that have no provider. The two lookups
return empty arrays for unknown refs.

### Implementing a scope

A plugin that provides scopes exports a `scopes` object on its
`PluginDefinition`. Each own key is an exact ref from `manifest.provides`,
and its value is an implementation object with its own function properties.
An implementation can be empty. Plugins with no provided scopes can omit the
field. Core checks the refs and implementation objects after import and before
`init`. A mismatch rejects the plugin. Plugins that require one of its scopes
cannot start without another started provider for that ref.

A provider that supports two versions lists both refs in `provides` and
supplies an implementation for each. The older implementation can call the
newer one directly inside the plugin. Core dispatches the call to the exact
version the consumer requested.

### Calling a scope

`context.scope(ref)` returns a handle for an exact ref in the plugin's
`require` or `want` list, even if a wanted provider has not started yet. Each
call looks up the provider at call time, so a wanted scope can become available
after the consumer's `init`. The lookup throws if the ref is undeclared. The
call promise rejects if no provider has started for its ref.

`await handle.call(method, ...args)` dispatches through core. Core calls the
named own function as `method(call, ...args)` with the implementation object
as `this`. The call returns a promise for the method's result. It rejects if
the method is missing or the provider throws or rejects.

### Caller identity (provisional)

Core stamps every scope call it dispatches with the caller's principal,
`plugin:<name>`. The first argument is a new frozen object of SDK type
`CallInfo` with one field, `caller`. The plugin name rule excludes colons.

Core binds the caller when it creates the frozen handle. The method name,
arguments, and receiver cannot change that binding. If a provider makes a
scope call with its own handle, core stamps the caller bound to that handle.

`handle.as("alice")` returns a new handle for the same scope with caller
`plugin:<name>:alice`. Chaining `.as()` adds more levels. Each call appends
a colon and the given non-empty string, including any colons in that string.
Core only builds and passes the principal string.
