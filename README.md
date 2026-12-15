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

## Install

Requirements: Git and [Bun](https://bun.sh/).

macOS and Linux (Bash):

```sh
curl -fsSL https://raw.githubusercontent.com/windlinehq/core/main/install.sh | bash
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/windlinehq/core/main/install.ps1 | iex
```

The installer clones Core into `~/.windline/core`, initializes the Windline
home, and makes `windline` available from `~/.local/bin`. Re-running it updates
a clean Core checkout with a fast-forward pull. See [the install guide](docs/INSTALL.md)
for PATH setup, Windows symlink details, and the optional `--stash` / `-Stash`
switch for saving local changes before an update.
