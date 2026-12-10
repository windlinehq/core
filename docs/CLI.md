# Windline CLI (provisional)

The `windline` bin in `package.json` runs with Bun. From this checkout, run
`bun bin/windline.ts --help` to see the commands. The CLI uses `WINDLINE_HOME`
or defaults to `~/.windline`. Tests can call `runCli` with an explicit home.

Each command reads from disk as needed. The CLI creates no files, starts no
plugins, and leaves `data/<plugin>/` alone. It requires an existing home and
rejects links at `config.toml` and `plugins/` when it reads those paths.

| Command | Output |
| --- | --- |
| `windline home` | Resolved home path. |
| `windline config path` | Path to `config.toml`, even if the file is missing. |
| `windline config show` | UTF-8 text of `config.toml`, with comments and line endings as written. |
| `windline config show <plugin>` | The named TOML table as indented JSON. An absent table is an error. The plugin need not be installed. |
| `windline config validate` | Core's TOML parse result, with the same 1 MiB limit. The output reports that schema validation is unavailable. |
| `windline plugin list` | One line per plugin folder in name order, with its quoted name and manifest status or rejection reason. |
| `windline schema` | A JSON object keyed by plugin name, with schemas from valid manifests that declare one. |
| `windline schema <plugin>` | One schema as JSON. A missing or rejected plugin or an absent declaration is an error. |

`--help` prints usage and exits with code 0. Usage errors go to stderr with
code 2. Other errors go to stderr with code 1. A completed `plugin list` exits
with code 0 even if some manifests were rejected.
