#!/usr/bin/env bash
set -euo pipefail

readonly REPOSITORY="https://github.com/windlinehq/core.git"
HOME_DIR="${WINDLINE_HOME:-${HOME:?HOME is not set}/.windline}"
BIN_DIR="${WINDLINE_BIN_DIR:-${HOME:?HOME is not set}/.local/bin}"
CORE_DIR="${HOME_DIR}/core"
STASH_LOCAL_CHANGES=false

for argument in "$@"; do
  [[ "$argument" == "--stash" ]] || {
    printf 'Usage: install.sh [--stash]\n' >&2
    exit 2
  }
  STASH_LOCAL_CHANGES=true
done

fail() {
  printf 'Windline install: %s\n' "$*" >&2
  exit 1
}

command -v git >/dev/null 2>&1 || fail "Git is required. Install Git and run this script again."
command -v bun >/dev/null 2>&1 || fail "Bun is required. Install Bun and run this script again."
if ! bun -e "process.exit(Bun.semver.satisfies(Bun.version, '>=1.4.0') ? 0 : 1)"; then
  fail "Found Bun $(bun --version). Windline requires Bun 1.4.0 or newer to read its lockfiles. Upgrade Bun and run this script again."
fi

mkdir -p "$HOME_DIR"
if [[ -L "$CORE_DIR" ]]; then
  fail "Refusing to install through a symbolic link at $CORE_DIR."
elif [[ -e "$CORE_DIR" ]]; then
  [[ -d "$CORE_DIR/.git" ]] || fail "$CORE_DIR exists but is not a Git clone. Move it aside and run this script again."

  origin="$(git -C "$CORE_DIR" remote get-url origin 2>/dev/null)" \
    || fail "Could not read the Git origin for $CORE_DIR."
  case "$origin" in
    https://github.com/windlinehq/core.git|https://github.com/windlinehq/core|git@github.com:windlinehq/core.git|ssh://git@github.com/windlinehq/core.git) ;;
    *) fail "The Git origin at $CORE_DIR is not windlinehq/core ($origin)." ;;
  esac

  branch="$(git -C "$CORE_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null)" \
    || fail "The Git clone at $CORE_DIR is detached. Check it out on main and rerun this script."
  [[ "$branch" == "main" ]] || fail "The Git clone at $CORE_DIR is on '$branch', not main. Check out main and rerun this script."

  changes="$(git -C "$CORE_DIR" status --porcelain --untracked-files=normal)"
  if [[ -n "$changes" ]]; then
    [[ "$STASH_LOCAL_CHANGES" == true ]] || fail "The Git clone at $CORE_DIR has local changes. Commit or stash them, or rerun with --stash."
    git -C "$CORE_DIR" stash push --include-untracked --message "windline installer $(date -u +%Y%m%d-%H%M%S)"
    changes="$(git -C "$CORE_DIR" status --porcelain --untracked-files=normal)"
    [[ -z "$changes" ]] || fail "Git could not stash all local changes in $CORE_DIR."
  fi
  git -C "$CORE_DIR" pull --ff-only origin main
else
  git clone --depth 1 --branch main "$REPOSITORY" "$CORE_DIR"
fi

CORE_DIR="$(cd "$CORE_DIR" && pwd -P)"
HOME_DIR="$(mkdir -p "$HOME_DIR" && cd "$HOME_DIR" && pwd -P)"
BIN_DIR="$(mkdir -p "$BIN_DIR" && cd "$BIN_DIR" && pwd -P)"

(
  cd "$CORE_DIR"
  bun install --frozen-lockfile
  bun run build:sdk
  WINDLINE_HOME="$HOME_DIR" bun -e 'import { ensureHome } from "./src/home.ts"; await ensureHome(process.env.WINDLINE_HOME!);'
)

readonly LINK="$BIN_DIR/windline"
readonly ENTRY="$CORE_DIR/bin/windline.ts"
if [[ -L "$LINK" ]]; then
  current_target="$(readlink "$LINK")"
  [[ "$current_target" == "$ENTRY" ]] || fail "$LINK is already a symbolic link to another target ($current_target)."
elif [[ -e "$LINK" ]]; then
  fail "$LINK already exists and is not the Windline symlink. Move it aside and run this script again."
else
  ln -s "$ENTRY" "$LINK"
fi

printf 'Windline Core is installed at %s\n' "$CORE_DIR"
printf 'The windline command links to %s\n' "$LINK"
case ":${PATH}:" in
  *":$BIN_DIR:"*) ;;
  *) printf 'Add this directory to your PATH to use windline in new terminals:\n  %s\n' "$BIN_DIR" ;;
esac
printf 'Run: windline --help\n'
