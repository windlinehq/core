# @windline/sdk

TypeScript scope contracts, core runtime types, and permission node helpers for Windline plugins.

Windline core is a plugin runtime and carries calls and events without knowing what sits inside each scope. `@windline/sdk` is the shared package that defines those scope contracts so core and plugins agree on method shapes, event payloads, error codes, and permission nodes.

## Installation

```sh
bun add @windline/sdk
```

Or with npm:

```sh
npm install @windline/sdk
```

## Collection settings in 0.7.3

Add `collection` inside a field's `x-windline` metadata to edit repeated
objects in Settings. Keep `control: "json"` as a fallback for older clients.
The stored value and Core's revision checks stay the same.

```json
{
  "editable": true,
  "control": "json",
  "collection": { "itemTitle": "Route", "labelFields": ["spaceId", "senderId"] }
}
```

Arrays use the object schema in `items`. Maps use an object schema in
`additionalProperties` or a single `patternProperties` rule. Set `keyTitle`
for manual entry and `options` for labels and suggested IDs. In a nested map,
`"options": "channels.{key}"` selects the containing entry's option list,
such as `channels.123`. IDs stay strings.

To support inheritance, declare a fixed property such as `"*"` in
`properties` and set `collection.defaultsKey` to its name. An absent override
inherits the matching field. Explicit false and empty text remain overrides.
Use `control: "session"` on a session ID string inside an entry, or
`lines: true` on a top-level list of single-line strings.

## Guided plugin setup in 0.7.2

During a local CLI command, a plugin can use
`await invocation.setupConfig.patch(changes)` to save its own editable
settings and top-level fields marked `"x-windline": { "setup": true }`.
Check that `invocation.setupConfig` is available before asking for input.
Older hosts and programmatic runs may omit it. Core rejects the save if
the settings changed while the operator was answering prompts.
See [plugin setup commands](https://github.com/windlinehq/core/blob/main/docs/CONFIGURATION.md#plugin-setup-commands)
for permissions and examples.

## Session ownership in 0.7.1

Agent providers can implement `transferSession(sessionId, newOwnerUserId, { delegation })`.
The method is optional so clients can still use older providers. Windline Agent
requires a root delegation covering `agentPermissions.sessionTransfer(sessionId)` and an existing
non-root recipient. It keeps the session ID, attachments and historical authorship.
See [session transfers](https://github.com/windlinehq/agent#transfer-session-ownership)
for approval settings and channel bindings.

## Nested config in 0.7.0

On a Core host with path support, use strings for map keys and numbers for
array positions. `getPath` reads the same effective values as `get()`.

```ts
const path = ["guilds", guildId, "channels", channelId, "sessionId"];
await context.config.set(path, sessionId, { ifAbsent: true });
const firstSender = context.config.getPath(["allowFrom", 0]);
```

After startup, `set` and `unset` can persist edits within the plugin's own
editable settings when its attached service account has
`config.plugins.<plugin>.write`. Set `live: true` in the field's
`x-windline` metadata to read the change immediately. `ifAbsent` checks the
stored path inside Core's write queue and returns false if it exists.
[Plugin configuration](https://github.com/windlinehq/core/blob/main/docs/CONFIGURATION.md)
covers permissions, validation, arrays and scope overrides.

## Plugin loading in 0.6.0

Subscribe to `core:PluginPostLoad` to refresh a catalog once Core finishes
starting plugins or applying a live change. Its `PluginPostLoadEvent` lists
the names that started in `plugins` and those that could not start in `failed`.
Read the current providers from `context.scopes.providers(ref)`.

For individual plugins, `core:PluginPreLoad` runs before import and
`core:PluginLoaded` runs when the plugin's scopes are callable. Both carry
a `PluginLoadEvent` with the plugin name and provided scopes. The event
keys are available in `CORE_PLUGIN_LOAD_EVENTS`. Upgrade Core before
adding these hooks to a plugin manifest. Older hosts reject unknown hooks.

## Plugin commands in 0.5.1

Core can pass a `PluginCliHost` as `invocation.cli` to a plugin's `run` method.
Use it for help, menus, prompts and terminal output. Keep a plain command path
for hosts that omit it.

When `context.cliInvocation` is true, the plugin is starting for a CLI command.
Skip background work such as starting a web server or polling for jobs.
The running Windline service handles that work.

## Channel senders in 0.5.0

Use a nested scope handle for a verified sender attached to a non-root Windline
user. Pin the expected account on each call. Agent checks the exact caller
stamped by Core, the sender binding and the service account's permissions.

```ts
const principalUserId = ctx.permissions.resolvePrincipal(`plugin:${ctx.name}:${sender}`);
if (!principalUserId || principalUserId === "root") return;
const agent = ctx.scope("agent@1").as(sender);
await agent.call("sendMessage", {
  principalUserId, sessionId, untrusted: true, parts: [{ type: "text", text }],
});
```

This works for createSession, getSession, getSessionMessages, getMessageFile,
getSessionState, sendMessage, getRun and respondToInteraction. Only set
`untrusted: false` for a verified, explicitly trusted owner conversation.
No login token is issued. Upgrade the Agent provider before using this path.
Providers that previously assumed `delegation` was always present on session
reads or interaction responses must now handle or reject principal authentication.
Existing callers can continue supplying a delegation.

## Retrying messages in 0.4.1

Pass a nonblank `idempotencyKey` to `agent@1.sendMessage` when retrying the same
external message. Use the same key from the first attempt onward. Windline Agent
scopes keys to the caller and session. A retry returns the original receipt with
`deduplicated: true`. Only the first submission receives `onDelta` callbacks.
Use `getRun` to check the returned run ID. Upgrade Agent before relying on
deduplication because older providers can ignore the key.

## Migrating to 0.4.0

Scheduling is plugin-owned. The triggers scope, its events and its permission helpers
have been removed. Use Agent's `sendMessage`, `sendInterruption` or `runToolInSession`
with a delegation or a `backgroundContext` of type `BackgroundExecutionContext`.
The background fields are now `backgroundId`, `backgroundOwnerUserId` and `grantId`.
Grant `agent.background.execute` only to trusted plugins that enforce their own
stored grants. Existing trigger permissions do not transfer. Upgrade Agent alongside the SDK.
Tool providers that require owner input should check both the Agent caller and
`request.ownerInitiated === true`.

## Scopes

The exported `scopes` catalog is deeply frozen and lists all six `@1` scopes with their cardinality:

| Scope | Cardinality | Role |
| --- | --- | --- |
| `agent@1` | `single` | Projects, sessions, canonical transcripts, turns, tool orchestration, compaction, and user interactions |
| `context@1` | `single` | System prompt entries, instruction file loading, skills, metadata-only decorators, transform rules, and budget math |
| `auth@1` | `multiple` | User sign-in flows and external identity attachment |
| `inference@1` | `multiple` | Stateless model inference (`run()` with plain messages or `ContextHandoff`), model discovery, and capabilities |
| `tools@1` | `multiple` | Tool discovery, schema definition, and invocation |
| `secret@1` | `multiple` | Plugin and user secret storage, retrieval, metadata lookup, and rotation |

`auth@1` providers can describe sign-in forms and request additional steps.
Use `getAuthForm`, `assertAuthForm` and `isAuthFormPayload` to render and check
the current step. See the [sign-in guide](../../docs/AUTH.md) for examples.

`agent@1` adds optional `getMessageFile(sessionId, messageId, blobId, opts)`
for authorized reads of files attached to a specific message. It returns
base64 data and the stored MIME type and name, or `null` when that message does
not contain the requested file. The optional method keeps older providers
compatible. `UpdateSessionPatch.projectId` supports authorized moves between
projects. Session records can also report a verified `parentRunId`, while
`SessionState.lastRun` and `interactions` help clients restore the latest turn
status and currently pending interaction prompts.

## Live config in 0.3.0

Declare a JSON Schema in the `config` field of `windline.json`. Each top-level
property opts into client access and runtime changes separately.

```json
{
  "type": "object",
  "properties": {
    "region": {
      "title": "Region",
      "type": "string",
      "x-windline": { "editable": true, "live": true, "options": "regions" }
    }
  },
  "additionalProperties": false
}
```

Read `context.config.get()` once at the start of an operation to keep the
same frozen snapshot throughout. Use
`context.config.onChange((next, previous) => { ... })` to update derived state. Apply your own defaults for missing keys.
Schema defaults are hints for clients. A change to a field without `live: true`
takes effect after a restart.

A static field needs no provider code. For dynamic choices, status displays
or actions, add `config` to the plugin definition.

```ts
import type { PluginDefinition } from "@windline/sdk";

export default {
  init(context) {
    context.config.onChange(next => {
      context.log(next.region ? "Region configured" : "Using default region");
    });
  },
  config: {
    describe({ values }) {
      return {
        options: { regions: [{ value: "west", label: "West" }] },
        displays: [{ title: "Region", text: String(values.region ?? "Automatic") }],
      };
    },
  },
} satisfies PluginDefinition;
```

Call `context.config.invalidate()` when choices or status change independently
of the file. Clients use `list(token)`, `describe(token, plugin, draft?)`,
`patch(token, plugin, revision, patch)` and
`action(token, plugin, revision, id, input?, confirmed?)` on the same handle. Client drafts stay local.
A patch replaces whole top-level properties and uses `null` to unset one.
Use `onInvalidate` to refresh a view and check the revision before saving.

Keep secret values and operator policy outside editable properties, including
nested objects. Treat draft values as untrusted and keep `describe` free of
side effects. Advertise actions in `describe` and implement them in
`config.action` using committed values. Use `config.validate` to reject
invalid combinations before a write or reload.

### Model and tool pickers in 0.3.1

Use `"x-windline": { "editable": true, "control": "model", "options": "modelRefs" }`
on a field that selects one model. Return one choice per provider and model
from `describe`. For a field that stores a `ModelRef`, advertise the available
settings alongside the base value.

```ts
import type { ConfigDetails } from "@windline/sdk";

const details = {
  options: {
    modelRefs: [{
      label: "Example",
      value: { provider: "demo", model: "example" },
      efforts: ["low", "high"],
      supportsFast: true,
    }],
    modelKeys: [{ provider: "demo", label: "Example", value: "demo/example" }],
    toolNames: [{ provider: "files", label: "Read", value: "files/read" }],
  },
} satisfies ConfigDetails;
```

The client can add `effort` and `fast` to the chosen reference. Omit `effort`
to use the provider default. A string-valued model field returns its option
value unchanged and has no separate tuning controls.

Use `control: "models"` or `control: "tools"` for arrays of selected values.
Set the optional `provider` on each option to group entries without parsing IDs.
Keep permissions and draft-dependent visibility in `describe`. The field schema
still defines the stored value. Upgrade Core to pass the new metadata to clients.

## Titled interruptions

When `getSessionState` returns `canSteer: true`, the session owner can call `steerRun(sessionId, activeRunId, { text, delegation })` to add text to that exact turn. The optional method returns the run and message IDs after the provider accepts the input. The stored user message has `steer: true`. Keep the draft on failure and let the user decide whether to queue it.

An `inference@1` provider can call `options.registerSteer?.(handler)` while it can accept text in the current turn. Resolve the handler only after acceptance. Reject pending input on failure or turn end and unregister with `options.registerSteer?.(undefined)` in cleanup. Leave steering unavailable if the provider could interrupt the turn or send the input to a later turn.

The optional `agent@1` method `sendInterruption({ sessionId, title, content, delegation }, opts)` starts an untrusted internal turn and interrupts active work. It accepts the same streaming options and returns the same receipt as `sendMessage`. A provisioned background plugin can supply `backgroundContext` in place of a delegation. Use `interruptSession` for cancellation without a new turn.

When a transcript message has an `interruption`, display its title and content once, separately from the assistant reply. Treat both strings as untrusted text. The original `parts` remain available to inference and older clients. Background completions can include a `level` and a `source` with job or subagent identifiers.

## Plugin and project icons

Starting with SDK 0.2.1, a plugin can declare its public display name and
icon in `windline.json`. Both fields are optional.

```json
{
  "name": "example-tools",
  "displayName": "Example Tools",
  "icon": { "path": "assets/icon.svg", "monochrome": true },
  "entry": "src/index.ts",
  "provides": ["tools@1"]
}
```

Use `"icon": "assets/icon.png"` for a full-color image. Paths are relative
to the plugin folder and must resolve inside it. Core accepts SVG, PNG and
WebP files up to 64 KiB. A missing or invalid path fails manifest validation.
Restart Core to pick up changes.

Call `context.pluginMetadata?.(providerName)` with a canonical plugin name
to read the frozen `PluginMetadata` for a started plugin. Older hosts and
unavailable plugins yield `undefined`. The lookup needs no additional scope.
The icon is an `IconData` object containing `mimeType`, standard base64
`data` and an optional `monochrome` flag. Display it as an image or, for
monochrome artwork, a foreground-colored alpha mask. Never insert SVG source
into HTML. Use a fallback when the icon is absent or fails to decode.

Projects use the same image format through `agent@1`. Pass `icon` to
`createProject` or `updateProject`. An update that omits `icon` preserves it,
and `{ icon: null }` clears it. Both `getProject` and `listProjects` include
the stored image.

### Project config layers in 0.3.3

Use `context.config.list(token, { includeTitles: true, contextualOnly: true })`
to find readable plugins with live, editable contextual fields. This skips
dynamic descriptions until the user opens a plugin.

The optional `agent@1` methods `getProjectConfig` and `patchProjectConfig`
read and update one plugin's saved overrides for a project. The result includes
the project-wide layer revision, that plugin's overrides, and whether the
delegated caller can edit them. A `null` revision means no project config layer
has been saved yet. Pass that revision back to `patchProjectConfig`. Stale
revisions fail, including competing first edits.
Set a field to `null` to remove its project override and restore inheritance.

Reads require `agent.projects.read` and
`configPermissions.read(plugin)`. Editing also requires `agent.projects.write`
and `configPermissions.override(plugin)` for the delegated caller. The Agent
service must have the target plugin's override permission to write a
cross-plugin layer.

## Usage

### Implementing a scope provider

Each scope exports both a consumer interface (such as `ToolsScope`) and a provider interface with core's leading `CallInfo` parameter (such as `ToolsScopeProvider`):

```ts
import type { PluginDefinition, ToolsScopeProvider } from "@windline/sdk";

const tools: ToolsScopeProvider = {
  async listTools() {
    return [];
  },
  async getTool() {
    return null;
  },
  async invokeTool(_call, req) {
    return {
      content: [{ type: "text", text: `Unknown tool: ${req.name}` }],
      isError: true,
      errorCode: "TOOL_NOT_FOUND",
    };
  },
  async cancelToolRun() {
    return false;
  },
  async getToolRun() {
    return null;
  },
  async listToolRuns() {
    return [];
  },
};

export default {
  init() {},
  scopes: { "tools@1": tools },
} satisfies PluginDefinition;
```

### Deferring a tool schema

Set `deferred: true` on a `ToolSpec` or a dynamically registered `ToolSpecInput`
to suggest that an agent show the model the schema on demand. For example,
a calendar provider could suggest deferring `calendar.export` and leave
`calendar.list` at the default (`false`).

Return the full spec from `listTools` and `getTool` in either case. Each agent
chooses when to include the schema and can ignore the hint. The same
permissions and approvals apply whenever the tool runs.

### Building permission nodes and editable field lists

```ts
import {
  AGENT_EDITABLE_FIELDS,
  agentPermissions,
  inferencePermissions,
  mintTokenPermissionNode,
  secretPermissions,
  configPermissions,
} from "@windline/sdk";

const sessionWrite = agentPermissions.sessionWrite("sess_01");
const providerRun = inferencePermissions.providerRun("windline-codex");
const mintNode = mintTokenPermissionNode("oidc:alice@example.com");
const secretRead = secretPermissions.plugin("windline-anthropic", "read");
const configWrite = configPermissions.write("windline-anthropic");
const editable = AGENT_EDITABLE_FIELDS;
```

## License

AGPL-3.0-only. See [LICENSE](./LICENSE).

### Config contexts in 0.3.2

Use `context.config.createContext({ id })` to create an in-memory layer, or add
`persistent: true` to create or reopen one owned by your plugin. Set individual
fields with `await layer.patch(plugin, patch)`. Run a callback under the layers
with `await context.config.run([layer], callback)`. Downstream plugins see their
own resolved values through `context.config.get()`. Call `explain(key)` to
inspect the winning layer, and `capture()` to bind work to its execution when
passing it through an in-process queue.

Only live, editable fields marked `x-windline.contextual: true` are eligible.
Overriding another plugin requires a bound plugin principal with
`configPermissions.override(plugin)`. See the
[Core configuration guide](https://github.com/windlinehq/core/blob/main/docs/CONFIGURATION.md)
for stacking, permissions and lifetime.
