#!/bin/sh
set -eu

uuid='paws-off@lucafucci.github.com'
destination="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$uuid"

gnome-extensions disable "$uuid" >/dev/null 2>&1 || true
rm -rf "$destination"
echo "Paws Off uninstalled. Log out and back in if the indicator is still visible."
