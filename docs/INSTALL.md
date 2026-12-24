# Install Windline Core

Windline Core runs on macOS, Linux, and Windows with [Bun](https://bun.sh/)
1.4.0 or newer and Git installed. Check `bun --version` if you see
`UnknownLockfileVersion`. Upgrade Bun using the same method you used to
install it, then rerun the installer.

The installer clones `windlinehq/core` into
`$WINDLINE_HOME/core` (default `~/.windline/core`), installs the locked Bun
dependencies, builds the SDK workspace package, initializes the home layout,
and places a `windline` launcher in `~/.local/bin`.

## macOS and Linux

Run from Bash:

```sh
curl -fsSL https://raw.githubusercontent.com/windlinehq/core/main/install.sh | bash
```

The installer creates `~/.local/bin/windline` as a symbolic link to the
executable in the Core checkout. It does not edit shell startup files. If
`~/.local/bin` is not already on `PATH`, add this line to the startup file for
your shell (for example, `~/.zshrc` or `~/.bashrc`):

```sh
export PATH="$HOME/.local/bin:$PATH"
```

Open a new terminal or load the startup file, then run `windline --help`.

## Windows

Run from PowerShell:

```powershell
irm https://raw.githubusercontent.com/windlinehq/core/main/install.ps1 | iex
```

The installer links `~/.local/bin/windline.cmd` to the Core launcher and adds
`~/.local/bin` to your user `PATH`. Windows may require Developer Mode or an
elevated shell to create symbolic links. If link creation is unavailable, the
installer places a small `.cmd` launcher there instead. Start a new terminal
if the `windline` command is not found in the current one.

## Running from a Core checkout

Run both commands from the root of a fresh Core clone.

```sh
bun install --frozen-lockfile
bun bin/windline.ts --help
```

Core reads `@windline/sdk` from `packages/sdk/src`. Adding the npm package
inside this workspace can cause a dependency loop.

If you ran `bun install` with Bun 1.3, it may have rewritten `bun.lock`.
After upgrading Bun, check `git diff -- bun.lock` in the Core root. If the
changes came from the failed install, use `git stash push -- bun.lock` to
set them aside and rerun the installer. For a manual install on an older
checkout, run `bun install --frozen-lockfile` followed by `bun run build:sdk`
before starting the CLI.

## Home and updates

Set `WINDLINE_HOME` before installation to use another home directory. Set
`WINDLINE_BIN_DIR` to place the launcher in another directory. On Windows, the
selected bin directory is added to the user `PATH`, and a custom
`WINDLINE_HOME` is saved in the user environment. On macOS and Linux, also add
the `WINDLINE_HOME` export to your shell startup file if you want the custom
home to be selected in future terminals.

The installer can be run again to update Core. It only updates an existing
clone if its origin is `windlinehq/core`, its branch is `main`, and its working
tree is clean. Updates use a fast-forward pull, so local commits or changes are
left for you to resolve.

Pass `--stash` on macOS or Linux to stash tracked and untracked changes before
updating:

```sh
curl -fsSL https://raw.githubusercontent.com/windlinehq/core/main/install.sh | bash -s -- --stash
```

On Windows, run a downloaded installer with `-Stash`:

```powershell
$installer = [scriptblock]::Create((irm https://raw.githubusercontent.com/windlinehq/core/main/install.ps1))
& $installer -Stash
```

Stashed changes remain in Git's stash list; the installer does not reapply
them. From the Core clone, use these commands to review and restore the latest
stash:

```sh
git stash list
git stash pop
```

Existing plugins, data, and `config.toml` stay in the Windline home.
