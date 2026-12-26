# Plugins

This document describes the plugin manifest format, entry module contract,
startup rules, scopes, events, permissions, tokens, and lifecycle behavior
implemented by core.

## Manifest

Core scans directories under the Windline home `plugins/` folder for a regular
`windline.json` file. A plugin directory can be a symlink to a working
folder. The link name must match the manifest name. Core skips dangling
links and links into the home's `data/` directory. It rejects manifest
links and requires the resolved entry to stay within the plugin directory.
See [Installing plugins](./CLI.md#installing-plugins).
Each manifest is a JSON object with these fields.

- `name` must match the plugin folder name and pass the data directory name rule.
- `shortname` is optional. When present, it is a CLI identifier that starts
  with a lowercase letter and contains only lowercase letters, digits, and
  hyphens. The names `list`, `install`, and `run` are reserved. The CLI uses
  it as an alternate plugin identifier. It does not change the plugin's
  identity, folder, permissions, config slice, or scope addressing.
- `entry` is a relative path to a `.ts` or `.js` file. Both the path and its
  resolved target must stay inside the plugin folder and use one of those
  extensions.
- `provides`, `require`, and `want` list scope references such as `example@1`.
  Scope names start with a lowercase letter and use lowercase letters, digits,
  and hyphens. Versions are positive decimal integers without leading zeros.
  A plugin cannot require or want a scope and version it provides itself.
- `hooks` lists keys like `example@1:ExampleEvent`, or one of the built-in core
  event keys (`core:PluginKIA`, `core:PluginMIA`, `core:PluginUnloaded`,
  `core:PluginPreLoad`, `core:PluginLoaded`, `core:PluginPostLoad`).
  For scope hooks, the first colon separates a valid scope ref from a non-empty
  event name.
- `permissions` lists non-empty strings. Core stores them as declared and does
  not auto-grant them at startup.
- `config` is an optional JSON Schema 2020-12 object for the plugin's config
  slice.

Omitted lists default to empty. Each list must have unique entries. Unknown
top-level fields are errors.

## Startup

Core checks all manifests and entry files, then checks scope cardinality before
opening the core SQLite database and creating `data/<name>/` for each valid
plugin. Core imports each eligible entry in the core process. The entry module
exports an object with an `init(context)` method as its default export. Core
awaits `init`.

The context passed to `init` contains:

- `name`, `dataDir`, `missingWantedScopes`, and `config`
- `log(message)`
- `scope(ref)` for single-provider scopes
- `scopes` (`providers(ref)`, `call(ref, providerName, method, ...args)`, `as(suffix)`)
- `permissions` (`check(...)`, `checkBoth(...)`, `mintTokenNode(...)`, plus permission-gated admin helpers for users, groups, principals, auth attachments, grants, and denies)
- `tokens` (`mint(...)`, `verify(...)`, `revoke(...)`, `revokeProviderTokens(...)`, `signDelegation(...)`, `verifyDelegation(...)`, `revokeDelegation(...)`)
- `cliInvocation` (optional boolean, set to `true` only when Core starts specifically to dispatch a CLI plugin command)
- `emit(ref, event, data, run?, options?)`

Plugin authors can import these types from `@windline/sdk`.

A plugin is eligible once every required scope has a started provider for its
exact name and version. Each successful `init` registers the plugin for every
scope in `provides`.

Core tries to start all providers of a wanted scope in the same batch before
the consumer, so its `init` can call a named provider. If no plugin can make
progress, Core ignores providers whose requirements are still unmet, then
breaks optional cycles in batch order (plugin name order at startup).
Missing or failed wanted providers never prevent a plugin from starting.
Check `context.missingWantedScopes` again after a plugin change to see which
wanted scopes still lack a provider.

When no further plugin can start, core rejects each remaining plugin and lists
its missing required scopes. This includes cycles that have no started provider
for a required scope. Core also reports errors in manifests, data directory
creation, imports, scope implementations, hook declarations, event schema
declarations, config schema validation, and `init`, then continues starting
eligible plugins.

`startCore(options)` accepts `home`, `log`, `checkTimeoutMs`,
`scopeCallTimeoutMs`, `drainTimeoutMs`, `tokenDefaultTtlMs`, `tokenMaxTtlMs`, `now`, and
`cliInvocation`. It returns the resolved `home`, `dbPath`, started `plugins`, `rejected`,
`crashed`, `unloadErrors`, scope registry lookups, host `permissions` and
`tokens` handles, `getRootCliToken()`, `runPlugin(name, args)`, `stop()`,
`unload(name, reason?)`, `mia(name, reason)`, `crash(name, reason)` and the
methods below.

## Live plugin changes

Host applications use the installed plugin's canonical name. Await each call
before relying on the new set of providers.

| Method | Effect |
| --- | --- |
| `core.load(name)` | Starts a newly installed plugin in the current process. |
| `core.disable(name)` | Stops the plugin and keeps it disabled after restart. |
| `core.enable(name)` | Turns the plugin back on and retries plugins waiting for its scopes. |
| `core.reload(name)` | Reads the manifest and plugin source again and starts the plugin with the new code. |

If a required scope loses its last provider, Core also stops the plugins
that require it. A plugin that merely wants that scope stays active. Use
`core:PluginPostLoad` to refresh choices after a batch and `core:PluginUnloaded`
to remove unavailable choices. A plugin that starts halfway through a batch
can read the full provider list even if it missed an earlier load event.

Disable and reload wait up to 10 seconds for outstanding scope calls by
default. Hosts can set `drainTimeoutMs` between 1 and 25,000 milliseconds.
On timeout, the plugin stays active and accepts calls again. If the new
code fails after teardown, fix the plugin and retry the reload. Core
does not restore the previous version automatically. Release any
other resources you own in `unload()`, including timers, sockets and background
workers. Keep partially initialized resources local until startup succeeds
and clean them up if `init` fails.

Reload reads the plugin's own files, including local imports. Restart the
runtime after updating third-party dependencies or Core. If a module imports
a missing export, Bun can keep the broken module in memory. Fix that import
and restart the runtime.

## Config and logger

Core and the CLI own the home root's `config.toml`. Each top-level TOML table
is a plugin's config slice. Core reads the file at startup and watches the home
directory for edits, including atomic replacements. A plugin reads its current
deep-frozen active values with `context.config.get()`. TOML dates and times are
copied as ISO strings. See [Plugin configuration](CONFIGURATION.md) for live
reload, editable schema fields, permissions, validation, and dynamic actions.

When a plugin manifest declares `config`, Core validates its slice against that
JSON Schema 2020-12 schema before calling `init`. A malformed slice rejects
that plugin while other valid plugins continue starting. `core.schemas()` and
`windline schema` expose complete manifest schemas to the operator. The
token-checked client API returns only editable fields and their definitions.

`context.log(message)` accepts a string and calls the configured log function
with one line in the form `plugin <name>: <message>`. Core binds the name when
it creates the logger and writes control characters and Unicode line separators
as `\uXXXX` escapes. The logger throws `TypeError` for a message of any other
type. It works during `init` and throws after a failed start, crash, unload, or
stop.

Core also reports scope methods that throw or reject and hooks that throw,
reject or time out. These lines identify the provider and operation. They
omit caller suffixes, arguments, payloads and exception messages. Use
`context.log` for failures returned as values and for recovery paths that
would otherwise be invisible. Keep credentials and request content out of
diagnostics.

## Scopes

The SDK exports a read-only `scopes` catalog. Each entry has `name`, `version`,
and `cardinality`:

- Single-provider (`"single"`): `agent@1`, `context@1`.
- Multi-provider (`"multiple"`): `auth@1`, `inference@1`, `tools@1`, `secret@1`.

An unlisted scope name defaults to `"single"`. Cardinality applies to the scope
name across versions. One plugin can provide `agent@1` and `agent@2`. If two
valid manifests provide any versions of a single-provider scope, `startCore`
throws an error naming the scope and both plugins before any plugin is imported
or initialized. Multiple plugins may provide any `"multiple"` scope at the same
time.

### Registry and addressing

`core.providers(ref)` and `core.consumers(ref)` list plugin names in startup
order. `core.listScopes()` returns `{ ref, providers, consumers }` entries in
registration order.

For single-provider scopes, `context.scope(ref)` returns a `ScopeHandle` bound
to the calling plugin principal (`plugin:<name>`). Calling `handle.call(method, ...args)`
on a multi-provider scope without naming a provider fails with an error directing
the caller to `context.scopes.call`.

For multi-provider scopes (or named single-provider calls), plugins use
`context.scopes`:

- `context.scopes.providers(ref)` returns the started provider plugin names for
  `ref`, stably sorted by plugin name.
- `context.scopes.call(ref, providerName, method, ...args)` dispatches to the
  named started provider through the same core dispatch and caller stamping. The
  ref must be declared in `require` or `want`, and calling a provider that is
  not started for that ref fails with a clear error.
- `context.scopes.as(suffix)` returns a new `ScopesHandle` with nested caller
  principal `plugin:<name>:<suffix>`, repeatable just like `handle.as(suffix)`.

### Implementing a scope

A plugin that provides scopes exports a `scopes` object on its
`PluginDefinition`. Each own key is an exact ref from `manifest.provides`,
and its value is an implementation object with own function properties. Core
checks refs and implementations after import and before `init`.

Core stamps every scope call with a frozen null-prototype `CallInfo` object
`{ caller }` as the first argument to the provider method.

## Events and hooks

`context.emit(ref, event, data, run?, options?)` rejects unless the calling
plugin has started and provides that exact ref. Providers may declare JSON
Schema 2020-12 event schemas in `PluginDefinition.eventSchemas` (keyed by
`"<scopeRef>:<eventName>"` for scopes they provide) or pass `{ schema }` in
`options`. Providers may also declare per-event editable field lists in
`PluginDefinition.editableFields` (using the same `"<scopeRef>:<eventName>"`
keys) or override them per emit with `{ editableFields }` in `options`.

Each `editableFields` entry is an array of RFC 6901 JSON Pointers (`""` for the
whole payload, or strings starting with `"/"`, using `~0` for `~` and `~1` for
`/`). Malformed pointers or escapes are rejected at declaration or emit time.
A listed pointer allows edits to that field and any nested field beneath it;
arrays are diffed as whole values, so listing an array pointer allows replacing
that array. Omitting `editableFields` allows editing any non-authority field,
while an explicit empty list (`[]`) rejects every edit. Lists that include
authority fields, `""`, or `"/authority"` are accepted at declaration time, but
the authority fields (`caller`, `ownerUserId`, `delegation` at the root and
inside a root `authority` object) remain locked.

`PluginDefinition.hooks` maps declared own keys to objects with optional own
`edit`, `check`, `pre`, and `end` functions. A hook cannot declare both `pre`
and `check`. Core checks for an exact match with `manifest.hooks` after import
and before `init`.

### Pre-hook pipeline (`edit` and `check`)

1. All `edit` hooks run concurrently with no plugin ordering. Each editor
   receives an isolated mutable draft created via `structuredClone` from the
   original payload snapshot. Payload objects must clone to plain records or
   arrays. Core rejects values such as maps and dates whose contents can still
   change after freezing. Core copies each draft when its editor finishes.
2. Core computes a structural diff of each draft against the original snapshot.
   No-op writes count as no change. Disjoint effective changes merge cleanly.
   Core rejects overlapping changes to the same path, ancestor and descendant
   paths, concurrent edits to the same array (arrays are atomic), edits to
   paths outside `editableFields` (both per draft and again on the final merged
   value), and any mutation of the authority fields `caller`, `ownerUserId`, or
   `delegation` (at the payload root, beneath root authority fields, or under a
   root `authority` object).
3. If an event schema is declared, core validates the merged payload against
   that JSON Schema 2020-12 schema.
4. Core makes a defensive copy and deeply freezes the approved payload, then
   runs all `check` hooks (and any legacy `pre` hooks) concurrently with no
   ordering. Returning `{ cancel: true, reason? }`, throwing, or exceeding the
   configurable `checkTimeoutMs` (default 30 seconds) fails closed and cancels
   the event.
5. If no stage cancelled, `run(envelope)` executes on the exact approved frozen
   payload.
6. All `end` hooks run concurrently regardless of cancellation or `run` errors,
   receiving `{ envelope, cancelled, cancels, result?, runError? }`.

Legacy `pre`-only hooks on events without `edit` hooks, `check` hooks, or an
event schema remain supported with the same cancel and timeout rules.

## Permissions, tokens, and signed delegations

Core stores users, groups, group memberships, principal attachments, auth
attachments, allow and deny permission lists, hashed tokens, and revoked
delegations in a SQLite database at `data/core.sqlite` inside the Windline home
directory.

- `root` is a hardcoded user that always holds `*`, can never be denied or
  deleted, and can attach to `auth@1` providers like any user.
- Groups contain users only (no nesting).
- Permission nodes use dot-separated segments with optional trailing `.*`
  wildcards matching all descendants, plus bare `*` for everything. Mid-path
  wildcards and malformed nodes are rejected.
- Deny always wins across user and group lists (except for `root`).
- Admin mutations on `context.permissions` and `context.tokens` are gated by
  permission nodes (`permissions.edit`, `users.manage`, `tokens.revoke`, and
  `authentication.<encoded-user>.mintToken` for minting) and enforce
  grant-only-what-you-hold, including group edits, membership changes, and
  removing denies. Issuing a login or attaching an identity also requires the
  target account's grants, including group grants. Access to the root account
  requires `*`.
- Core automatically grants each user `authentication.<encoded-user>.mintToken`
  as a user-level grant when the user is created, and runs a one-time backfill
  for existing users (including `root`) when opening a pre-migration store so
  deliberately revoked grants are not restored on later restarts. Holding
  `authentication.*` covers minting for any user (subject to the target
  account's grants). User IDs are encoded into one node segment by leaving
  ASCII letters, digits, and `-` literal and encoding every other UTF-8 byte
  (including `_`) as `_` plus two uppercase hex digits (for example `"a@b"`
  becomes `"a_40b"` and `"a_b"` becomes `"a_5Fb"`). Plugins build the node with
  `context.permissions.mintTokenNode(userId)`, and core exports
  `encodeUserIdSegment`, `decodeUserIdSegment`, and `mintTokenPermissionNode`.
- Opaque random login tokens (`wlt_...`) are stored as SHA-256 hashes with
  configurable default (24 hours) and maximum (30 days) TTLs and manual
  revocation.
- Signed delegations (`wld1.<payload>.<signature>`) are signed by core with an
  Ed25519 key stored at `data/core-delegation.key` (mode `0o600`). Signing a
  delegation requires a valid user login token. Verification checks signature,
  validity dates, revocation, user existence, and delegated plugin or caller match.
  Delegations are reusable until expiry or revocation. Revoking the signing
  token or deleting its user also invalidates its delegations.
- Cross-plugin checks through `context.permissions.check(...)` consider both
  the verified user (from the delegation or token) and any user attached to the
  calling plugin principal or its parent principals. Pass the stamped caller
  when checking a delegation received through a scope call. Host permission
  checks require an explicit caller for delegations. Delegated admin operations
  require the named plugin's context.
- Two-user intersection checks use `context.permissions.checkBoth({ permissions, first, second })`
  (also available on `core.permissions`). `permissions` must be a non-empty
  array of valid permission nodes, and `first` and `second` use the same
  credential fields as `check` without `permission`. Both subjects must hold
  every listed node under the same single-user rules (deny lists, group grants,
  caller restrictions, and single-hop delegation subsets). Failed credentials
  return `{ allowed: false, reason }` instead of throwing; permission denials
  also include `deniedUserId` and `deniedPermission`. Background plugins should call
  `checkBoth` when scheduling and again at delivery with the session write
  node plus the action's permission nodes.

## Lifecycle and built-in events

A plugin may declare optional own `unload()` and `run(invocation)` functions on
its `PluginDefinition`.

When Core invokes `run(invocation)`, `invocation` includes `{ args, userId, token, context, cli?, setupConfig? }`.
The optional `cli` field (`PluginCliHost` in `@windline/sdk`) provides shared
terminal helpers: `interactive`, `ui`, `io`, `prompts`, `parseHelpTopic`,
`renderHelp`, `browseMenu`, `withProgress`, `terminalLine`, `badge`,
`keyValues`, `table`, `emptyHint`, `readStdinText`, `isCancelled`,
`formatError`, `printUsageError`, and `printError`. Keep `invocation.cli`
optional in plugin code and fall back to plain stdout/stderr output and
non-interactive argument parsing so the plugin still runs on older Core builds.
Plugins without a `run` method still get a read-only overview from Core when
invoked with `--help` (or with no arguments on a TTY).

When the CLI starts Core to dispatch a plugin command (whether typed directly or
selected through interactive prompts), Core sets `context.cliInvocation = true`
on every started plugin's context. Runtime starts (`windline runtime`) and
programmatic `startCore()` calls leave `cliInvocation` unset. Plugins that bind
network listeners, open upstream event streams, or run background schedulers
should check `context.cliInvocation` in `init` so CLI invocations do not collide
with or duplicate work owned by a running runtime, while keeping `run()` and
cleanup hooks operational.

### Guided setup

To offer `windline plugin <name> setup`, add `setup` to the plugin's own
command list and handle it in `run`. Core passes the arguments through as
for any other plugin command. Render help before reading input. Ask questions
only when `cli?.interactive` is true and show what will change before asking
for confirmation. Use `cli.prompts.password` for secret input and store a
reference to the secret in configuration.

The local CLI supplies an optional `invocation.setupConfig` for the duration
of `run`. Check for it before creating secrets or starting other work that
depends on the save. Use `await invocation.setupConfig.patch(changes)` to
save the plugin's own settings together. See
[Plugin setup commands](CONFIGURATION.md#plugin-setup-commands) for field
declarations, permission checks and handling concurrent edits.

### Core events

Core emits three built-in lifecycle events with payload
`{ plugin, scopes, severity: "fatal" | "minor", reason }`:

- `core:PluginKIA` when a plugin crashes through `core.crash(name, reason)` or
  is taken down transitively after losing a required scope.
- `core:PluginMIA` when a plugin is reported unresponsive through
  `core.mia(name, reason)` or when a scope call exceeds an optional
  `scopeCallTimeoutMs`.
- `core:PluginUnloaded` when a plugin unloads cleanly through
  `core.unload(name, reason?)` or `core.stop()`.

`severity` is `"fatal"` when the plugin was the only active provider of any
scope it provided, and `"minor"` otherwise. Plugins hook these events by
listing the hook keys in `manifest.hooks` and implementing `end` or `check`
handlers in `PluginDefinition.hooks`.

Core also emits plugin load events during startup and hot-load batches. Before
each entry import and `init`, `core:PluginPreLoad` carries
`{ plugin, scopes }` to observers that are active at that time. After a plugin
has initialized and its scopes and hooks are registered, `core:PluginLoaded`
carries the same fields to active observers, including the newly loaded plugin
itself. Once each batch finishes, `core:PluginPostLoad` is sent once to active
observers with `{ plugins, failed }`, listing the successful and failed plugin
names in that batch. `plugins` and `failed` are empty arrays when a batch has
no successes or failures, respectively.

`await core.stop()` stops new emits and scope calls, unloads started plugins in
reverse start order, emits `core:PluginUnloaded` to snapshotted listeners, and
closes the SQLite database.

## Provider logins and sign-out

See [provider-defined sign-in forms](AUTH.md) for discovery, rendering and
additional login challenges.

After verifying credentials, an `auth@1` provider resolves the attached user
and supplies the verified external ID when minting a login.

```ts
const userId = context.permissions.resolveAuthAttachment(context.name, externalId);
if (userId === null) throw new Error("Login failed.");
const login = context.tokens.mint({ userId, externalId });
```

Core records the provider's canonical plugin name from its manifest.
The identity must belong to the target user. If a provider omits
`externalId`, Core can infer it only when the user has exactly one
attachment to that provider. The normal mint permission checks still apply.
A token minted for the same user using a provider token or its delegation
keeps the original binding. Token labels carry no authority.

For a password change or a provider sign-out, call
`context.tokens.revokeProviderTokens({ userId, provider: context.name, externalId })`.
Omit `externalId` to cover every identity the user has on this provider.
The return value counts newly revoked tokens. Repeating the operation
without new logins returns zero. This operation preserves identity links.

An `auth@1` provider can revoke its own logins without supplying an actor.
A user can supply their raw token as the actor to revoke their own logins.
Other callers need `tokens.revoke`. An authorized
`context.permissions.detachAuth(provider, externalId, actor)` automatically
revokes the matching tokens in the same transaction that removes the link.
Reattaching an identity never restores revoked tokens. Provider sign-out
leaves unrelated logins, legacy tokens without attribution and the root
CLI token alone.
