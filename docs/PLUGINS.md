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
- `hooks` lists keys like `example@1:ExampleEvent`. The first colon separates a
  valid scope ref from a non-empty event name.
- `permissions` lists non-empty strings. Core stores them as declared.
- `config` is an optional JSON object for the plugin's config schema. Core
  stores it as declared.

Omitted lists default to empty. Each list must have unique entries. Unknown
top-level fields are errors.

## Startup

Core checks all manifests and entry files, then checks scope cardinality before
creating `data/<name>/` for each valid plugin. Core imports each eligible entry in
the core process. The entry module exports an object with an `init(context)`
method as its default export. Core awaits `init`. The context contains `name`,
`dataDir`, `missingWantedScopes`, `config`, `log(message)`, `scope(ref)`, and
`emit(ref, event, data, run?)`.
Plugin authors can import the types from `@windline/sdk`.

A plugin is eligible once every required scope has a started provider for its
exact name and version. Core starts eligible plugins in plugin name order. Each
successful `init` registers the plugin for every scope in `provides`. Wanted
scopes never delay startup. `missingWantedScopes` lists the wanted scopes with
no started provider when `init` runs.

When no further plugin can start, core rejects each remaining plugin and lists
its missing required scopes. This includes cycles that have no started provider
for a required scope. Core also reports errors in manifests, data directory
creation, imports, scope implementations, hook declarations, and `init`, then
continues starting eligible plugins.

`startCore({ home, log })` returns the resolved `home`, started `plugins` with
their manifests and data paths, and `rejected` plugins with their names and
reasons. `log` defaults to `console.error`.

## Config and logger (provisional)

Core and the CLI own the home root's `config.toml`. Core creates the file empty
if missing, then reads it once at startup with `Bun.TOML.parse`. For example,
`[example-plugin]` starts the table for `example-plugin`. An empty file supplies
no slices. Core skips top-level values that are not tables and tables for
plugins that are not installed. Files over 1 MiB are rejected before parsing.
A parse error stops startup before plugin imports or `init`. The error includes
`config.toml` and the parser message.
Core leaves the file contents as written.

`context.config` is a deep frozen copy of the plugin's table, or an empty frozen
record if there is no table for that plugin. Records have no prototype. Frozen
arrays retain their usual methods. TOML dates and times are copied as ISO
strings. Each plugin gets only its own slice. Restart core to read file changes.

`core.schemas()` returns a deep frozen copy of the current started plugins'
declared schemas, keyed by plugin name. It omits plugins without a schema.
Core treats each manifest `config` object as opaque data.

`context.log(message)` accepts a string and calls the configured log function
with one line in the form `plugin <name>: <message>`. Core binds the name when
it creates the logger and writes control characters and Unicode line separators
as `\uXXXX` escapes. The logger throws `TypeError` for a message of any other
type. It works during `init` and throws after a failed start, crash, or stop.
Errors from the configured log function reach the caller. Core uses its existing
format for rejection and lifecycle logs.

### Questions for the owner

- Which schema language should the manifest `config` field use for boot
  validation?
- Should plugin log lines identify the acting principal? If so, how should the
  logger get that principal?

## Lifecycle and crashes (provisional)

Load is the entry import. A plugin is ready after `init` succeeds. A plugin
may declare `unload()` as an own function on its definition. Core awaits it
with the definition as `this`.

`await core.stop()` stops new emits and scope calls and unloads started
plugins one at a time in reverse start order. Repeated calls return the same
promise. Core logs unload failures and records `{ name, reason }` in
`core.unloadErrors`. It continues with the next unload.

Stop and start core again to apply plugin changes. Starting again in the same
process rescans manifests and finds new entry paths. Restart the process to
pick up edits to modules Bun already imported.

Core handles errors from `init`, scope methods, hooks, `run`, and `unload`
at each call. Core leaves process-wide error handlers to the host. A host can
call `await core.crash(name, reason)` for a started plugin. Core records the
crash in `core.crashed` as `{ name, reason }`, using the error message or
reason string when available. Calls for a plugin that has already left the
registry reject.

Crash revokes the plugin's handles and removes its providers, consumers, and
hooks before unload. A registry entry disappears once it has neither providers
nor consumers. `core.plugins` lists the plugins still started. If a scope loses
its last provider, core also takes down plugins that require that exact ref.
After the first plugin, core takes down the first plugin by name among those
that have lost a requirement until there are none left. Each dependent's report
gives the lost scope and provider. Plugins that only want a lost scope
keep running. Their calls to that ref reject while it has no provider.

Crash and stop await unloads in order, including when their calls overlap.
Each emit already in progress keeps its original hooks and principal stamps.

### Questions for the owner

- What triggers a refresh if v2 is restart-only?
- How should the host attribute a stray error to a plugin and decide when to
  call `crash`? How should core handle a hung plugin?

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

## Events and hooks (provisional)

`context.emit(ref, event, data, run?)` rejects unless the calling plugin has
started and provides that exact ref. Event names are opaque non-empty strings.
Core routes by exact ref and event name. It passes `data` by reference without
reading, copying, freezing, or changing it.

`PluginDefinition.hooks` maps declared own keys to objects with optional own
`pre` and `end` functions. Core checks for an exact match with the manifest
after import and before `init`. Hooks register after a successful `init`.
A hook needs no `require` or `want` entry for its scope.

Core uses the hooks registered when `emit` starts. It starts all matching pre
hooks before waiting for them, with no priority. Each gets the same envelope
with `scope`, `event`, `emitter`, and `data`.
Returning `{ cancel: true, reason? }` skips `run` after all pre hooks finish.
The optional `reason` is a string. If no hook cancels, core awaits
`run(envelope)` if supplied. How concurrent pre edits combine is open.

Core starts all matching end hooks before waiting for them. They get
`{ envelope, cancelled, cancels, result? }`. Core stamps `emitter` and each
`by` with `plugin:<name>`. The envelope and entries with `by` are frozen and
have no prototype. `emit` resolves with `{ cancelled, cancels, result, errors }`.
The `cancels` and `errors` lists are sorted by principal.

A pre failure cancels with the error message as its reason. An end failure
adds `{ by, message }` to `errors`. A run failure puts its message in `runError`
for end hooks, then `emit` rejects with the original error after they finish.
