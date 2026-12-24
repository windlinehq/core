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

Install Git and [Bun](https://bun.sh/) 1.4.0 or newer.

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

## Explore the CLI

Run `windline` in a terminal to browse commands, or jump into a menu with
`windline plugin`, `windline config` or `windline user`. Windline prompts for
missing arguments. Try `windline permission check` to pick a user and enter
a permission node. Use `windline <command> --help` to see the syntax.

## Run and update

Run `windline runtime` in the foreground, or use `windline service install`
to run it in the background now and at sign-in. Use `windline update` to
refresh the CLI, Core and installed plugins. It saves local changes in Git stashes.
Restart with `windline runtime restart` or `windline service restart` to
load the changes. On Linux, use `windline service logs` for recent entries or
`windline service logs --watch` to follow them live. See the [CLI guide](docs/CLI.md)
for service management and stash recovery.

## Change plugins while Windline runs

`windline plugin install` asks the running runtime to start the new plugin.
You can also use a plugin's name or shortname to turn it off, turn it back on,
or load source edits from disk.

```sh
windline plugin disable codex
windline plugin enable codex
windline plugin reload codex
```

Windline remembers which plugins you disable across restarts. Disabling
the last provider of a required scope also stops the plugins that need it.
Enabling the provider lets those plugins start again.

Reload picks up edits to the plugin and its local imports. Run it explicitly
after editing a linked checkout. Restart Windline after changing Core or
dependencies in `node_modules`.

## Configure plugins

SDK 0.3.0 uses one `config.toml` for the CLI, plugins, and Settings UI. Run
`windline schema <plugin>` to see all supported fields. Fields marked live
take effect when you save. See [Plugin configuration](docs/CONFIGURATION.md)
for permissions, dynamic choices and actions, and the upgrade from 0.2.

## Manage access

Run `windline user list` to find your Core user ID. For example, to let
`asher` list models and verify the result, run the following commands.

```sh
windline permission grant asher inference.models.read
windline permission check asher inference.models.read
```

See [Managing permissions](docs/CLI.md#managing-permissions) for sign-in
issuer requirements, group access, deny rules and plugin service accounts.
