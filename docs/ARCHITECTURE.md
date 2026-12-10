# Windline v2 Architecture

> **Status:** Draft, built only from the Windline v2 interview notes (Dec 4–6, 2026).
> **Conventions used in this doc:**
> - **Decision** means the maintainer decided it.
> - **Proposal** means it was suggested during the interview and not yet adopted. Proposals are not part of the design until confirmed.
> - **Open** means unresolved. All open items are collected in [Open Questions](#16-open-questions).

---

## Contents

1. [Vision and principles](#1-vision-and-principles)
2. [Core](#2-core)
3. [Scopes](#3-scopes)
4. [Plugins and data ownership](#4-plugins-and-data-ownership)
5. [The agent scope and windline-agent](#5-the-agent-scope-and-windline-agent)
6. [Context](#6-context)
7. [Channels](#7-channels)
8. [IAM: principals and permissions](#8-iam-principals-and-permissions)
9. [Trust model](#9-trust-model)
10. [UI](#10-ui)
11. [Install and filesystem layout](#11-install-and-filesystem-layout)
12. [Scheduling](#12-scheduling)
13. [Networking between installs](#13-networking-between-installs)
14. [Testing](#14-testing)
15. [Example flow: a PR review agent](#15-example-flow-a-pr-review-agent)
16. [Open Questions](#16-open-questions)

---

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

1. **Core is a plugin core, nothing more.** Core has no idea what is being built on it, in the way the hands that snap pieces together don't need to know the final model (the "AT-AT walker" analogy from the interview).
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

The core list was proposed during the design interview and the notes record no objection. Treat it as the working list, not a signed-off one.

- **Loads plugins** and checks their manifests.
- **Matches scopes.** It reads each scope's metadata (including cardinality) before loading a provider, and wires consumers to providers.
- **Stamps the caller's identity** on every call. Scopes expose the caller's name, and the secrets design (see [Scopes](#3-scopes)) depends on this identity being unforgeable.
- **Carries events** (the event bus with pre/run/end hooks and cancel). Payloads are opaque to core.
- **Runs the plugin lifecycle** (see below).
- **Hands plugins shared utilities:** configuration and a logger.

Nothing else.

### What core explicitly does not do

- **No HTTP.** External APIs are plugins (for example `windline-api`).
- **No networking.** Core knows nothing about networking, and there is no install-to-install protocol (see [Networking](#13-networking-between-installs)).
- **No session storage.** Core never touches session rows. The agent plugin owns them.
- **No knowledge of event contents.** It knows what an event is and passes it along.
- **No scheduling, no channels, no UI.** These are plugins.
- **No permission logic.** Core carries the call and the caller identity. The `iam` scope is the source of truth for permissions.

### Lifecycle

The lifecycle step is called **refresh**, not "reload". When a plugin is added or removed, core notifies the other plugins so they can update anything that expects a particular plugin or scope to exist.

> **Proposal:** The lifecycle is `load → ready → reload → unload`, with v2 shipping **restart-only** (no hot reload) first.
> **Open:** Whether hot reload is wanted at all. It is described as desirable but hard, because scopes initialize once. See [Open Questions](#16-open-questions).

### Crashes

**Decision:** Core tries to survive a plugin crash. If the crashed plugin is the sole provider of a scope, plugins that *require* that scope can be taken down with it.

**Open:** Crash and hang isolation for in-process plugins, and what core does about a hung plugin, is not settled.

### Config

**Decision:** Config is the one thing plugins do not own.

- There is a single `config.toml`, owned by core and the CLI.
- It has one slice per plugin, and core hands each plugin its slice.
- This fits the goal that an agent can configure Windline by editing `config.toml`.

**Decision:** Each plugin ships a **schema for its config slice**. One schema serves three purposes:

1. Validating `config.toml` at boot.
2. Telling agents what is editable.
3. Generating settings forms in the UI. This is the successor to v1's Settings scope.

### Logger

**Decision:** Core provides a logger the same way it provides config: a shared utility handed to plugins.

> **Proposal:** Tag every log line with the acting principal, for example "plugin:windline-github:alice did X". This falls out of the identity stamping core already does.

---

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

### Cardinality

**Decision:** Scope metadata includes **cardinality**: can more than one provider load at once?

- Core reads this before loading a provider.
- A provider that violates cardinality is disabled.
- If priority or ordering cannot pick a single provider, boot fails.

For example, a plugin cannot provide `agent` if another agent provider is already loaded.

### One plugin, many scopes

**Decision:** One plugin can provide any number of scopes, as long as it doesn't break the scope rules (cardinality). There is no "one plugin, one scope" restriction.

### Requiring and wanting scopes

**Decision:** Plugins declare dependencies on scopes in two strengths:

- **require:** the plugin cannot work without the scope.
- **want:** the plugin works better with the scope, and degrades gracefully without it.

Example: a safety plugin *requires* `agent` (it hooks `PreToolRun`) and *wants* `secret` (for a VNC password; without it, VNC simply isn't secured).

### Events and hooks

Everything in Windline is an event, and most events get **pre**, **run**, and **end** stages.

**Decisions:**

- All **pre** hooks run asynchronously, at the same time. There is **no priority ordering**.
- Pre hooks **can modify the event**.
- **Any cancel wins.** If any pre hook cancels, the run stage never happens, and the end stage knows about the cancel. Other pre hooks still run, but any edits they made are moot.
- Edits **append to a change log** over the original data instead of overwriting it. The run stage receives the final data plus the history. The end stage can see who changed what.

```mermaid
sequenceDiagram
    participant S as Scope owner (emits event)
    participant C as Core (carries envelope)
    participant H1 as Pre hook A
    participant H2 as Pre hook B (e.g. safety)
    participant R as Run (provider)
    participant E as End hooks
    S->>C: emit event (original payload)
    par all pre hooks run concurrently
        C->>H1: pre
        H1-->>C: edit (appended to change log)
    and
        C->>H2: pre
        H2-->>C: cancel
    end
    alt any pre hook cancelled
        C--xR: run skipped
        C->>E: end (aware of cancel + change log)
    else no cancel
        C->>R: run (final payload + change log)
        R-->>C: result
        C->>E: end (result + who changed what)
    end
```

Example: a safety plugin hooks `PreToolRun`, checks whether the tool is the `windline-computer` exec tool, and cancels the event.

### The secret scope

A `secret` scope exposes secrets to plugins. Providers could be the Bitwarden CLI, 1Password (someday), or `windline-filesecret` (an env file).

Because scopes expose the caller's identity, the secrets plugin keeps a creator table and denies a secret to any plugin that didn't create it. This only works if core stamps identity in a way plugins cannot forge.

### New scopes

**Decision:** New scopes should preferably be **PR'd into the official SDK**. The reason is to avoid needing a plugin for a plugin. The maintainer will likely accept a proposed scope or rewrite it to be better. The official SDK stays the single source of truth for scope definitions.

---

## 4. Plugins and data ownership

### What a plugin is

- **Decision:** A plugin is **Bun TypeScript**, loaded **in core's process**.
- There is no multi-language support by design. A plugin can still bridge to anything, as long as it speaks the scope it provides. Examples from the interview: a Python process over JSON-RPC, or a remote Codex over TCP. Other plugins don't see or care.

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

## 8. IAM: principals and permissions

An `iam` scope handles human and plugin identity and authorization. The aim is that every resource has an owner and permissions.

### Principals

A **principal** is an identity that can act in Windline.

- Human principals look like `channel:handle`, for example `imessage:<phone number>`.
- Principals can be **linked into a person** (the name for this is still TBD; "people" was floated). A person can have many points of contact grouped into one user.
- **Service accounts** are supported as principals.

> **Proposal:** Service account = a principal with no channel.

### Plugins are principals

**Decision:** Plugins are principals too, for example `plugin:windline-github`. They live in the same iam world as humans. Core stamps `plugin:<name>` as the caller identity, and `iam` resolves permissions for it like any other principal.

### Layered (nested) principals

**Decision:** Principals are layered, for example `plugin:windline-github:<username>`. A PR comment wake-up comes from the nested principal: the GitHub user, under the plugin that vouches for them. They nest **arbitrarily deep** (the notes use `1:2:3:4:5:6:7:8:9` as a valid example).

> **Proposal:** The parent prefix means "who vouches for this identity". Nested principals can still be linked into a person.

### Parents hard-cap their children

**Decision:** Permission granularity goes **down**, not up.

- A parent holds a broad pool of permissions. Children receive specific permissions drawn from that pool.
- A child can **never** do more than its parent: effective permissions = the child's grants ∩ the parent's.
- The cap applies at every level, so effective permissions are the **intersection down the whole chain**.
- This is a hard cap. It is **not** the Discord-style "most specific explicit rule wins" model, where a child's allow can override a parent's deny.

```mermaid
flowchart TB
    Root["plugin:windline-github<br/>(broad pool)"]
    U1["plugin:windline-github:alice<br/>(subset of parent)"]
    U2["plugin:windline-github:someuser<br/>(subset of parent)"]
    Deep["plugin:windline-github:alice:...<br/>(subset of alice)"]
    Root --> U1
    Root --> U2
    U1 --> Deep
    note["effective(child) = grants(child) ∩ effective(parent)"]
    Deep -.-> note
```

### Permissions

**Decisions:**

- Permissions are **strings defined in scopes** (in the SDK). Examples: `agent.sessions.read`, `agent.sessions.send`, `context.system.edit`.
- They can target a **specific resource** with a path segment: `agent.sessions.<sessionid>.read`. The resource ID is just another segment.
- **Wildcards** are allowed, for example `agent.sessions.*` or `agent.sessions.*.read`.
- **Providers enforce their own permissions.** A provider can check its own permissions and the permissions of the calling plugin or principal. `iam` is the source of truth, and providers ask it.
- A provider may legitimately skip checks. For example, a wide-open single-user agent plugin might do so. It is the provider's choice.

> **Proposals:**
> - Wildcards match a single segment, with `**` possibly matching several.
> - The SDK ships a permission-check helper or decorator on scope methods so that enforcement is consistent and easy to include.

### Granting: manifest and approval queue

**Decisions:**

- A newly installed plugin gets **whatever its manifest asks for**.
- Otherwise, there is a **permissions table** with an **approval queue**. The first time a principal tries something it hasn't been granted, the request is queued, and the owner approves it **from the CLI**.
- The first attempt returns **pending**.
- If the request is **denied**, later calls simply fail as **no permission**. After that first attempt, the principal must **explicitly request** the permission.
- Requests **widen in place**. For example, a plugin reads a session and is told `agent.sessions.read` is pending, then asks for `agent.sessions.*`. The pending request is updated to `agent.sessions.*`, so there is one grant instead of two asks.
- A **parent principal can approve its children's requests**, as long as the parent itself holds that permission. This is consistent with the hard cap: a parent can only hand out from its own pool.
- The ask goes to the `iam` scope, not to core. Core only carries the call.

```mermaid
stateDiagram-v2
    [*] --> Pending: first unauthorized attempt
    Pending --> Granted: approved (owner via CLI, or parent that holds it)
    Pending --> Denied: denied
    Pending --> Pending: wider request replaces narrower (superset replaces subset)
    Denied --> Pending: principal explicitly requests again
    Denied --> Denied: calls fail as no-permission
```

> **Proposals:**
> - Approvals write grants into the iam table, with the option of approve-once versus approve-always.
> - The superset-replaces-subset rule is how request merging works in the queue.

---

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
~/.windline/
├── core/        # core
└── plugins/     # installed plugins
(+ data)
```

> The listing shows only what the notes name (`~/.windline/core`, `~/.windline/plugins`, and data). Where `config.toml` and data live inside the home is not specified.

### One home per agent

**Decision:** One Windline install and home per agent instance. Installs are cheap.

- A fresh agent is a fresh home.
- Plugin ports need adjusting per instance.
- Because a home is self-contained, backing up is copying the folder and deleting an agent leaves nothing behind elsewhere on the system.

### CLI and install flow

- The `windline` CLI is near-embedded in core. It edits files (and git). It is essentially a convenient way to talk to core.
- The original install story: `git clone windlinedev/windline-core && ./install.sh`, which sets up the `windline` CLI and core, followed by `windline plugin install <github url>` for each plugin (agent, context, github, codex, computer).
- Presets are bash scripts. There is no CodeRabbit preset yet.
- Configuration is through `config.toml`. Agents can configure Windline themselves.

**Open:** The notes describe the install script from before the home-folder decision. How `install.sh` targets `~/.windline` is not specified.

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
3. **Install script and the home folder.** How `install.sh` and `windline plugin install` target `~/.windline`, and what the exact layout under it is (including where `config.toml` and plugin data live).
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
