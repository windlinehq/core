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

## Scopes

The exported `scopes` catalog is deeply frozen and lists all seven `@1` scopes with their cardinality:

| Scope | Cardinality | Role |
| --- | --- | --- |
| `agent@1` | `single` | Projects, sessions, canonical transcripts, turns, tool orchestration, compaction, and user interactions |
| `context@1` | `single` | System prompt entries, instruction file loading, skills, metadata-only decorators, transform rules, and budget math |
| `triggers@1` | `single` | Scheduled, event-driven, and external session-attached triggers |
| `auth@1` | `multiple` | User sign-in flows and external identity attachment |
| `inference@1` | `multiple` | Stateless model inference (`run()` with plain messages or `ContextHandoff`), model discovery, and capabilities |
| `tools@1` | `multiple` | Tool discovery, schema definition, and invocation |
| `secret@1` | `multiple` | Plugin and user secret storage, retrieval, metadata lookup, and rotation |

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

### Building permission nodes and editable field lists

```ts
import {
  AGENT_EDITABLE_FIELDS,
  agentPermissions,
  inferencePermissions,
  mintTokenPermissionNode,
  secretPermissions,
} from "@windline/sdk";

const sessionWrite = agentPermissions.sessionWrite("sess_01");
const providerRun = inferencePermissions.providerRun("windline-codex");
const mintNode = mintTokenPermissionNode("oidc:alice@example.com");
const secretRead = secretPermissions.plugin("windline-anthropic", "read");
const editable = AGENT_EDITABLE_FIELDS;
```

## License

AGPL-3.0-only. See [LICENSE](./LICENSE).
