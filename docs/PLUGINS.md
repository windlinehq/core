# Plugins

The manifest location and format, entry module contract, and startup rules
below are provisional.

## Manifest

Core scans directories under `~/.windline/plugins/` for a regular
`windline.json` file. It skips directory links and rejects manifest links.
Each manifest is a JSON object with these fields.

- `name` must match the plugin folder name and pass the data directory name rule.
- `entry` is a relative path to a `.ts` or `.js` file. Both the path and its
  resolved target must stay inside the plugin folder and use one of those
  extensions.
- `provides`, `require`, and `want` list scope references such as `example@1`.
  Scope names start with a lowercase letter and use lowercase letters, digits,
  and hyphens. Versions are positive decimal integers without leading zeros.
  A plugin cannot require or want a scope and version it provides itself.
- `hooks` and `permissions` list non-empty strings. Core stores them as declared.
- `config` is an optional JSON object for the plugin's config schema. Core
  stores it as declared.

Omitted lists default to empty. Each list must have unique entries. Unknown
top-level fields are errors.

## Startup

Core checks all manifests and entry files, then creates `data/<name>/` for
each valid plugin. It imports each eligible entry in its own process. The entry
module exports an object with an `init(context)` method as its default export.
Core awaits `init`. The context contains `name`, `dataDir`, and
`missingWantedScopes`. Plugin authors can import the types from `@windline/sdk`.

A plugin is eligible once every required scope has a started provider for its
exact name and version. Core starts eligible plugins in plugin name order. Each
successful `init` registers the plugin for every scope in `provides`. Wanted
scopes never delay startup. `missingWantedScopes` lists the wanted scopes with
no started provider when `init` runs.

When no further plugin can start, core rejects each remaining plugin and lists
its missing required scopes. This includes cycles that have no started provider
for a required scope. Core also reports manifest, data directory, import, and
`init` errors and continues starting eligible plugins.

`startCore({ home, log })` returns the resolved `home`, started `plugins` with
their manifests and data paths, and `rejected` plugins with their names and
reasons. `providers(scopeRef)` lists provider names in startup order. `log`
defaults to `console.error`.
