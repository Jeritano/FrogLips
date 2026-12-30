#!/bin/bash
# Refuses a release that would be built from anything besides the commit.
#
#   scripts/check-release-source.sh          the checkout and the folders above it
#   scripts/check-release-source.sh crates   the Rust crates cargo has unpacked
#
# A plain `git status` is not enough: a file named in .git/info/exclude or in
# an ignored folder never shows up in it, an index entry can be marked as
# unchanged, and the repository's own settings can name programs git runs
# during the check. Cargo and Node also look for settings and packages in the
# folders above the checkout, and cargo does not look again at crate sources it
# has already unpacked.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

if [[ "${1:-}" == "crates" ]]; then
  exec python3 -I scripts/check-crate-sources.py src-tauri/Cargo.lock \
    "${CARGO_HOME:-$HOME/.cargo}/registry"
fi

problems=()

# ── The checkout is the commit ──────────────────────────────────────────────
# The comparison runs in a git folder made for it, which borrows only the
# checkout's stored objects. The checkout's own settings, exclude list,
# attributes, hooks and index play no part, and neither do the user's.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY \
      GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
commit=$(git rev-parse --verify 'HEAD^{commit}') || exit 1
common=$(git rev-parse --path-format=absolute --git-common-dir) || exit 1
own=$(mktemp -d) || exit 1
trap 'rm -rf "$own"' EXIT
listing="$own/listing"
fresh_git() {
  git --git-dir="$own/git" --work-tree="$PWD" -c core.bare=false \
    -c core.excludesFile=/dev/null -c core.attributesFile=/dev/null "$@"
}
if ! { git init -q --bare --template= "$own/git" &&
  mkdir -p "$own/git/objects/info" &&
  printf '%s\n' "$common/objects" > "$own/git/objects/info/alternates" &&
  fresh_git update-ref --no-deref HEAD "$commit" &&
  fresh_git read-tree "$commit" &&
  fresh_git status --porcelain -z --no-renames --untracked-files=all \
    --ignored=matching > "$listing"; }; then
  echo "✗ The checkout could not be compared with $commit." >&2
  exit 1
fi

# Ignored files the build makes anew or never reads. Everything else that is
# ignored is refused: vite reads .env files, cargo reads .cargo folders, and
# whatever is in public/ is shipped.
made_anew_or_unread() {
  case "$1" in
    node_modules | node_modules/ | dist/) return 0 ;; # npm ci, vite build
    src-tauri/target | src-tauri/target/ | src-tauri/gen/ | src-tauri/gen/schemas/) return 0 ;;
    test-results/ | playwright-report/ | playwright/.cache/ | logs/) return 0 ;;
    .claude/* | .vscode/* | .idea/*) return 0 ;; # editor and assistant folders
    .DS_Store | */.DS_Store) return 0 ;;
  esac
  return 1
}
while IFS= read -r -d '' entry; do
  path=${entry:3}
  case "${entry:0:2}" in
    '!!') made_anew_or_unread "$path" || problems+=("ignored by git, but the build may read it: $path") ;;
    '??') made_anew_or_unread "$path" || problems+=("not in the commit: $path") ;;
    *) problems+=("differs from the commit: $path") ;;
  esac
done < "$listing"

# ── The folders above the checkout ──────────────────────────────────────────
# Cargo reads .cargo/config files and a workspace's Cargo.toml there, and Node
# finds packages and programs in a node_modules folder there. ~/.cargo and
# CARGO_HOME are cargo's own settings folder, which the user keeps and
# sandboxed commands cannot write.
# Whether a node_modules folder holds a package or a program. A tool's own
# hidden cache folder in it is nothing Node would load.
holds_packages() {
  local entry
  for entry in "$1"/* "$1/.bin"; do
    [[ -e "$entry" || -L "$entry" ]] && return 0
  done
  return 1
}
physical() { (cd "$1" 2>/dev/null && pwd -P); }
own_cargo=("$(physical "$HOME/.cargo")" "$(physical "${CARGO_HOME:-$HOME/.cargo}")")
above=()
dir=$(pwd -P)
while [[ "$dir" != "/" ]]; do
  dir=$(dirname "$dir")
  above+=("$dir")
  at=${dir%/}
  for name in .cargo/config .cargo/config.toml Cargo.toml node_modules; do
    [[ -e "$at/$name" || -L "$at/$name" ]] || continue
    if [[ "$name" == .cargo/* ]]; then
      real=$(physical "$at/.cargo")
      [[ -n "$real" && ( "$real" == "${own_cargo[0]}" || "$real" == "${own_cargo[1]}" ) ]] && continue
    elif [[ "$name" == node_modules ]]; then
      holds_packages "$at/$name" || continue
    fi
    problems+=("in a folder above the checkout, where the build would use it: $at/$name")
  done
done

if [[ ${#problems[@]} -gt 0 ]]; then
  echo "✗ The build would take in more than commit $commit:" >&2
  printf '    %s\n' "${problems[@]}" >&2
  echo "  Commit what belongs to the release and move the rest away, then run it again." >&2
  exit 1
fi
echo "✓ The checkout is exactly $commit: every tracked file compared, no untracked file, and no ignored file the build reads"
echo "✓ No cargo settings, workspace or Node packages above the checkout (looked in: ${above[*]})"
