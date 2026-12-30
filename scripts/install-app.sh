#!/usr/bin/env bash
# Build and verify the release before replacing the installed app.
set -euo pipefail
cd "$(dirname "$0")/.."

target_dir="${CARGO_TARGET_DIR:-$PWD/src-tauri/target}"
if [[ "$target_dir" != /* ]]; then
  target_dir="$PWD/src-tauri/$target_dir"
fi

# Linux: install for the current user, so no root and no package format needed.
if [[ "$(uname -s)" == Linux ]]; then
  bun run tauri build --no-bundle -- --locked

  data="${XDG_DATA_HOME:-$HOME/.local/share}"
  bin="$HOME/.local/bin/easydiff"
  icon="$data/icons/hicolor/128x128/apps/easydiff.png"
  # Named after the binary, so Wayland and X11 both match the window to its icon.
  entry="$data/applications/easydiff.desktop"
  install -Dm644 src-tauri/icons/128x128.png "$icon"
  # Rename into place: a running copy keeps its old file until it quits.
  install -Dm755 "$target_dir/release/EasyDiff" "$bin.new"
  mv -f "$bin.new" "$bin"
  mkdir -p "$(dirname "$entry")"
  cat > "$entry" <<EOF
[Desktop Entry]
Type=Application
Name=EasyDiff
Comment=Review code changes made by AI coding agents
Exec="$bin"
Icon=$icon
Terminal=false
Categories=Development;
StartupWMClass=Easydiff
EOF
  printf 'Installed %s\n' "$bin"
  if pgrep -u "$(id -u)" -x easydiff >/dev/null; then
    printf 'Restart EasyDiff to use the new version.\n'
  fi
  exit
fi

bun run tauri build --bundles app -- --locked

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
