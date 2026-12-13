# Windline Core

Windline Core is the plugin runtime for Windline, built with Bun and TypeScript.
The `@windline/sdk` workspace package in `packages/sdk` defines scope contracts,
core runtime types, and permission node helpers. Plugins own their behavior and data.

## Development

```sh
bun install
bun run build:sdk
bun test
bun run typecheck
```
