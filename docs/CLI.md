# Windline CLI

The `windline` bin in `package.json` runs with Bun. From this checkout, run
`bun bin/windline.ts --help` to see the commands. To install Core and place a
launcher in `~/.local/bin`, use the platform installer described in
[INSTALL.md](./INSTALL.md). The CLI uses `WINDLINE_HOME` or defaults to the
user's `.windline` home directory. Tests can call `runCli` with an explicit
home.

The CLI requires an existing home except when controlling or removing an
installed service or reading its logs. It rejects links at `config.toml` and
`plugins/` when it uses those paths. The `home`, `config path`, `config show`,
`config validate`, `plugin list`, and `schema` commands are read-only.

## Finding a command

Run `windline` with no arguments in a terminal. Use the arrow keys and Enter
to choose a command and action. **Back to commands** returns to the main
menu. **Exit** closes it. Ctrl+C cancels a prompt with status 130.

You can start partway through a command. For example, `windline group`
opens the group menu, `windline group add` asks for a group and user, and
`windline group add editors` asks only for a user. Type to filter long
lists. For permission edits, enter one or more nodes separated by spaces.
For `config set`, enter a TOML value such as `true` or `"text"` without
shell escaping. The prompt masks the value and prints the saved key.

Commands that already work without extra arguments keep their defaults.
For example, `windline runtime` starts the runtime and `windline config show`
prints the whole file. Guided account and group deletion, sign-out, principal
detachment, config removal, service removal and updates ask for confirmation.
Complete commands run directly. Redirecting stdin or stdout disables prompts.

Use `windline --help` or `windline -h` for an overview. Run
`windline help permission` or `windline permission --help` for one group,
and `windline permission grant --help` for a single action. Flags after
a plugin name go to the plugin, so `windline plugin <name> --help` shows
that plugin's help. Redirected top-level help keeps the full command
reference.

## Commands

| Command | Output |
| --- | --- |
| `windline home` | Resolved home path. |
| `windline update` | Pulls Core and installed plugin checkouts. Prints one result per checkout and any saved stash IDs. |
| `windline runtime` or `windline runtime start` | Runs Core and its plugins in this terminal until stopped. |
| `windline runtime stop` | Stops the runtime for this home and waits for shutdown. |
| `windline runtime restart` | Stops the current runtime, if any, then starts a new one in this terminal. |
| `windline service install` | Registers a per-user background service and starts it immediately. |
| `windline service start`, `stop`, `restart` | Controls the installed service through the platform's service manager. |
| `windline service logs [--watch]` | Shows the latest 100 service journal entries on Linux. Add `--watch` to follow new entries. |
| `windline service uninstall` | Stops the service and removes its registration. |
| `windline user create <id>` | Creates a Core user without a login method. |
| `windline user list` | Prints one user ID per line, sorted by ID. |
| `windline user info <id>` | Prints the account, groups, auth attachments and effective permission lists as JSON. |
| `windline user revoke <id> <provider> [external-id]` | Revokes tokens for one provider or one specific identity and prints the number revoked. |
| `windline user delete <id>` | Deletes the Core account and its Core records. The built-in `root` account cannot be deleted. |
| `windline permission grant <user-id> <node> [node...]` | Adds direct allow rules. |
| `windline permission revoke <user-id> <node> [node...]` | Removes exact direct allow rules. |
| `windline permission deny <user-id> <node> [node...]` | Blocks access even when another rule allows it. |
| `windline permission undeny <user-id> <node> [node...]` | Removes exact direct deny rules. |
| `windline permission list <user-id>` | Prints direct `allow` and `deny` arrays as JSON. |
| `windline permission check <user-id> <node>` | Checks user and group rules. Prints `allowed` (exit 0) or `denied` (exit 1). |
| `windline group create <group-id>`, `info <group-id>`, `delete <group-id>` | Creates, inspects or deletes a group. Info includes members and rules as JSON. |
| `windline group list` | Prints one group ID per line. |
| `windline group add <group-id> <user-id>`, `remove <group-id> <user-id>` | Changes membership. |
| `windline group grant <group-id> <node> [node...]` | Edits group rules. Also accepts `revoke`, `deny` and `undeny`. |
| `windline principal attach <principal> <user-id>` | Binds a principal to an account. |
| `windline principal resolve <principal>`, `detach <principal>` | Prints the bound user ID or removes the binding. |
| `windline config path` | Path to `config.toml`, even if the file is missing. |
| `windline config show` | UTF-8 text of `config.toml`, with comments and line endings as written. |
| `windline config show <plugin>` | The named TOML table as indented JSON. An absent table is an error. The plugin need not be installed. |
| `windline config validate` | Parses `config.toml` with the 1 MiB limit and validates each installed plugin's slice against its declared JSON Schema 2020-12 `config` schema. |
| `windline config set <plugin> <key> <value>` | Sets a key, nested field or array item. Creates the file or table if needed. |
| `windline config unset <plugin> <key>` | Removes a key or array item. An absent key is an error. |
| `windline plugin list` | One line per plugin folder in name order, with its quoted name, disabled state, manifest status or rejection reason. |
| `windline plugin install` | Choose a Git remote or a local folder. Prints the installed plugin’s manifest name. See [Installing plugins](#installing-plugins) for flags. |
| `windline plugin enable <name-or-shortname>` | Enables a plugin immediately in a running runtime, or persists the change for the next start when the runtime is stopped. |
| `windline plugin disable <name-or-shortname>` | Disables a plugin immediately in a running runtime, or persists the change for the next start when the runtime is stopped. Disabled plugins are marked in `plugin list`. |
| `windline plugin reload <name-or-shortname>` | Reloads a plugin in the running runtime. The runtime must be running. |
| `windline plugin run <plugin> [args...]` | Starts core, passes `root`'s long-lived CLI token directly to the plugin's `run` function, and stops core when it finishes. |
| `windline plugin <name-or-shortname> [args...]` | Runs the installed plugin's `run` function with the remaining arguments. |
| `windline schema` | A JSON object keyed by plugin name, with schemas from valid manifests that declare one. |
| `windline schema <plugin>` | One schema as JSON. A missing or rejected plugin or an absent declaration is an error. |

## Managing users

These commands operate directly on the selected home's Core database. They
do not start plugins or require a working login provider. Anyone with write
access to this database can administer the instance.

```sh
windline user create asher
windline user list
windline user info asher
```

Use a provider's setup command to link credentials to an existing user.
The user ID stays the same across providers. In `info`, `authAttachments`
lists the provider names and external IDs. The `effectivePermissions`
lists combine user and group rules. Denies take precedence, and `root`
always has `*`.

To sign out one identity, pass the provider's canonical name and the external
ID shown in `info`. Omit the external ID to sign out all of that user's
identities on that provider.

```sh
windline user revoke asher windline-local alice
windline user revoke asher windline-local
```

Revocation preserves the attachment, so the user can sign in again.
Detaching through the provider removes the link and revokes that identity's
tokens. Both operations invalidate delegations signed with those tokens.
Tokens issued before Core recorded provider identities have no reliable
attribution and remain valid until expiry or individual revocation.

`windline user delete asher` permanently removes the Core user, tokens,
memberships, grants, denies and attachments. It leaves plugin-owned data
on disk. Check plugin records before reusing an ID.

## Managing permissions

Use `windline home` to confirm the instance and `windline user list` to find
your Core ID or another user's ID. A login name may differ from its Core ID.
The CLI has no active browser identity. Plugin commands run as `root`, which
already has every permission and rejects direct rule edits.

For example, give `asher` access to project listings and model discovery,
verify one permission and remove just the project grant.

```sh
windline permission grant asher agent.projects.read inference.models.read
windline permission check asher agent.projects.read
windline permission list asher
windline permission revoke asher agent.projects.read
```

Each edit saves all the supplied nodes together or none of them. Rules
apply to subsequent checks, including those on existing tokens. Repeat an
edit safely. Use `windline user info asher` for the combined lists and
`permission check` for the result after denies and wildcards. An unknown
user or invalid node gives an error on stderr and exit 1.

**Check the sign-in provider too.** Core requires a token issuer to hold the
account's grants, including inherited grants. When an attached provider's
service account lacks access, a grant can succeed and the next login can
fail. The CLI warns about missing rights on bound issuers after grants and
membership changes. It never copies grants to a different account.
For example, if you trust the local sign-in service with model discovery,
verify its binding and grant that specific node before granting it to users.

```sh
windline principal resolve plugin:localauth
windline permission grant localauth-issuer inference.models.read
```

### Groups and exceptions

Quote wildcards in the shell. `agent.projects.*` matches descendants such as
`agent.projects.read`. The global `*` grants every permission, including
administration. Prefer specific nodes. A deny overrides all matching allows.

```sh
windline group create editors
windline group grant editors 'agent.projects.*'
windline group add editors asher
windline group info editors
windline permission deny asher agent.projects.write
windline permission check asher agent.projects.write
windline permission undeny asher agent.projects.write
windline group remove editors asher
```

Revoking a direct allow leaves inherited access intact. Use `group revoke`
to remove an allow for the whole group. Deleting a group removes its rules
and memberships, which can restore access previously blocked by a deny.

### Plugin service accounts

A plugin may need its own permissions alongside the calling user's. Check
`windline principal resolve plugin:windline-agent` first. If it is unbound,
create and attach a dedicated account. For an existing binding, review
the returned ID and grant only the required nodes to that account.

```sh
windline user create windline-agent-service &&
  windline principal attach plugin:windline-agent windline-agent-service &&
  windline permission grant windline-agent-service inference.models.read
```

Attaching the same pair again is safe. Moving a principal requires an
explicit `windline principal detach plugin:windline-agent` first. Detaching
can remove restrictions on delegated calls. A principal binding does not
create login credentials. See the plugin's guide for the nodes it checks.

## Updating checkouts

`windline update` pulls the Core checkout that supplies the installed CLI.
If `WINDLINE_HOME` selects another home, it also pulls that home's Core
checkout when present. A shared checkout is updated only once. The
`core (CLI)` row includes installing locked Bun dependencies, rebuilding the
SDK and checking that the updated CLI can print help. These steps run even
when Git is already up to date so a failed build can be retried. The next
`windline` invocation uses the refreshed CLI through the existing launcher.

The updater discovers plugins in the selected home's `plugins/` folders
that contain a regular `windline.json`. It skips staging folders,
directory links, and plugins without a Git checkout. Each checkout must be
its own Git root. The command never pulls a parent repository containing
the home. It runs up to four independent pulls at once and serializes
worktrees that share Git metadata.

**Moving an existing plugin to the published SDK.** The updater pulls plugin
code and lockfiles but leaves installed plugin dependencies in place. If a
plugin changed from `link:../core/packages/sdk` to an npm version, stop the
runtime and run the following once in that updated plugin's folder.

```sh
bun install --production --frozen-lockfile --ignore-scripts --force
```

The `--force` flag replaces the old link even when the linked SDK has the
same version. Use `windline plugin reload <name-or-shortname>` for each
changed plugin while Windline is running. Start Windline to load changes made
while it was stopped.
Fresh installs already use the pinned package.

**Local changes are stashed before pulling.** Windline saves tracked and
untracked changes in the affected repository and prints the stash hash,
even if the subsequent pull fails. Changes stay in the stash until you
restore them. From that checkout, use `git stash list` to inspect stashes
and `git stash apply --index <hash>` to restore one with its staged changes.

Pulls are fast-forward only and use the current branch's upstream. Git runs
noninteractively with the same hook and configuration restrictions as
`plugin install`. Repositories without a remote or upstream are skipped.
A detached HEAD, an in-progress Git operation, or a failed pull marks that
checkout as failed. Other checkouts still run. The command exits with code 1
if any checkout failed. It leaves the running process alone. Restart the
runtime or service to load changes.

## Running Windline

Use `windline runtime` for foreground operation. Ctrl+C, SIGTERM and
`windline runtime stop` request a clean shutdown, including plugin unload
hooks. Only one CLI runtime can own a home at a time. A second start fails
and stopping an idle home succeeds. `windline runtime start --home <dir>`
can pin the home explicitly, as the Windows task does.

Plugin diagnostics go to stderr in the foreground. On Linux, run
`windline service logs` to read the latest 100 entries for the current user's
`windline.service` with `journalctl`. This works even when the service is stopped.
Use `windline service logs --watch` to keep following new entries. Press Ctrl+C
to stop watching without stopping Windline.

Look for `plugin <name>:` to identify the source. For a failed turn, search
for the same `run=<uuid>` in Agent and inference logs. The provider reports
the error category, retryability and elapsed milliseconds. A recovery
message, such as a failed session resume, can precede a successful turn.

Use `windline service install` to run Windline in the background at sign-in.
Stop any foreground runtime for that home first. Installation records the
current Bun executable, CLI path and Windline home. The service runs
`windline runtime start` under your account.

| Platform | Registration |
| --- | --- |
| Linux | systemd user unit `windline.service` in `$XDG_CONFIG_HOME/systemd/user` or `~/.config/systemd/user` |
| macOS | launchd agent `~/Library/LaunchAgents/hq.windline.runtime.plist` |
| Windows | Task Scheduler sign-in task `Windline-<user SID>` |

There is one service per user. Use `windline service restart` after updates
to keep it under the service manager. `windline service stop` leaves the
sign-in registration in place. Uninstall and reinstall to change the
service's home or executable paths. Uninstall preserves your plugins,
configuration and data.

## Configuration and plugin commands

The `plugin enable`, `plugin disable` and `plugin reload` commands accept a
canonical plugin folder name or a manifest shortname. If the runtime is
stopped, enable and disable save the requested state for its next start;
reload reports that the runtime must be started. A plugin installed while the
runtime is running is loaded automatically. If that load fails, the install
still completes and the CLI reports that you can retry with `plugin reload`
or restart the runtime. If the new plugin conflicts with a running provider
of a single-provider scope, Windline leaves the new plugin disabled. Disable
the old provider before enabling the replacement.

Use the canonical plugin name and a key relative to its table. Separate map
keys with dots. A decimal string on a map stays a string, including IDs
larger than JavaScript's safe integer range. A nested `*` selects the literal
key named `*`. Quote paths containing brackets or asterisks in your shell.

```sh
windline config set example 'guilds.123.channels.*.requireMention' true
windline config set example guilds.123.channels.456.requireMention false
windline config set example 'allowFrom[0]' '"123"'
windline config set example 'routes[0]' '{ spaceId = "space", mode = "reply" }'
windline config set example routes.0.mode '"subscribe"'
windline config unset example 'routes[0]'
```

Both `routes.0` and `routes[0]` address the first element of an existing
array. Use brackets to create an array when its parent is missing. An index
equal to the length appends. Gaps and negative indices fail. Removing an
element shifts the remaining items down. Removing a missing path fails.

Pass a TOML value as one argument. Newlines and trailing comments in the
argument are rejected. Direct single-key edits require a bare assignment
in a direct plugin table and preserve the line's spacing and trailing
comment. Nested edits can also address dotted tables, inline tables and
arrays of tables. Some edits rewrite the affected top-level value in inline
TOML, which can change its layout. Back up hand-formatted config first.

Core reparses edits before atomically replacing the file and preserves its
mode. Files over 1 MiB, symlinks and invalid TOML are rejected. Use
`windline config validate` to check plugin schemas. A running Core applies
valid live fields automatically. Reload the affected plugin or restart the
runtime for other fields.

## Installing plugins

Run `windline plugin install` in a terminal to choose a source. For a local
folder, choose **Symlink** to work on the plugin or **Copy** to install a
snapshot. To skip the prompts, supply the source and mode explicitly.

```sh
windline plugin install --git https://github.com/windlinehq/agent.git
windline plugin install --git git@github.com:windlinehq/agent.git
windline plugin install --local ./agent --copy
windline plugin install --local ./agent --symlink
```

These are alternatives. Each installs under the name declared in
`windline.json`. Use `--home <dir>` to target another Windline home.
With redirected input or output, supply all selections. Cancelling a
prompt exits with status 130. Use `windline plugin install --help` for usage.

- **Git** clones the committed files and keeps the checkout for
  `windline update`. Use HTTPS, SSH, a local Git path starting with
  `./` or `../`, an absolute Git path, or a local `file://` URL. Git runs
  without prompts, hooks, redirects, or submodule checkout. It skips
  system, global, and inherited command-line Git settings, including
  credential helpers and checkout filters. The original
  `windline plugin install <source>` form still accepts GitHub HTTPS URLs,
  `git@github.com:<owner>/<repo>.git`, absolute Git paths and local file URLs.
- **Copy** includes uncommitted, untracked and ignored files, except
  `.git` and `node_modules` at any depth. Check the folder for private files
  before copying. Later edits to the checkout leave the copy unchanged.
- **Symlink** points directly to the source folder using an absolute link
  (a junction on Windows). Prepare dependencies in that folder yourself.
  Keep it in place. Use `windline plugin reload <name-or-shortname>` after
  editing while Windline is running. Start Windline to load edits made while
  it is stopped.
  `windline update` skips linked folders and copies without Git metadata.

Install only trusted code. For copies and Git clones with a `package.json`,
Windline runs `bun install --production --ignore-scripts --no-save` in staging.
Windline plugins that use the SDK at runtime pin a release of `@windline/sdk`
from npm. A production install skips the local `@windline/core` dependency
used for development and integration tests. For a manual install of a trusted
checkout, run `bun install --production --ignore-scripts` in the plugin folder.
Older plugins that explicitly depend on `link:../core/packages/sdk` still need
the Core checkout that installed them.

The selected home must already contain a real `plugins/` directory.
Windline verifies the manifest and entry path without importing the plugin.
It refuses to overwrite any existing `plugins/<name>` path and makes sure
`data/<name>/` exists inside the home. Names starting with `.install-` are
reserved for staging and skipped during discovery. Check `windline plugin list`
and `windline config validate` before starting or restarting Windline.

## Guided plugin setup

Run `windline plugin <name> --help` to see whether an installed plugin
offers `setup`. For example, to configure Discord from a terminal with
the Discord and Agent plugins installed, run

```sh
windline plugin discord setup --help
windline plugin discord setup
windline config validate
```

Each plugin chooses its own questions. Use the masked prompt for a new
credential or select an existing secret when offered. Keep tokens out of
command arguments. Review the proposed changes before saving.

For a local chat account, set up the inference provider first (for example,
`windline plugin codex setup`), then run `windline plugin agent setup` to
choose a default model. If the person needs a Core account, create one
with `windline user create <id>`. Use `windline plugin localauth setup` to
link their login and `windline plugin ui setup` to grant chat access.

Follow the plugin's instructions for changes that need a reload. If the
runtime is running, use `windline plugin reload <name>`. Otherwise, the
next start picks up the saved settings.

## Running plugins

`plugin <name-or-shortname>` and `plugin run <canonical-name>` start core on
the resolved home, ensure `root`'s long-lived CLI token exists in
`data/root-cli.token` (mode `0o600`), and call the target plugin's
`run({ args, userId: "root", token, context, cli })` method. Arguments are
passed literally, including command names and flags. Core calls `runPlugin`
with the plugin's canonical manifest name; it does not remove prefixes from
arguments. If the plugin returns a numeric exit code, the CLI exits with that
code; otherwise it exits with 0.

Plugins that use the host `cli` helpers support `windline plugin <name> --help`
(or `help` / `-h`) for usage and `windline plugin <name>` with no arguments
on a TTY for an interactive menu. In scripts or pipes (redirected stdin or
stdout), prompts and menus are disabled; pass explicit subcommands, flags, and
`--json` where supported.

For an installed plugin that does not export a `run` method, running
`windline plugin <name> --help` (or `windline plugin <name>` with no arguments
on a TTY) prints a read-only overview with its scopes, any status displays,
config fields, UI actions, and `windline config` / `windline schema` commands.

Plugins can declare an optional lowercase `shortname` in `windline.json`.
Shortname matching is case-sensitive. The `list`, `install`, and `run` words
remain reserved for their existing CLI commands, so use
`windline plugin run <canonical-name>` to invoke a plugin whose canonical name
is one of those words. Explicit `plugin run` looks up only the exact canonical
name. A direct identifier that matches more than one plugin's canonical name
or shortname, including a canonical name colliding with another plugin's
shortname, fails as ambiguous and suggests the explicit form.

`--help` prints usage and exits with code 0. Usage errors go to stderr with
code 2. Other errors go to stderr with code 1. A completed `plugin list` exits
with code 0 even if some manifests were rejected.

## Progress and terminal styling

`plugin install` shows a spinner after 250 ms when stdout and stderr are TTYs,
`TERM` is not `dumb`, and `NO_COLOR` is unset or empty. It updates the current
Git phase and transfer detail. Clones that finish before the delay print no
progress line. When those terminal conditions are not met, install prints no
extra progress output. The final success line remains the same text.

An install reports a clone as stalled after `STALL_WINDOW_MS` (120 seconds)
without progress. Progress resets that window when an object's completed count
or received byte count increases in the current phase. Rate changes alone do
not count. On a stall, the error identifies the current phase and includes the
latest percent and byte count when available, followed by the time without
progress.

When both output streams are TTYs, `TERM` is not `dumb`, and `NO_COLOR` is
unset or empty, the CLI styles usage, plugin list statuses, install success,
validation success, account changes, permission checks, warnings and errors.
Otherwise, output stays plain. `home`,
`config path`, `config show`, `config show <plugin>`, and both `schema`
commands never receive styling. `config show` preserves the file text exactly;
the named config and schema commands print JSON as plain text.
