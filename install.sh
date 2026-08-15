#!/bin/sh
set -eu

uuid='paws-off@lucafucci.github.com'
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
source_dir="$project_dir/extension"
destination="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$uuid"

if ! command -v gnome-extensions >/dev/null 2>&1 || \
   ! command -v glib-compile-schemas >/dev/null 2>&1; then
    echo "Paws Off requires GNOME Shell and glib-compile-schemas." >&2
    exit 1
fi

major=$(gnome-shell --version | awk '{print int($3)}')
if [ "$major" -lt 45 ] || [ "$major" -gt 50 ]; then
    echo "Paws Off supports GNOME Shell 45 through 50; found version $major." >&2
    exit 1
fi

gnome-extensions disable "$uuid" >/dev/null 2>&1 || true
install -d "$destination/schemas"
install -m 644 "$source_dir/metadata.json" "$destination/metadata.json"
install -m 644 "$source_dir/extension.js" "$destination/extension.js"
install -m 644 "$source_dir/schemas/org.gnome.shell.extensions.paws-off.gschema.xml" \
    "$destination/schemas/org.gnome.shell.extensions.paws-off.gschema.xml"
glib-compile-schemas "$destination/schemas"

if gnome-extensions enable "$uuid" >/dev/null 2>&1; then
    echo "Paws Off installed and enabled. Press Ctrl+Alt+K to toggle the lock."
else
    echo "Paws Off installed. Log out and back in, then run:"
    echo "  gnome-extensions enable $uuid"
fi
