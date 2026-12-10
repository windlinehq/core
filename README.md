# Windline Core

Windline Core is the plugin runtime for Windline v2, built with Bun and TypeScript.
The `@windline/sdk` package defines scope shapes. Plugins own their behavior and data.

## Development

```sh
bun install
bun test
bun run typecheck
```

The local `@windline/sdk` in `vendor/windline-sdk` is a temporary stand-in that
provides scope metadata types. Replace the file dependency with the npm package
once `@windline/sdk` is published.