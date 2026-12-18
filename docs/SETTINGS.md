# Settings scope

`settings@1` lets a plugin publish a provider-owned settings tree to clients. It
is a multi-provider scope. A plugin provides `settings@1`; a client lists
providers with `context.scopes.providers("settings@1")` and calls a named
provider with `context.scopes.call("settings@1", provider, method, input)`.
Core stamps the provider method's leading `CallInfo` and otherwise transports
scope inputs and results.

The provider owns the meaning, validation, persistence, and side effects of its
settings. Core does not write `config.toml`, reload configuration, add defaults,
or merge settings into a plugin's config. A provider may use its config slice
as an initial value, but it must define precedence if it also has an editable
store. File-only settings can be shown as disabled with an explanation.

The SDK exports `createSettingsProvider(context, options)` to build a protected
`settings@1` implementation. Pass a title, an `items(draft)` callback, and an
atomic `commit(patch)` callback. Optional callbacks validate a patch and run an
action. `items` returns the current committed tree and uses the draft argument
to update dependent options; the helper overlays staged values for display.
The result exposes `scope`, `changed()`, and `dispose()`. Use
`scope` as the implementation for the provider's `settings@1` definition,
`changed()` after externally committed state changes, and `dispose()` when the
plugin unloads. The provider checks delegation, caller identity, and
`settingsPermissions` on every call. It also owns session drafts, revisions,
conflicts, expiry, action confirmations, and secret redaction. Durable storage
and the actual value semantics stay with the plugin.

`SettingsProviderOptions` has these callbacks:

| Option | Contract |
| --- | --- |
| `title` | Nonempty title returned in each snapshot. |
| `items(draft)` | Return the full current committed tree. `draft` contains this session's configured patch and can update dependent options. Keep returned input values committed; the helper overlays the draft. |
| `commit(patch)` | Persist the provided replacement values atomically. An own patch key with `undefined` clears that value. |
| `validate?(patch)` | Return issues for a proposed patch. |
| `action?(id)` | Run the selected action after the provider checks its permission and confirmation. Return `changedSecretIds` for secrets the action replaces or clears. |
| `idleTimeoutMs?` | Set the session idle timeout, up to 24 hours. |

Actions that change secrets must explicitly acknowledge those inputs:

```ts
action: async (id) => {
  await rotateCredentials(id);
  return { changedSecretIds: ["api-key"] };
},
```

The provider marks drafts for the listed secret inputs as conflicted across
open sessions, even when a rotated secret remains set. A fresh edit at the
latest revision acknowledges the new baseline before Save. Actions that do not
change secrets can keep returning `void` or return an empty
`changedSecretIds` array; they do not create secret conflicts. This explicit
signal is needed because snapshots expose only whether a secret is set, not
whether its bytes changed. The action result is consumed internally and is
never included in snapshots, events, or hook results. Return only input IDs,
never secret values.

If an action outcome is unknown or its acknowledgement is invalid, the helper
conservatively conflicts every dirty secret draft across open sessions and
emits a refresh hint. It cannot know which credential may have changed.

## Public types

`@windline/sdk` exports `SettingsScope` for consumers and
`SettingsScopeProvider` for implementations. `SettingsActionResult` describes
the optional secret-change acknowledgement returned by an action callback.
Item types are `SettingInput`,
`SettingDisplay`, `SettingAction`, and `SettingGroup`, combined as
`SettingsItem`. `ValueSpec` describes text, multiline text, booleans, numbers,
selects, multiselects, paths, durations, dates, times, datetimes, lists, and
objects. Values use the recursive JSON-safe `SettingValue` type.

Every item has a stable, nonempty ID unique across the provider's tree. Groups
nest related items. Clients decide presentation and layout. Descriptions,
labels, and issue messages are plain text and are never executed.

Inputs use one of two commit modes:

- `configured` changes stay in the provider's private draft until Save succeeds.
  Discard and session close drop that draft.
- `live` changes validate and commit immediately. Discard does not undo them.

A `configured` input may declare `requiresRestart`. A `live` input cannot.
Secrets use a standalone `type: "secret"` input with `isSet` and optional
`pending` metadata. Secret bytes are sent only in a direct change call. Never
return them in a snapshot, default, issue, event, hook result, or log.

## Methods and replies

A settings session uses an opaque `sessionId`. Every method other than `open`
uses that ID. Requests carry a single-hop `delegation` proof; edits, saves, and
actions also carry the latest `revision`.

| Method | Purpose |
| --- | --- |
| `open` | Start a clean session and return its snapshot. |
| `refresh` | Read the latest full snapshot without dropping the session draft. |
| `change` | Set or clear one input, echoing its `mode` and the snapshot revision. |
| `save` | Atomically commit all configured changes in that session. |
| `discard` | Drop configured changes and rebuild from current committed values. |
| `action` | Invoke a listed action against committed state. |
| `close` | Release the session and discard pending configured changes. |

A snapshot contains `sequence`, `revision`, the full item tree, configured
`dirty` input IDs, conflicting IDs, validation `issues`, and `restartPending`.
`sequence` orders snapshots, including display-only updates. `revision` changes
when an edit or change to submit-able state can affect a request. Both are
monotonic safe integers. Clients apply only newer snapshots for the matching
session and reconcile a `STALE` reply before retrying.

`SettingsResult` replies with `ok: true` and a snapshot on success. The
`INVALID`, `STALE`, `CONFLICT`, and `DISABLED` failures also return a snapshot
and message. `DENIED`, `SESSION_GONE`, `UNAVAILABLE`, and `OUTCOME_UNKNOWN`
failures do not include a snapshot. A transport failure after dispatch can make
the outcome unknown; refresh or reopen to inspect state before retrying a side
effect.

Configured changes may return `ok: true` with issues so the user can continue
editing. Save revalidates all configured changes against current committed
state and commits them together or preserves the draft together. A live change
commits only that input and must work independently of unrelated draft errors.
A successful live change does not save or clear the configured draft.

Providers track the committed baseline for dirty inputs across sessions. If a
different session commits a change to a dirty input, return `CONFLICT`, keep the
draft, and let the user review the competing value. A fresh edit against the
latest revision acknowledges the latest baseline for that input. Discard uses
current committed values. Removing an input from the tree must not silently
save or erase a hidden dirty change.

For secrets, the baseline contains only `isSet`. Provider actions that rotate,
replace, or clear a secret must return its ID in `changedSecretIds`; the SDK
uses that acknowledgement to flag any matching dirty drafts without reading or
retaining the secret value. Conflict displays and all settings replies keep the
secret hidden.

An action cannot save or discard pending edits. If an action declares
`confirmation`, the client presents its explanation and sends
`confirmed: true` only after the user confirms. The confirmation flag grants no
permission. Providers release sessions after a bounded idle period and on
shutdown, and release any private draft secrets on replacement, discard,
expiry, or close.

## Permissions and delegation

The provider verifies every delegation against itself and binds each session to
the verified user, provider, and exact core-stamped caller. It rechecks the
current grants on every call. A session ID alone grants no access. Use
`settingsPermissions` to build nodes:

| Helper | Permission | Required for |
| --- | --- | --- |
| `settingsPermissions.read(provider)` | `settings.providers.<provider>.read` | Every call, including open, refresh, discard, and close |
| `settingsPermissions.write(provider)` | `settings.providers.<provider>.write` | Change and save, in addition to read |
| `settingsPermissions.action(provider, id)` | `settings.providers.<provider>.action.<id>` | Invoking that action, in addition to read |

Provider names and action IDs are encoded with `encodePermissionSegment` as
single permission node segments. Use the core permission checks so delegation
subsets and caller restrictions apply. Never forward the user's proof to a
downstream plugin; downstream calls use the provider's own authority.

## Changed event

After a committed change, or when visible runtime information changes, the
provider may emit `settings@1:Changed` with `{}`. It is a refresh hint. Draft
edits and their values remain private to their session. Hook cancellation or
failure cannot undo a commit.

Declare the standard event maps directly in the provider's plugin definition:

```ts
import { SETTINGS_EDITABLE_FIELDS, SETTINGS_EVENT_SCHEMAS } from "@windline/sdk";

export default {
  eventSchemas: { ...SETTINGS_EVENT_SCHEMAS },
  editableFields: { ...SETTINGS_EDITABLE_FIELDS },
  // scopes and init ...
};
```

A client observing the event refreshes open sessions for its emitter. Coalesce
event bursts and refresh again if an event arrives during a read. Refresh on
reconnect or when returning to the settings view to recover missed events.
Keep event payloads and end-hook results free of setting values, user or
session identifiers, drafts, credentials, proofs, action results, and errors.

## Example input

```ts
const model: SettingInput = {
  kind: "input",
  id: "default-model",
  label: "Default model",
  type: "select",
  mode: "configured",
  value: "small",
  options: [
    { value: "small", label: "Small" },
    { value: "large", label: "Large" },
  ],
};
```
