#!/usr/bin/env bash
# Build and verify the release before replacing the installed app.
set -euo pipefail
cd "$(dirname "$0")/.."

bun run tauri build --bundles app -- --locked

target_dir="${CARGO_TARGET_DIR:-$PWD/src-tauri/target}"
if [[ "$target_dir" != /* ]]; then
  target_dir="$PWD/src-tauri/$target_dir"
fi
app="$target_dir/release/bundle/macos/EasyDiff.app"
dest="/Applications/EasyDiff.app"
staging="$(mktemp -d /Applications/.easydiff-install.XXXXXX)"
backup="$staging/previous.app"
installed=false
cleanup() {
  if ! "$installed" && [[ -e "$backup" || -L "$backup" ]]; then
    if [[ -e "$dest" || -L "$dest" ]] || ! mv "$backup" "$dest"; then
      printf 'Previous app preserved at %s\n' "$backup" >&2
      return
    fi
  fi
  rm -rf "$staging"
}
trap cleanup EXIT

ditto "$app" "$staging/EasyDiff.app"
codesign --force --deep --sign - "$staging/EasyDiff.app"
codesign --verify --deep --strict "$staging/EasyDiff.app"

if pgrep -xq EasyDiff; then
  osascript -e 'tell application "EasyDiff" to quit'
  for ((attempt = 0; attempt < 50; attempt++)); do
    pgrep -xq EasyDiff || break
    sleep 0.2
  done
  if pgrep -xq EasyDiff; then
    printf 'Quit EasyDiff and run this command again.\n' >&2
    exit 1
  fi
fi

if [[ -e "$dest" || -L "$dest" ]]; then
  mv "$dest" "$backup"
fi
mv "$staging/EasyDiff.app" "$dest"
installed=true
printf 'Installed %s\n' "$dest"
