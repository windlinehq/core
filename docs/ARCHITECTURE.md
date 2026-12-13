# Windline v2 Architecture

## Contents

1. [Vision and principles](#1-vision-and-principles)
2. [Core](#2-core)
3. [Scopes](#3-scopes)
4. [Plugins and data ownership](#4-plugins-and-data-ownership)
5. [The agent scope and windline-agent](#5-the-agent-scope-and-windline-agent)
6. [Context](#6-context)
7. [Channels](#7-channels)
8. [Users, groups, permissions, tokens, and delegations](#8-users-groups-permissions-tokens-and-delegations)
9. [Trust model](#9-trust-model)
10. [UI](#10-ui)
11. [Install and filesystem layout](#11-install-and-filesystem-layout)
12. [Scheduling](#12-scheduling)
13. [Networking between installs](#13-networking-between-installs)
14. [Testing](#14-testing)
15. [Example flow: a PR review agent](#15-example-flow-a-pr-review-agent)
16. [Open Questions](#16-open-questions)

## 1. Vision and principles

Windline is **the super-malleable runtime for building agents**: the lego of agents. Everything is a plugin. You mix and match existing plugins or make your own.

Two builds guide the design:

- **A Grok Bot clone:** an agent reachable over iMessage, Slack, GitHub comments and similar channels.
- **A CodeRabbit clone:** an agent that wakes on pull requests, reads and tests the code, and replies as a bot account.

### Why v2 exists

v1 got carried away making the UI and plugins good. Windline dogfooded itself within a week, which falsely suggested core was a solid foundation. It wasn't. The clearest symptom was that the agent and core were "basically married":

- The UI fired an event that wrote to the session database, which core owned.
- The agent noticed the write and started a run.
- The coupling went through core's storage, not through a defined interface.

The priority for v2 is to make core better before anything else, and to think harder now so that 2027 is easier.

### Principles

1. **Core is a plugin core, nothing more.** Core has no idea what is being built on it, in the way the hands that snap pieces together don't need to know the final model.
2. **Scopes are defined in the SDK.** A scope is the shape of a capability one plugin exposes to others. The official SDK is the single source of truth for these shapes.
3. **Events are carried by core.** Core moves event envelopes. It does not know what is inside them.
4. **Plugins own their own data.** Core never touches a plugin's storage. The one exception is configuration (see [Config](#config)).
5. **Pieces don't need to know each other.** Scopes are standard enough that any plugin implementing one can be swapped for another.
6. **Friendly to humans and agents.** An agent should be able to be both your product and its own developer, which means it can configure and extend Windline itself.

```mermaid
flowchart TB
    SDK["Official SDK<br/>(scope definitions, events, permissions)"]
    Core["Core<br/>(loads plugins, matches scopes, carries events)"]
    P1["windline-agent"]
    P2["windline-context"]
    P3["windline-codex"]
    P4["windline-github"]
    P5["windline-computer"]
    SDK -. "defines shapes for" .-> P1
    SDK -. "defines shapes for" .-> P2
    Core --- P1
    Core --- P2
    Core --- P3
    Core --- P4
    Core --- P5
```

---

## 2. Core

### What core does

- Loads plugins, validates manifests, and validates plugin config slices against declared JSON Schema 2020-12 schemas.
- Matches scopes using SDK cardinality metadata, supporting both single-provider and named multi-provider addressing.
- Stamps the caller principal (`plugin:<name>` and nested `.as(...)` suffixes) on every scope call and event.
- Carries events through the Q15 pre-hook pipeline (`edit` then `check`, with structural diff/merge, conflict rejection, JSON Schema 2020-12 validation, deep freeze, and configurable check timeout), followed by `run` and `end`.
- Runs the plugin lifecycle and emits built-in `core:PluginKIA`, `core:PluginMIA`, and `core:PluginUnloaded` events carrying `"fatal"` or `"minor"` severity.
- Owns users, groups, principal attachments, auth attachments, allow/deny permission lists, hashed login tokens, and Ed25519 signed delegations in a SQLite database inside the Windline data directory.
- Hands plugins shared utilities: isolated configuration slices and a bound logger.

### What core explicitly does not do

- No HTTP or external APIs. Those are plugins (for example `windline-api`).
- No networking or install-to-install protocol.
- No authentication methods, passwords, OAuth/OIDC flows, or external directories. Authentication stays outside core in `auth@1` provider plugins.
- No session, message, or run storage. The `agent@1` plugin owns those.
- No scheduling, channels, or UI. Those are plugins.

### Lifecycle

Plugins start in dependency order (providers before required consumers, ties by plugin name) and unload in reverse start order on `core.stop()`. Core also supports clean single-plugin unload via `core.unload(name, reason?)`. Applying plugin file changes uses restart-only lifecycle.

### Crashes and built-in lifecycle events

Core survives plugin crashes. When `core.crash(name, reason)` runs, core removes the plugin, revokes its handles, unloads it, and transitively takes down plugins that require any scope that lost its last active provider. Plugins that only want a lost scope keep running.

Core emits three built-in lifecycle events with payload `{ plugin, scopes, severity: "fatal" | "minor", reason }`:

- `core:PluginKIA` on crash or transitive takedown.
- `core:PluginMIA` on `core.mia(name, reason)` or when a scope call exceeds an optional `scopeCallTimeoutMs`.
- `core:PluginUnloaded` on clean unload (`core.unload` or `core.stop`).

`severity` is `"fatal"` when the plugin was the only active provider of any scope it provided, and `"minor"` otherwise.

### Config

Core and the CLI own a single `config.toml` at the Windline home root.

- Each top-level TOML table is one plugin's config slice, handed to that plugin as a deep-frozen copy.
- Each plugin may declare a JSON Schema 2020-12 schema in `manifest.config`. Core validates each plugin's slice at boot (rejecting that plugin on failure) and during `windline config validate`.
- Declared schemas are readable through `core.schemas()` and `windline schema`.

### Logger

Core provides a bound `context.log(message)` function that prefixes each line with `plugin <name>: ` and escapes control characters and Unicode line separators.

## 3. Scopes

A **scope** is how a plugin exposes capabilities to other plugins. Scopes are the "lego ports": different connector types, standardized so pieces don't need to know each other.

### Definition and ownership

- **Decision:** Scope shapes (methods, events, permissions) are **defined by the SDK**.
- To replace `windline-agent`, you import the SDK and report the `agent` scope and its capabilities correctly. That is all that is required.
- The **scope owner** (the provider) owns and emits the scope's events. For example, `windline-agent` emits the agent scope's events. The event is *defined* in the scope (in the SDK), *fired* by the provider, and *carried* by core.

### Versioning

**Decision:** Scopes are versioned, written `agent@1`, `agent@2`. Consumers should upgrade as soon as they can.

**Decision:** Old versions are supported through an **adapter pattern**:

- The provider includes a class that reimplements all `agent@1` functions and only calls `agent@2`. The plugin is effectively calling itself, so there is no extra scope hop.
- When a newer version ships, only the changed parts need updating.
- This avoids a real backwards-compatibility burden.

### Cardinality and multi-provider addressing

Scope metadata in `@windline/sdk` declares each scope's cardinality:

- Single-provider (`"single"`): `agent@1`, `context@1`, `triggers@1`. Scopes not listed in the catalog also default to `"single"`. If two plugins provide the same single-provider scope (at any version), boot fails naming both plugins before any import or init.
- Multi-provider (`"multiple"`): `auth@1`, `inference@1`, `tools@1`, `secret@1`. Multiple providers may run side by side.

Consumers call single-provider scopes through `context.scope(ref).call(method, ...args)` and address multi-provider scopes through `context.scopes.providers(ref)` (stably sorted by plugin name) and `context.scopes.call(ref, providerName, method, ...args)`. Calling a multi-provider scope without a provider name fails with an error. Both handles support `.as(suffix)` for nested caller principals.

### One plugin, many scopes

One plugin can provide any number of scopes as long as it respects scope cardinality.

### Requiring and wanting scopes

Plugins declare dependencies on scopes in two strengths:

- `require` means the plugin cannot start without a started provider for that exact scope ref.
- `want` means the plugin starts even if the scope is absent and degrades gracefully.

### Events and hooks

Core routes events through four stages: `edit`, `check`, `run`, and `end`.

- All `edit` hooks run concurrently with no priority ordering. Each editor receives an isolated mutable draft from `structuredClone`. Core diffs each draft against the original snapshot, ignores no-op writes, merges disjoint changes, and rejects same-path conflicts, ancestor/descendant conflicts, concurrent edits to the same array (arrays are atomic), and mutations of authority fields (`caller`, `ownerUserId`, `delegation`).
- If an event declares a JSON Schema 2020-12 schema (via `PluginDefinition.eventSchemas` or per-emit `options.schema`), core validates the merged payload against it.
- Core defensively copies and deeply freezes the approved payload before running all `check` hooks concurrently with no ordering. Any cancel return, throw, or timeout (configurable via `checkTimeoutMs`, default 30 seconds) fails closed and skips `run`.
- If all checks pass, `run` executes on the exact approved frozen payload.
- All `end` hooks run concurrently with `{ envelope, cancelled, cancels, result?, runError? }`.

```mermaid
flowchart LR
    Orig["Original payload snapshot"]
    Edit["Concurrent edit hooks (isolated drafts)"]
    Merge["Structural diff and merge"]
    Schema["JSON Schema 2020-12 validation + deep freeze"]
    Check["Concurrent check hooks (timeout fails closed)"]
    Run["run stage (approved frozen payload)"]
    End["Concurrent end hooks"]
    Orig --> Edit --> Merge --> Schema --> Check --> Run --> End
```

Example: a safety plugin hooks `agent@1:ToolRun`, checks the frozen payload in `check`, and returns `{ cancel: true, reason: "..." }` to block a tool call.

### The secret scope

A `secret` scope exposes secrets to plugins. Providers could be the Bitwarden CLI, 1Password (someday), or `windline-filesecret` (an env file).

Because scopes expose the caller's identity, the secrets plugin keeps a creator table and denies a secret to any plugin that didn't create it. This only works if core stamps identity in a way plugins cannot forge.

### New scopes

**Decision:** New scopes should preferably be **PR'd into the official SDK**. The reason is to avoid needing a plugin for a plugin. The maintainer will likely accept a proposed scope or rewrite it to be better. The official SDK stays the single source of truth for scope definitions.

---

## 4. Plugins and data ownership

### What a plugin is

- **Decision:** A plugin is **Bun TypeScript**, loaded **in core's process**.
- There is no multi-language support by design. A plugin can still bridge to anything, as long as it speaks the scope it provides. Examples: a Python process over JSON-RPC, or a remote Codex over TCP. Other plugins don't see or care.

### Data ownership

**Decision:** Plugins own their own data.

- Persistence for sessions, messages and runs belongs to the agent plugin. They persist for as long as the agent plugin persists them.
- Core never touches plugin data.
- Config is the single exception (see [Config](#config)).

### Swapping providers and portability

**Decision:** When you swap a scope's provider, whether data carries over depends on whether the new plugin imports the old one's data. The scope does not mandate an export. Importing is the incoming plugin's job.

> **Proposal:** An optional, versioned **export capability** in the agent scope, so importers can read a stable shape instead of another plugin's raw database.

### Rules of thumb for plugin authors

- Import the SDK and implement scope shapes exactly.
- Own and persist your own data.
- Read your config slice. Ship a schema for it.
- Enforce permissions on anything you provide (see [IAM](#8-iam-principals-and-permissions)).

---

## 5. The agent scope and windline-agent

**Projects, sessions, and message types** all live under the `agent` scope.

### What windline-agent is

**Decision:** `windline-agent` is a **wrapper and bridge/mediator**.

- It makes harnesses, such as the Codex CLI and Claude Code, see and use Windline's tooling.
- It does **not** run inference loops.
- Windline only ever owns the **tools**.

### Inference plugins

- **Decision:** `windline-codex` wraps the **entire Codex CLI**. There is no way to use it as a plain Responses API, and the same holds for Claude Code and similar harnesses.
- The inference scope is somewhat proprietary, but tries to replicate what the Responses API does.
- Harness plugins (for example `windline-claudecode`) start a **local MCP server** that proxies Windline's tool system to MCP and back.
- A raw-API inference plugin, one that works a turn at a time, **owns its own inference and tool loop**. The agent can't own it.

### How tools work

1. Tool plugins tell the agent scope which tools they expose.
2. When the model calls a tool, the main run event notifies the providing plugin, which produces the response.
3. When a harness such as Codex calls a tool (via local MCP or similar), the call and data are forwarded to the agent. The agent decides what to do: approvals, denials, forwarding and so on. It does **not** kill the harness.

**Limitation (decision):** Harness-native tools, such as Codex's own, can't be managed or intercepted. It is unnecessary, and not every harness supports it. Even if all of a harness's built-in tools are denied, Windline only owns the tools it provides.

> **Proposals:**
> - The inference plugin's manifest declares its native tools and whether they can be disabled.
> - The MCP proxy ships as a shared SDK helper.
> - An SDK loop helper ships for raw-API inference plugins, alongside the MCP proxy helper.

```mermaid
flowchart LR
    Harness["Harness plugin<br/>(windline-codex wrapping Codex CLI)"]
    MCP["Local MCP server<br/>(proxy)"]
    Agent["windline-agent<br/>(mediator: approve / deny / forward)"]
    Tool["Tool plugin<br/>(e.g. windline-computer, windline-github)"]
    Harness -- "tool call" --> MCP
    MCP -- "forward call + data" --> Agent
    Agent -- "run event" --> Tool
    Tool -- "response" --> Agent
    Agent --> MCP
    MCP --> Harness
```

### v1 coupling, fixed

In v2, the UI (or any channel) calls the agent scope (for example `agent.sendMessage`). The agent owns storage. Core never touches session rows.

---

## 6. Context

**Decision:** A `context` scope provides things like personality, instructions and skills.

- It uses a **pull model**. The agent *wants* context. When context is available, the agent pulls content such as the system prompt during its events (for example, inference).
- Context is **single-provider**. Other plugins talk to it over the scope to add their own instructions.
- Per-PR information from GitHub usually goes straight into the wake-up message, not into context.
- Context can add **message headers**, for example `{{ sender, display name, timestamp }}`.

---

## 7. Channels

**Decision:** There is **no shared channel scope**. Channels such as iMessage, Slack and GitHub comments are plain plugins. Each one works with the same scopes as any other plugin, and exposes its own tools.

The iMessage plugin needs:

- **Write access to context**, to import message headers.
- **Read/write on sessions** through the agent scope.
- **Its own custom tools** for iMessage-specific actions: tapbacks, replies and other functions.

The reason is that a shared channel interface would force every channel down to the lowest common denominator, with no room for tapbacks. Each channel plugin keeps its full feature set.

---

## 8. Users, groups, permissions, tokens, and delegations

Core owns users, groups, principal attachments, auth attachments, allow and deny permission lists, login tokens, and signed delegations in a SQLite database (`data/core.sqlite`) inside the Windline data directory. Authentication stays outside core in multi-provider `auth@1` plugins.

### Users, groups, principals, and auth attachments

- A user is the account entity in core. `root` is a hardcoded user that always holds `*`, can never be denied or deleted, and can attach to `auth@1` providers like any other user.
- Principals (such as `plugin:<name>` or nested `plugin:<name>:<suffix>`) attach to users.
- Users belong to zero or more groups. Groups cannot nest.
- Auth attachments link `(provider, externalId)` pairs to a user, with uniqueness enforced on `(provider, externalId)`. One user may attach to multiple `auth@1` providers.

### Permission nodes, wildcards, and evaluation

- Permission nodes use dot-separated segments with optional trailing `.*` matching all descendants, plus bare `*` matching everything. Mid-path wildcards and malformed nodes are rejected.
- Every user and every group has an allow list and a deny list.
- Deny always wins across user lists and all groups the user belongs to (except for `root`, which is always allowed).
- Admin mutations on `context.permissions` require `permissions.edit` (for grants, denies, and groups) or `users.manage` (for users, principals, and auth attachments). Grant-only-what-you-hold applies to granting permissions, removing denies, adding users to groups, and removing users from or deleting populated groups with denies.

### Login tokens and signed delegations

- Core mints opaque random tokens (`wlt_...`) via `context.tokens.mint(...)` (gated by `tokens.mint`) and stores only their SHA-256 hashes, with configurable default (24 hours) and maximum (30 days) TTLs, no refresh tokens, and manual revocation (`tokens.revoke` or self-revoke).
- `windline plugin run` passes `root`'s persisted long-lived CLI token (`data/root-cli.token`, mode `0o600`) directly to the plugin's `run` function.
- A user's valid login token authorizes core to sign an Ed25519 delegation (`wld1.<payload>.<signature>`) via `context.tokens.signDelegation(...)`, naming a plugin and optional permission subset and expiry (capped to the signing token's expiry). The signing key is stored at `data/core-delegation.key` with mode `0o600`.
- Any plugin verifies a delegation through `context.tokens.verifyDelegation(...)` or `context.permissions.check(...)`. Verification checks the signature, expiry, revocation, user existence, and delegated plugin or caller match. A plugin cannot mint a delegation for a user without that user's valid token and cannot forge `root`.
- Cross-plugin permission checks consider both the verified user and any user attached to the calling plugin principal.

## 9. Trust model

**Decision:** **"You installed it, you own it."**

Plugins run in core's process, and plugins can be installed from a URL. The rule is the microwave rule: the last person to touch it is responsible for its soul. If you touch it, you deal with it.

What this means in practice:

- Permissions and `iam` govern behavior **through scopes**.
- They are **not a sandbox** against a malicious in-process plugin. Such a plugin could read the disk directly.
- Installing a plugin is an act of trust. Windline does not claim otherwise.

---

## 10. UI

The web UI is **optional** and is itself a plugin. Exposure follows one pattern: the browser talks over a websocket to the UI plugin, which fetches data through scopes and responds. There is no HTTP in core.

### Decisions

- A UI plugin calls the **agent scope** (for example `agent.sendMessage`). It never writes into storage that core owns.
- Settings forms are generated from each plugin's **config schema** (see [Config](#config)).

### The problem (not yet solved)

Plugin-contributed UI will probably need **its own scope**. It is hard because:

- Dynamic UI is harder to type-safe than a tool call.
- Anyone can't be allowed to throw arbitrary content into the UI.
- Defining a standard risks favoring Windline's official UI over others.

The furthest v1 got was a **Settings scope**. Every plugin with config provided one, describing human-readable settings through a form system. It is unclear whether that scales to real interfaces beyond buttons and knobs.

**Pain example (v1, `windline-computer`):** read-only VNC was added to the file previewer so agents could send a markdown link to their browser for a human to watch. It was a workaround, and it breaks as soon as a VNC password is involved.

### Proposals (not decisions)

> **Proposal 1: typed component vocabulary.** The UI scope is a typed, declarative vocabulary of components (forms, tables, logs, status, streams). It is renderer-agnostic, so any UI plugin can render it.
>
> **Proposal 2: sandboxed escape hatch.** Bespoke views use an iframe or web component in a sandbox.
>
> **Proposal 3: first-class "live view".** A live-view component in the UI scope, where the providing plugin issues short-lived, scoped view tokens so a password never reaches the UI or a link.

**Open:** Whether any of these is adopted, and what the UI scope's actual shape is.

---

## 11. Install and filesystem layout

### Layout

**Decision:** `/opt/windline` is dead. Everything lives in the Windline home, so each Windline's folders and filesystem are self-contained.

```
<windline-home>/
├── core/        # core
├── plugins/     # installed plugins
├── data/        # core.sqlite, keys, root-cli.token, and per-plugin data/<plugin>/
└── config.toml
```

> `config.toml` sits at the home root and is created empty if missing, core stores `core.sqlite`, `core-delegation.key`, and `root-cli.token` under `data/`, and each plugin gets its own `data/<plugin>/` directory. See [HOME_LAYOUT.md](./HOME_LAYOUT.md).

### One home per agent

**Decision:** One Windline install and home per agent instance. Installs are cheap.

- A fresh agent is a fresh home.
- Plugin ports need adjusting per instance.
- Because a home is self-contained, backing up is copying the folder and deleting an agent leaves nothing behind elsewhere on the system.

### CLI and install flow

- The `windline` CLI is near-embedded in core. It edits files (and git). It is essentially a convenient way to talk to core.
- The original install story: `git clone windlinehq/core && ./install.sh`, which sets up the `windline` CLI and core, followed by `windline plugin install <github url>` for each plugin (agent, context, github, codex, computer).
- Presets are bash scripts. There is no CodeRabbit preset yet.
- Configuration is through `config.toml`. Agents can configure Windline themselves.

**Open:** How `install.sh` targets the Windline home directory is not specified.

---

## 12. Scheduling

**Decision:** Scheduling and time-based wake-ups are **just a plugin**, for example a cron plugin that sends internal wake-up messages through the agent scope. Not core, not the agent scope.

---

## 13. Networking between installs

**Decision:** There is **no install-to-install protocol**. Core knows nothing about networking.

- Installs talk only through something like a `windline-http` plugin, or through ordinary user-facing surfaces (a UI or a channel).
- An install is treated like any other outside party.

---

## 14. Testing

**Decision:** Windline is built on Bun, so plugins are tested with **`bun test`**. There is **no mock or fake core**. Tests run a **real core**, which is light enough that it doesn't matter.

---

## 15. Example flow: a PR review agent

The CodeRabbit-style build uses these plugins:

| Plugin | Role |
| --- | --- |
| core | Loads plugins, carries events |
| `windline-agent` | The agent scope: projects, sessions, runs; mediates tools |
| `windline-context` | Personality, instructions, skills |
| `windline-codex` | Inference (wraps the Codex CLI) |
| `windline-computer` | Planned: Docker with desktop use and exec |
| `windline-github` | Tools, comments, wake on PR open or comment |

```mermaid
sequenceDiagram
    participant GH as GitHub
    participant VG as windline-github
    participant VA as windline-agent
    participant VC as windline-codex
    participant VP as windline-computer
    GH->>VG: PR opened / comment
    VG->>VA: create session under a project (repo path or workspace folder)
    VG->>VA: send message, type "internal" (wake-up)
    VA->>VC: start run (codex initializes)
    VC->>VP: tool calls via agent (read code, run tests)
    VP-->>VC: results
    VC->>VG: reply via windline-github tool (bot account)
    VG->>GH: post review comment
```

1. A PR opens or gets a comment. `windline-github` creates a **session** under a **project** (a repo path or workspace folder).
2. It sends a message of type **`internal`** (a wake-up).
3. `windline-agent` starts a run. `windline-codex` initializes.
4. Codex uses `windline-computer` to read and test the code.
5. The reply goes out through `windline-github` as the bot account.

With identity in play, the wake comes from a nested principal such as `plugin:windline-github:<username>`, which is capped by `plugin:windline-github`.

If a safety plugin is installed, it hooks `PreToolRun` and can cancel a call to the `windline-computer` exec tool (see [Events and hooks](#events-and-hooks)).

---

## 16. Open Questions

These are unresolved in the notes and are not decided in this doc.

1. **Hot reload.** Is hot reload wanted, or is v2 restart-only? The notes describe reload as desirable but hard because scopes initialize once, and the lifecycle (`load → ready → reload → unload`, restart-only first) was a proposal.
2. **Crash and hang handling.** Core "tries to survive", and a sole-provider crash can take down plugins that require its scope. How crashes and hangs of in-process plugins are isolated or handled is not defined.
3. **Install script.** How `install.sh` targets the Windline home directory. The layout under the home is `config.toml` at the home root, core storage under `data/`, and `data/<plugin>/` per plugin.
4. **UI scope shape.** None of the three UI proposals (typed component vocabulary, sandboxed escape hatch, live view with short-lived tokens) is adopted, and the problem of type-safe dynamic UI that doesn't favor the official UI is open.
5. **Data portability on provider swap.** Whether to add the proposed optional, versioned export capability to the agent scope.
6. **Native tools in harnesses.** Whether the inference manifest should declare native tools and whether they can be disabled (proposal only).
7. **SDK helpers.** Whether to ship the MCP proxy helper, the raw-API loop helper, and the permission-check helper (all proposals).
8. **Permission details.** Wildcard semantics (single segment versus `**`), approve-once versus approve-always, and the exact merge rule for requests are proposals.
9. **Name for linked principals.** What a set of linked principals is called ("people" was floated, name TBD).
10. **Principal log tagging.** Whether log lines are tagged with the acting principal (proposal).
11. **Service account definition.** Whether a service account is a principal with no channel (proposal).
12. **Vouching semantics.** Whether the parent prefix of a nested principal means "who vouches for this identity" (proposal).
13. **Presets.** Presets are bash scripts, and there is no CodeRabbit preset yet.
