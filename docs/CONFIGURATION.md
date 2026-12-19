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
