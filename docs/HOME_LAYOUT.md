# Windline home

The default Windline home is `~/.windline`. Set `WINDLINE_HOME` to use another
folder. An explicit `home` option takes precedence over the environment variable.

This working layout is provisional while [open question #3](./CORE_CHECKLIST.md#open-questions-that-affect-this-checklist) is unresolved.

```text
~/.windline/
  core/
  plugins/
  data/<plugin-name>/
  config.toml
```

On first boot, `ensureHome` creates any missing `core/`, `plugins/`, and `data/`
directories. It leaves `config.toml` and plugin data alone. `pluginDataDir`
returns the path for a plugin, which creates and manages its own directory.

Use a separate home for each agent instance. Back up an instance by copying its
home folder.
