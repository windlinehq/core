# Windline home

The default Windline home is the user's `.windline` directory.
Set `WINDLINE_HOME` to use another folder. An explicit `home` option takes precedence over the environment variable.

```text
<windline-home>/
  core/
  plugins/
  data/<plugin-name>/
  config.toml
```

`ensureHome` creates any missing `core/`, `plugins/`, and `data/` directories.
It creates an empty `config.toml` at the home root if the file is missing and
never overwrites an existing one.

The config file format is provisional. Each top-level TOML table is the slice
for the plugin with that name. For example, `[example-plugin]` starts that
plugin's slice. Core reads the file once per start and skips top-level values
that are not tables and tables for plugins that are not installed. An empty
file supplies no slices. A TOML parse error stops startup. Core leaves the
file contents as written.

`ensurePluginDataDir` creates `data/<plugin-name>/` for a plugin. Core calls it
when a plugin is registered at start. Core never reads or writes inside that
directory.

Use a separate home for each agent instance. Back up an instance by copying its
home folder.
