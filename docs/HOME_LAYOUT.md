# Windline home

The default Windline home is `~/.windline`. Set `WINDLINE_HOME` to use another
folder. An explicit `home` option takes precedence over the environment variable.

```text
~/.windline/
  core/
  plugins/
  data/<plugin-name>/
  config.toml
```

`ensureHome` creates any missing `core/`, `plugins/`, and `data/` directories.
It creates an empty `config.toml` at the home root if the file is missing and
never overwrites an existing one.

`ensurePluginDataDir` creates `data/<plugin-name>/` for a plugin. Calling it
when a plugin is installed or registered is planned for section 2 of the
checklist and is not wired yet. Core never reads or writes inside that
directory.

Use a separate home for each agent instance. Back up an instance by copying its
home folder.
