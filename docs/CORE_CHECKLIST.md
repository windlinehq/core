# Windline Core: Build Checklist (v2)

Core-only build order for `windlinehq/core`. Derived from [ARCHITECTURE.md](./ARCHITECTURE.md) and the v2 interview notes.

**Runtime:** Bun + TypeScript.

**Guiding principle:** *Core is a plugin core, nothing more.* Scopes are defined in the SDK (`@windline/sdk`, the only thing published to npm). Events are carried by core, which never reads their contents. Plugins own their data; config is the one exception.

**Legend:**
- **(Open #n)** means the item depends on an open question or an unadopted proposal. See [Open questions that affect this checklist](#open-questions-that-affect-this-checklist). Build the smallest version that doesn't lock in an answer.
- **Proposal** items are not decisions yet. Don't build them as if they were.

---

## 0. Repo setup

- [x] **Bun + TypeScript project** in `windlinehq/core`. *Acceptance:* `bun install` and `bun test` run clean on an empty test suite.
- [x] **Depend on `@windline/sdk` for scope shapes**, don't redefine them in core. *Acceptance:* core imports scope metadata types from the SDK; no scope definitions live in core.

## 1. The `~/.windline` home

- [x] **Resolve the Windline home** (default `~/.windline`, overridable for tests). *Acceptance:* core and the CLI use one home path; `/opt/windline` is not used anywhere.
- [x] **Lay out the home as self-contained:** `core/`, `plugins/`, plus data. *Acceptance:* a fresh agent instance is a fresh home; copying the folder backs it up, deleting it leaves nothing elsewhere. **(Open #3)**
- [x] **Decide where `config.toml` and plugin data live** inside the home. *Acceptance:* the layout is documented and core creates the missing directories on first boot. **(Open #3)**
- [x] **Give each plugin its own data directory** under the home, and never read or write it from core. *Acceptance:* plugin data is reachable only through the plugin that owns it. **(Open #3)**

## 2. Plugin loading and manifest

- [ ] **Define the plugin manifest format** (name, entry point, provided scopes with versions, required/wanted scopes, hooks, requested permissions, config schema). *Acceptance:* the manifest is parsed and validated, and a bad manifest gives a clear error.
- [ ] **Load Bun TypeScript plugins in core's process.** *Acceptance:* a plugin in `~/.windline/plugins/<name>` is imported and initialized by core.
- [ ] **Check manifests before loading.** *Acceptance:* a plugin with a missing entry point or invalid scope declarations is rejected and logged, and core keeps running.
- [ ] **Create each plugin's data directory** with `ensurePluginDataDir` when the plugin is installed or registered. *Acceptance:* `data/<plugin>` exists after the plugin is installed or registered, and core never reads or writes inside it.
- [ ] **Let one plugin provide any number of scopes.** *Acceptance:* a plugin declaring two scopes is registered as the provider of both, as long as cardinality allows.
- [ ] **Support `require` and `want` dependencies.** *Acceptance:* a plugin whose *required* scope has no provider doesn't start; a plugin missing a *wanted* scope starts and degrades.
- [ ] **Let core grant a newly installed plugin the permissions its manifest asks for** (recorded through the `iam` scope, not stored by core). *Acceptance:* manifest-requested grants show up for that plugin's principal. **(Open #8)**

## 3. Scope registry and matching

- [ ] **Build the scope registry:** providers and consumers keyed by scope name and version (`agent@1`). *Acceptance:* core can list providers and consumers for any scope.
- [ ] **Read scope metadata, including cardinality, before loading a provider.** *Acceptance:* cardinality comes from SDK metadata and is checked before the provider initializes.
- [ ] **Enforce cardinality.** *Acceptance:* with a single-provider scope like `agent`, a second provider is disabled (not loaded). If priority or ordering can't pick one provider, boot fails with an error naming both. **(Open: how provider priority/order is declared isn't specified.)**
- [ ] **Wire consumers to providers.** *Acceptance:* a consumer that requires a scope gets a handle to the provider, and calls go through core's dispatch.
- [ ] **Support scope versions and the adapter pattern.** *Acceptance:* a provider serving `agent@2` can also serve `agent@1` through its own internal adapter class, with no extra scope hop in core.

## 4. Caller identity stamping

- [ ] **Stamp the caller on every cross-plugin call and event.** *Acceptance:* the receiving scope sees the caller's principal (for example `plugin:windline-github`).
- [ ] **Make the stamp unforgeable.** *Acceptance:* a plugin can't set or change the caller identity on a call it makes. This is what the `secret` scope's creator table relies on.
- [ ] **Keep nested principal strings intact** (for example `plugin:windline-github:<username>`). *Acceptance:* core passes nested principals through without parsing or flattening them.

## 5. Events and hooks

- [ ] **Build the event bus with opaque envelopes.** *Acceptance:* core routes events by scope and event name and never inspects or changes payload fields itself.
- [ ] **Let the scope owner (provider) emit its events.** *Acceptance:* only the provider of a scope can emit that scope's events through core.
- [ ] **Support pre, run and end stages.** *Acceptance:* an event with hooks goes through pre, then run, then end.
- [ ] **Run all pre hooks concurrently, with no priority ordering.** *Acceptance:* pre hooks start together, and results don't depend on registration order.
- [ ] **Let pre hooks edit the event through a change log.** *Acceptance:* edits are appended over the original data; run gets the final data plus history; end can see who changed what.
- [ ] **Make any cancel win (the `PreToolRun` case).** *Acceptance:* if any pre hook cancels, run is skipped and end is told it was cancelled; other pre hooks still finish, but their edits are moot.

## 6. Lifecycle and crashes

- [ ] **Implement `load → ready → unload`, restart-only.** *Acceptance:* plugins start and stop cleanly, and applying plugin changes means restarting. **(Open #1)**
- [ ] **Implement refresh:** when a plugin is added or removed, notify the other plugins so they can update anything that expects it or its scope. *Acceptance:* remaining plugins get a refresh notification naming what changed. **(Open #1)**
- [ ] **Survive a plugin crash.** *Acceptance:* an unhandled error in one plugin doesn't kill core.
- [ ] **Take down dependents of a crashed sole provider.** *Acceptance:* if the sole provider of a scope crashes, plugins that *require* that scope are taken down, and plugins that only *want* it keep running. **(Open #2)**

## 7. Config (`config.toml`) and logger

- [ ] **Own one `config.toml`** (core and the CLI). *Acceptance:* there is a single config file in the home, with one slice per plugin. **(Open #3)**
- [ ] **Hand each plugin its own config slice.** *Acceptance:* a plugin gets only its slice, and core never treats other plugin state as config.
- [ ] **Validate slices against each plugin's config schema at boot.** *Acceptance:* an invalid slice is reported with the plugin name and the offending key; a valid one passes.
- [ ] **Expose schemas so agents can see what's editable.** *Acceptance:* the schema for every loaded plugin is readable through core or the CLI.
- [ ] **Provide a logger as a shared utility**, the same way config is. *Acceptance:* each plugin gets a logger, and lines identify the plugin.
- [ ] **(Proposal)** Tag log lines with the acting principal (for example `plugin:windline-github:alice did X`). *Acceptance:* if adopted, every line carries the stamped caller. **(Open #10)**

## 8. Principals, IAM and the approval queue: core's boundary

IAM is a plugin scope. Core carries the call and the caller identity only. These items are about the boundary, so core doesn't grow permission logic.

- [ ] **Core has no permission logic and no permissions table.** *Acceptance:* no grant, deny or approval code lives in core.
- [ ] **Permission asks and checks route to the `iam` scope** with the stamped caller. *Acceptance:* a call to `iam` arrives with the right caller identity, and core doesn't interpret the result.
- [ ] **Plugins are principals** (`plugin:<name>`), nested arbitrarily deep. *Acceptance:* core's stamping uses this format.

The `iam` plugin itself (not core) owns these. They're listed so the boundary is clear, and they are **not** core build items:
- Human principals (`channel:handle`), linked into a person (name TBD), and service accounts.
- The hard parent cap: effective permissions = intersection down the whole chain.
- Dotted-path permissions defined in scopes, with resource segments and wildcards.
- The approval queue: first unauthorized attempt returns pending; denied calls fail as no-permission; requests widen in place; the owner approves from the CLI; a parent can approve its children's requests if it holds the permission.

## 9. CLI (`windline`)

- [ ] **Build the `windline` CLI, near-embedded in core.** *Acceptance:* the CLI edits files in the home (and uses git) and talks to core; it has no separate state.
- [ ] **`windline plugin install <github url>`** installs a plugin from a GitHub URL into `~/.windline/plugins/`. *Acceptance:* after install, the plugin's manifest is checked and it's loaded on the next start (or refresh). **(Open #3)**
- [ ] **Plugins are not on npm.** *Acceptance:* there is no npm-based plugin install path; only `@windline/sdk` is on npm.
- [ ] **CLI commands for config** (read/edit slices, validate). *Acceptance:* an agent can configure Windline by editing `config.toml` or through the CLI.
- [ ] **CLI commands for the approval queue** call the `iam` scope. *Acceptance:* the owner can list and approve or deny pending requests from the CLI. (Lives in the CLI; logic in `iam`.)
- [ ] **`install.sh` targets `~/.windline`.** *Acceptance:* a fresh install puts core and the CLI in the home and nothing in `/opt`. **(Open #3)**

## 10. Testing

- [ ] **Test with `bun test` against a real core.** *Acceptance:* no mock or fake core exists in the repo.
- [ ] **Give each test its own temporary home.** *Acceptance:* tests run in parallel without sharing `~/.windline`.
- [ ] **Cover the core rules with tests:** cardinality conflict (disable versus boot failure), require versus want, unforgeable caller stamp, concurrent pre hooks with change log, any-cancel-wins with end awareness, crash of a sole provider, and config slice validation. *Acceptance:* each rule has at least one passing test using real plugins loaded by a real core.
- [ ] **Use the PR-review flow as an integration test** with stub plugins that speak the scopes. *Acceptance:* a wake-up flows from a GitHub-like plugin through the agent scope to an inference-like plugin, and a safety plugin can cancel a `PreToolRun`.

## 11. Explicitly out of core (don't build here)

- HTTP and external APIs (`windline-api`), networking between installs (`windline-http`).
- Session, message and run storage (owned by the agent plugin).
- Scheduling (a cron plugin), channels (plain plugins), UI (an optional plugin).
- Agent, context, inference and tool behavior (plugins talking over SDK scopes).

---

## Open questions that affect this checklist

Numbered as in [ARCHITECTURE.md §16](./ARCHITECTURE.md#16-open-questions).

1. **Hot reload.** Is hot reload wanted, or is v2 restart-only? The lifecycle `load → ready → reload → unload` (restart-only first) was a proposal. Affects section 6.
2. **Crash and hang handling.** How crashes and hangs of in-process plugins are isolated, and what core does about a hung plugin. Affects section 6.
3. **Install script and the home folder.** How `install.sh` and `windline plugin install` target `~/.windline`, and the exact layout under it, including where `config.toml` and plugin data live. Affects sections 1, 7 and 9.
8. **Permission details.** Wildcard semantics (single segment versus `**`), approve-once versus approve-always, and the exact request-merge rule are proposals. Affects the manifest-grant item in section 2 (owned by `iam`).
10. **Principal log tagging.** Whether log lines are tagged with the acting principal (proposal). Affects section 7.

Not numbered above: **how provider priority/order is declared** when cardinality allows only one provider. The doc says boot fails "if priority or ordering cannot pick a single provider", but doesn't say where that priority comes from. Affects section 3.

Doc open questions that don't touch core: #4 UI scope shape, #5 data portability on provider swap, #6 native tools in harnesses, #7 SDK helpers, #9 name for linked principals, #11 service account definition, #12 vouching semantics, #13 presets.
