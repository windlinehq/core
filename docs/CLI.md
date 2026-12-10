# Windline CLI (provisional)

The `windline` bin in `package.json` runs with Bun. From this checkout, run
`bun bin/windline.ts --help` to see the commands. The CLI uses `WINDLINE_HOME`
or defaults to `~/.windline`. Tests can call `runCli` with an explicit home.

The CLI requires an existing home and rejects links at `config.toml` and
`plugins/` when it uses those paths. The `home`, `config`, `plugin list`, and
`schema` commands are read-only. Core starts plugins.

| Command | Output |
| --- | --- |
| `windline home` | Resolved home path. |
| `windline config path` | Path to `config.toml`, even if the file is missing. |
| `windline config show` | UTF-8 text of `config.toml`, with comments and line endings as written. |
| `windline config show <plugin>` | The named TOML table as indented JSON. An absent table is an error. The plugin need not be installed. |
| `windline config validate` | Core's TOML parse result, with the same 1 MiB limit. The output reports that schema validation is unavailable. |
| `windline plugin list` | One line per plugin folder in name order, with its quoted name and manifest status or rejection reason. |
| `windline plugin install <source>` (provisional) | The installed plugin's manifest name. |
| `windline schema` | A JSON object keyed by plugin name, with schemas from valid manifests that declare one. |
| `windline schema <plugin>` | One schema as JSON. A missing or rejected plugin or an absent declaration is an error. |

`plugin install` accepts `https://github.com/<owner>/<repo>` with or without
`.git`, and `git@github.com:<owner>/<repo>.git`. Tests can use absolute local
Git paths and `file://` URLs. Plugins are not on npm.

Install requires an existing `plugins/` directory in the resolved home. Git
clones without prompts, hooks, redirects, or submodule checkout. It skips
system, global, and inherited command-line Git settings, including credential
helpers and checkout filters. The CLI checks `windline.json` before
placing the checkout, including its `.git` directory, at `plugins/<name>/`.
The name comes from the manifest. If that path exists, the install fails.
Folder names starting with `.install-` are reserved for staging and skipped
by `plugin list` and core. On success the CLI makes sure `data/<name>/` exists.
Core loads the plugin on its next start.

`--help` prints usage and exits with code 0. Usage errors go to stderr with
code 2. Other errors go to stderr with code 1. A completed `plugin list` exits
with code 0 even if some manifests were rejected.
