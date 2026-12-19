# Windline core checklist

Core-only build checklist for `windlinehq/core`. Derived from [ARCHITECTURE.md](./ARCHITECTURE.md).

Runtime: Bun + TypeScript.

Guiding principle: core is a plugin core. Scopes are defined in `@windline/sdk`.
Events are carried by core. Plugins own their data; core owns `config.toml`
and the core permissions SQLite database in the Windline data directory.

## 0. Repo setup

- [x] Bun + TypeScript project in `windlinehq/core`.
- [x] Depend on `@windline/sdk` for scope shapes and catalog metadata.

## 1. The Windline home

- [x] Resolve the Windline home (default user `.windline` folder, overridable via `WINDLINE_HOME` or `home` option).
- [x] Lay out the home as self-contained: `core/`, `plugins/`, `data/`, and `config.toml`.
- [x] Document the home layout and create missing directories on first boot.
- [x] Give each plugin its own `data/<plugin>/` directory and never read or write inside it from core.

## 2. Plugin loading and manifest

- [x] Define and validate the plugin manifest format (name, entry point, provided scopes, required/wanted scopes, hooks including built-in `core:*` lifecycle hooks, requested permissions stored without automatic grants, JSON Schema 2020-12 config schema).
- [x] Load Bun TypeScript plugins in core's process.
- [x] Check manifests before loading and keep starting valid plugins when one fails.
- [x] Create each plugin's data directory with `ensurePluginDataDir` when registered or installed.
- [x] Let one plugin provide any number of scopes when cardinality allows.
- [x] Support `require` and `want` dependencies.

## 3. Scope registry and multi-provider addressing

- [x] Build the scope registry keyed by exact scope name and version (`agent@1`).
- [x] Read scope metadata and cardinality from `@windline/sdk` (`agent@1`, `context@1`, `triggers@1` single; `auth@1`, `inference@1`, `tools@1`, `secret@1` multiple; unlisted scopes default to single).
- [x] Reject conflicting providers for single-provider scopes before any import or init, while allowing multiple active providers for multi-provider scopes.
- [x] Wire consumers to providers for single-provider scopes (`context.scope(ref).call(...)`) and named multi-provider addressing (`context.scopes.providers(ref)` stably sorted by name and `context.scopes.call(ref, providerName, method, ...args)`).
- [x] Reject calling a multi-provider scope without a provider name or calling an unstarted provider.
- [x] Support scope versions and the adapter pattern from a single provider.

## 4. Caller identity stamping

- [x] Stamp the caller on every cross-plugin call and event (`plugin:<name>`).
- [x] Make the stamp unforgeable with captured builtins and frozen null-prototype objects.
- [x] Keep nested principal strings intact through `.as(suffix)` on both `ScopeHandle` and `ScopesHandle`.

## 5. Events, pre-hook pipeline, and schema validation

- [x] Build the event bus with frozen envelopes routed by scope ref and event name.
- [x] Restrict scope event emission to started providers of that exact ref.
- [x] Split the pre stage into concurrent `edit` and `check` hooks with no plugin ordering, keeping `run` and `end` stages.
- [x] Give each `edit` hook an isolated `structuredClone` draft, compute structural diffs against the original snapshot, ignore no-op writes, merge disjoint edits, and reject same-path, ancestor/descendant, atomic-array, non-editable-field (`editableFields` JSON Pointer lists on plugin definitions or per-emit options), and authority-field (`caller`, `ownerUserId`, `delegation`) mutations.
- [x] Validate merged event payloads against declared JSON Schema 2020-12 schemas (`PluginDefinition.eventSchemas` or per-emit `options.schema`).
- [x] Defensively copy and deep-freeze the approved payload before running concurrent `check` hooks and `run`.
- [x] Fail closed when a `check` hook returns cancel, throws, or exceeds the configurable `checkTimeoutMs` (default 30 seconds).
- [x] Make any cancel skip `run` while `end` hooks still run with cancellation details.

## 6. Lifecycle, crashes, and built-in events

- [x] Implement restart-only load, ready, and unload lifecycle with `core.stop()` unloading in reverse start order and `core.unload(name, reason?)` for clean single-plugin unload.
- [x] Survive plugin crashes and take down required dependents transitively while keeping wanted consumers running.
- [x] Emit built-in lifecycle events `core:PluginKIA`, `core:PluginMIA`, and `core:PluginUnloaded` with `{ plugin, scopes, severity: "fatal" | "minor", reason }`.
- [x] Expose `core.mia(name, reason)` and optional `scopeCallTimeoutMs` automatic MIA detection.

## 7. Config (`config.toml`), schema validation, and logger

- [x] Own one `config.toml` per home and provide each plugin a deep-frozen active snapshot through `context.config.get()`.
- [x] Watch the home directory for manual and CLI edits, support atomic replacement, keep the last accepted config after invalid edits, and distinguish live values from pending restart values.
- [x] Validate plugin config slices against declared JSON Schema 2020-12 schemas and `PluginDefinition.config.validate` at boot, commit, and reload.
- [x] Expose only editable fields and values to token-checked clients. Keep full manifest schemas available to operators.
- [x] Serialize commits and revisions, validate action inputs, require advertised actions and confirmation, and clear config listeners on unload or stop.
- [x] Provide a bound plugin logger that escapes control characters.

## 8. Users, groups, permissions, tokens, and signed delegations

- [x] Store users, groups (no nesting), principal attachments, auth attachments with unique `(provider, externalId)`, allow/deny permission lists, hashed tokens, and revoked delegations in `bun:sqlite` (`data/core.sqlite`).
- [x] Provide the hardcoded `root` user that always holds `*`, can never be denied or deleted, and can attach to `auth@1` providers.
- [x] Support LuckPerms-style trailing `.*` wildcards and bare `*`, rejecting mid-path wildcards and malformed nodes, with deny-always-wins across user and groups.
- [x] Enforce `permissions.edit` and grant-only-what-you-hold for user/group grants, group memberships, and deny removal, plus `users.manage`, per-user `authentication.<encoded-user>.mintToken` (auto-granted on user creation and backfilled once for existing users), and `tokens.revoke`.
- [x] Mint, verify, and manually revoke SHA-256 hashed opaque login tokens with configurable default and maximum TTLs and no refresh tokens.
- [x] Revoke tokens by user and provider, optionally scoped to one identity, and revoke an identity's tokens on detach.
- [x] Mint and persist `root`'s long-lived CLI token (`data/root-cli.token`, mode `0o600`) and pass it directly in `windline plugin run`.
- [x] Sign and verify Ed25519 delegations (`data/core-delegation.key`, mode `0o600`) requiring a valid user token to sign, checking signature, expiry, revocation, and delegated plugin/caller match.
- [x] Expose `context.permissions` and `context.tokens` with cross-plugin checks considering both the verified user and the calling plugin principal, plus `checkBoth` for two-user permission intersection checks.

## 9. CLI (`windline`)

- [x] Build the `windline` CLI embedded in core (`home`, `user create/list/info/delete/revoke`, `config path/show/validate/set/unset`, `plugin list/install/run`, `schema`, `--help`).
- [x] Support `windline plugin install <source>` from GitHub URLs (with stall detection and TTY spinner) without npm.
- [x] Support `windline plugin run <plugin> [args...]` passing `root`'s long-lived CLI token directly.

## 10. Testing

- [x] Test with `bun test` against a real core in isolated temporary homes.
- [x] Cover single and multi-provider cardinality, named scope calls, unforgeable caller stamps, concurrent edit/check/schema/freeze/timeout, lifecycle events and severity, SQLite permissions, deny-wins, root invariants, grant-only-what-you-hold, tokens, signed delegations, CLI root token run, and config schema validation.
- [x] Keep the PR-review integration test passing with stub plugins.

## 11. Explicitly out of core

- HTTP and external APIs (`windline-api`), networking between installs (`windline-http`).
- Authentication methods, passwords, OAuth/OIDC flows (`auth@1` provider plugins).
- Session, message, and run storage (owned by the `agent@1` plugin).
- Scheduling (`triggers@1`), channels, UI, context, inference, tools, and secret providers.
