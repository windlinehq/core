# Plugin configuration

Core owns one `<windline-home>/config.toml`. Each top-level table is keyed by a
plugin's canonical manifest name:

```toml
[example-plugin]
model = "small"
timeout = 30
```

Core parses the file at startup, validates each started plugin's slice against
its manifest schema, and gives the plugin an immutable snapshot through
`context.config.get()`. Core does not insert schema defaults. A schema `default`
is only a hint for a client when no value has been configured.

Core watches the home directory, so edits made by `windline config set`,
`windline config unset`, an editor, or an atomic file replacement can reload
while the runtime is active. Core applies accepted changes to fields marked
`live: true`. Other changed fields are saved to disk and appear in
`restartPending`; active plugins keep using their previous values until restart.
If parsing, JSON Schema validation, or a plugin's `config.validate` rejects a
file update, Core keeps the last accepted state and logs that the update was
ignored. Fix the file to trigger another reload.

## Upgrading from SDK 0.2

Upgrade Core and the plugins together before restarting Windline. SDK 0.3
replaces the settings scope with a config handle. Old plugin settings files
are ignored. Back them up and move the preferences you want to keep into
each plugin's table in `config.toml`. Check `windline schema <plugin>` for
the current keys and run `windline config validate` before restarting.

For example, Agent's `defaultModel` and `utilityModel` accept inline tables
with `provider`, `model`, and optional `effort` and `fast` values. The Codex
user preference for disabling native tools is now `userDisableCodexTools`.
The separate `disableCodexTools` key enforces an operator restriction.

Keep credentials out of editable fields. Configure a secret reference or
the plugin's environment variable for any keys previously saved in a
settings file. Check that the new credential works before retiring the old
copy. Grant access to the new `config.plugins` permission nodes below,
including any applicable issuer and bound plugin accounts. Legacy grants
do not transfer automatically.

## Declaring editable fields

The manifest's `config` field is a JSON Schema 2020-12 object schema. Only
top-level properties with `x-windline.editable: true` are exposed for client
editing. They are edited as whole top-level values, including nested fields.
Other properties remain available to the plugin through `context.config.get()`
but do not appear in the public config schema or returned values.

```json
{
  "name": "example-plugin",
  "entry": "main.ts",
  "config": {
    "type": "object",
    "properties": {
      "model": {
        "type": "string",
        "title": "Default model",
        "default": "small",
        "enum": ["small", "large"],
        "x-windline": {
          "editable": true,
          "live": true,
          "group": "Inference",
          "control": "select",
          "options": "models"
        }
      },
      "max-results": {
        "type": "integer",
        "minimum": 1,
        "x-windline": { "editable": true, "live": false }
      },
      "api-key": { "type": "string", "writeOnly": true }
    },
    "additionalProperties": false
  }
}
```

The public schema includes only editable properties and local `$defs` they
reference. Core omits fields marked `readOnly` or `writeOnly`, password-like
formats, and fields with secret, credential, token, or API key names. Keep
credentials, raw secrets, privileged values, and operator restrictions out of
editable schema metadata and descriptions. Prefer references managed by a
`secret@1` provider when a plugin needs a credential.

`live: true` means the plugin can use a committed value immediately. It does
not make the field editable by itself; file-only settings can use `live: true`
without `editable: true`. If a patch changes live and restart-only fields
together, Core validates both the stored candidate and the effective active
configuration before writing.

## Runtime API

`context.config.get()` returns the plugin's current active snapshot. It is a
deep-frozen record with no prototype. A plugin can subscribe to changes to its
own active values and to value-free invalidation notices from other plugins:

```ts
const stopChanges = context.config.onChange((next, previous) => {
  rebuildClient(next);
});

const stopInvalidations = context.config.onInvalidate((plugin) => {
  refreshPluginStatus(plugin);
});

// Call after dynamic options or status change without changing config values.
context.config.invalidate();
```

Core removes subscriptions when a plugin unloads or Core stops. Config commits
automatically invalidate that plugin's description. `invalidate()` sends no
config values and does not cause recursive invalidation notifications.

### Nested settings and plugin-owned edits

For a channel plugin, use maps for guilds and channels and an array for a
list of senders. This example illustrates the data model for a hypothetical
plugin named `example`.

```toml
[example]
allowFrom = ["123"]

[example.guilds.123.channels."*"]
requireMention = true

[example.guilds.123.channels.456]
requireMention = false
systemPrompt = "Reply when someone asks about this project."
```

String path segments preserve IDs exactly. A plugin chooses how to combine
defaults with channel-specific values. Core treats `*` literally. Use
`??` for fallback so that an explicit `false` wins.

```ts
const guild = ["guilds", guildId, "channels"] as const;
const channel = [...guild, channelId];
const config = context.config;
const requireMention = config.getPath([...channel, "requireMention"])
  ?? config.getPath([...guild, "*", "requireMention"])
  ?? true;
```

After startup, a plugin can edit its own installation settings using the
service account attached to its plugin principal. Grant that account
`config.plugins.example.write`. The top-level field (here `guilds`) must
be editable and pass the same sensitive-field filters as the client API.
Use `"x-windline": { "editable": true, "live": true }` on it if new
bindings should be visible immediately. Client edits on behalf of a user
still require that user's token. Never let a message supply an arbitrary
config path or use a wildcard as proof of a sender's identity.

For a first message, check the sender and channel policy first. Serialize
session creation per conversation and recheck the binding inside that
operation. Save only the `sessionId` leaf, keeping any channel settings:

```ts
const path = [...channel, "sessionId"];
const created = await config.set(path, sessionId, { ifAbsent: true });
const boundSession = config.getPath(path);
```

`ifAbsent` protects the stored binding. It cannot undo a duplicate session
created before the write. If `created` is false, use the existing binding.
A DM can use the same pattern under `["dms", dmChannelId, "sessionId"]`.
For a high volume of automatic bindings, consider a plugin database. The
installation file has a 1 MiB limit.

`getPath` reads the same frozen, context-aware snapshot as `get()` and
returns `undefined` for a missing key. `set` and `unset` act on the
latest stored installation values, independent of context overrides.
Each edit runs through Core's config queue, validation and atomic file
replacement. A no-op returns false. Removing a missing path throws.
Restart-only values stay pending until reload. Do not start another write
from a validator or change listener inside a config transaction.

```ts
await config.set(["allowFrom", 0], senderId);
await config.unset(["allowFrom", 0]);
```

An index at the end appends. Removing an item shifts later items down.
Missing parents are created as maps for string keys or arrays for numeric
indices. Sparse writes and descent through a scalar fail.

### Settings clients

The same handle provides a token-checked client API:

```ts
const plugins = await context.config.list(userToken);
const description = await context.config.describe(userToken, "example-plugin");
const draft = { model: "large" };
const choices = await context.config.describe(userToken, "example-plugin", draft);
const saved = await context.config.patch(userToken, "example-plugin", description.revision, draft);
```

`list` returns accessible plugins with editable fields or runtime descriptions.
Use `list(userToken, { includeTitles: true })` to get each plugin ID and its
schema title for navigation without loading values or calling dynamic descriptions.
The title defaults to the plugin ID when the schema omits it.

Supplying a draft to `describe` previews dependent options and displays. The
returned `values` still reflect the file. Keep the original revision until
the user saves or discards their changes. In a patch, omitted keys stay
untouched and `null` removes a top-level key, restoring the plugin's fallback.
When `isConfigValidationError(error)` returns true, the proposed changes
were rejected before writing. Keep the draft so the user can correct it.

Every call checks the user's token and the calling plugin's principal. The
permissions are `config.plugins.<encoded-plugin>.read`, `.write`, and
`.action.<encoded-id>`. Use `configPermissions.read(plugin)`,
`configPermissions.write(plugin)`, and `configPermissions.action(plugin, id)`
from the SDK to build nodes. A write requires both read and write permission.
Core serializes edits and revisions, checks the expected revision, verifies the
current on-disk plugin slice before writing, and rechecks permissions after
asynchronous validation.

## Dynamic options and actions

`PluginDefinition.config` can supplement the static manifest schema:

```ts
export default {
  config: {
    validate(values) {
      if (typeof values.low !== "number" || typeof values.high !== "number") {
        throw new Error("Low and high must be numbers.");
      }
      if (values.low > values.high) throw new Error("Low must not exceed high.");
    },
    describe({ values, userId }) {
      return {
        options: {
          models: listModelsFor(userId).map((value) => ({ value, label: value })),
        },
        actions: [{
          id: "reconnect",
          title: "Reconnect",
          confirmation: "Replace the current connection?",
        }],
      };
    },
    async action({ id, values, userId }) {
      if (id === "reconnect") await reconnect(values, userId);
    },
  },
  init(context) {
    const current = context.config.get();
  },
};
```

`validate(values)` runs before a client commit and before Core accepts a file
reload. Keep it pure and throw a safe user-facing message for invalid
combinations. `describe({ values, userId })` may provide dynamic options,
displays, or actions. The `options` object is keyed by the
`x-windline.options` ID. Treat draft values as untrusted and make descriptions
free of credentials and raw secret values.

An action runs only if it was announced by the latest committed description and
the user has both read and that action's permission. The `writable` flag
only controls field edits. For example, an operator can grant permission to
reconnect without allowing file changes. If the action has a `confirmation`
message, the client must confirm before calling it. Optional action input is a
JSON object schema; `writeOnly` inputs are transient and must be masked by the
client. Core validates input, never writes it to `config.toml`, and never
includes it in the returned description.

## CLI

`windline config show`, `set`, and `unset` read or edit `config.toml` directly.
`windline config validate` parses the file and validates installed plugin
slices against manifest schemas. `windline schema` prints full manifest schemas for
operators, including file-only fields. A running Core notices manual and CLI edits through its
file watcher.

### Plugin setup commands

A plugin's `run` entry point receives `setupConfig` when Core dispatches a
local CLI plugin command, including through the interactive menu. It can
patch that plugin's client-editable fields and top-level fields explicitly
marked `"x-windline": { "setup": true }`. For example, declare a file-only
secret reference with `writeOnly: true` and `setup: true`, then save the
reference returned by the secret provider.

```ts
async function run({ setupConfig }: PluginRunInvocation) {
  if (!setupConfig) throw new Error("Run setup from the local Windline CLI.");
  const tokenSecret = await configureSecretReference();
  await setupConfig.patch({ tokenSecret });
}
```

The patch returns no config values. Omitted keys stay untouched, and `null`
removes a key. Setup metadata does not grant public editing or context
override access. The usual validation and live-update rules apply. Setup
validation errors omit details that could contain file-only values.

Core checks the root CLI token and, when the plugin principal is bound to an
account, that account's config read and write permissions. Core rechecks
access before saving and rejects a changed binding. The patch uses the
revision from when `run` began and rejects changes to fields that already
differ between the stored and active configuration. Submit related fields
together in one patch. If setup reports a stale revision, restart the
command with the current configuration. Await the patch inside `run` so it
completes before the capability expires.

## Config contexts in SDK 0.3.2

A plugin can create a named set of overrides and activate it around a callback.
The owner decides when it applies. Core has no project, session or scheduling
rules. The receiving plugin reads its effective values with the same
`context.config.get()` it uses for installation settings.

Only top-level properties explicitly marked editable, live and contextual can
participate. The usual sensitive-field exclusions apply. Choose preferences
that can vary safely between simultaneous calls. Keep credentials, access rules,
approval policy and shared resource configuration out of contexts.

```json
{
  "type": "integer",
  "minimum": 1,
  "x-windline": { "editable": true, "live": true, "contextual": true }
}
```

The following plugin uses a saved reading preference and temporarily narrows
it for one call. The Files plugin must be installed and the owner must have
permission to override Files.

```ts
const config = context.config;
const work = await config.createContext({ id: "work", title: "Work", persistent: true });
await work.patch("windline-files", { defaultReadLines: 500 });

const brief = await config.createContext({ id: "brief" });
await brief.patch("windline-files", { defaultReadLines: 80 });

await config.run([work, brief], async () => {
  // Files reads 80 lines by default on calls made here.
  await readFiles();
});

await work.patch("windline-files", { defaultReadLines: null });
```

A context starts empty. Later layers replace earlier values for the same key,
including entire arrays and objects. A nested run appends its layers to the
current stack. Patching a key with `null` removes it from that layer. Omitted
keys stay unchanged. Core checks each patch against the active installation
and validates the combined values again before entering the callback. When
a target plugin is removed, clear all its overrides with a single patch of
null values or delete the context before using it again.

### Ownership and storage

Every plugin can override eligible fields of its own. To override another plugin,
bind the owner plugin principal to a service user and grant that user
`config.plugins.<encoded-target>.override`. Use `configPermissions.override(target)`
to build the node. Core checks this permission when writing and activating the
layer and when resuming captured work. It grants no tool, inference or installation
editing rights. Plugins accepting requests from users must also authorize those
requests. Keep context handles private to the owning plugin.

By default each call creates a fresh in-memory handle. A persistent context
is keyed by owner plugin name and ID in `<windline-home>/data/config-contexts.sqlite`.
Creating one again reopens the saved context with its original title. Use
`getContext(id)` or `listContexts()` for saved contexts. The handle exposes its
own frozen `overrides`, a `revision`, and `delete()`. Concurrent writes or
deletion invalidate older handles. Reopen, review changes and retry after a
conflict. Pass the revision from the start of an edit as the third argument to
`patch` if the handle is shared. Context edits never write to `config.toml`.

### Execution and queues

An outer run freezes the active configuration of all loaded plugins. Changes
to layers and installation settings affect future runs. Concurrent executions
are isolated, including across awaits and in-process scope calls. Inside the
receiving plugin, `context.config.explain("defaultReadLines")` returns the
value and the winning layer's owner, ID and title under `source`. An absent
source means the value comes from the installation or is unset. Plugins still
supply their own defaults. Read configuration per operation to observe overrides.
The settings client API and change listeners operate on installation settings.

Async work started within a callback can outlive it. When a worker drains
requests from multiple callers, capture the execution at enqueue time, even
for requests with no active contexts.

```ts
const execute = context.config.capture();
queue.push(() => execute(() => processRequest(request)));
```

An empty capture restores ordinary live settings. Captures are process-local.
For work resumed after restart, reopen the owner's persistent contexts by ID
and run them explicitly. Never accept arbitrary context IDs from an untrusted
caller without checking that caller's access.
