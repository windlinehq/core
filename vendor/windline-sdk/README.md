# Windline SDK

`@windline/sdk` defines the TypeScript types Windline core and plugins use to
describe scopes and their cardinality.

## Publish

Run these commands from `vendor/windline-sdk`. The declarations and JavaScript
entry point are checked in, so there is no build step.

```sh
npm login
npm pack --dry-run
npm publish --access public
```

## Use the published SDK in core

After publishing, replace `"@windline/sdk": "file:./vendor/windline-sdk"` in
core's `package.json` with `"@windline/sdk": "^0.0.1"`. From the core repo root,
run the following commands.

```sh
bun install
bun test
```
