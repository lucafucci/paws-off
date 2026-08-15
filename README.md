# Paws Off

Keep curious paws away from your GNOME desktop without hiding what is on screen.

Paws Off is a native GNOME Shell extension that temporarily blocks keyboard, touchpad, USB mouse, and Bluetooth mouse input. Press `Ctrl+Alt+K` to restore control.

## Features

- Works on both Wayland and X11
- Native GNOME top-bar indicator
- One shortcut: `Ctrl+Alt+K` to lock or unlock
- Consistent locking from the shortcut or indicator menu
- Blocks the keyboard and all pointer devices together
- Emergency unlock with `Esc` five times or right-click three times
- Automatic five-minute safety timeout
- Shortcut autorepeat protection
- No root service and no access to `/dev/input`

## Compatibility

Paws Off supports GNOME Shell 45 through 50.

It is not a security screen lock: your desktop stays visible. Its purpose is to prevent accidental input from pets, children, or keyboard cleaning.

## Install

```bash
git clone https://github.com/lucafucci/paws-off.git
cd paws-off
./install.sh
```

If GNOME Shell has not discovered the newly installed extension yet, log out and back in once, then run:

```bash
gnome-extensions enable paws-off@lucafucci.github.com
```

## Usage

- Press `Ctrl+Alt+K` while unlocked to block all input.
- Press `Ctrl+Alt+K` again to restore input.
- Choose **Block keyboard and mouse** from the top-bar menu to lock with the pointer.

Once pointer input is locked, use `Ctrl+Alt+K`, press `Esc` five times, or right-click three times to unlock. The safety timeout restores input automatically after five minutes.

## Uninstall

```bash
./uninstall.sh
```

## How it works

The extension uses GNOME Shell's modal input grab. Because it runs inside the compositor, the same implementation works under Mutter on Wayland and X11. Input is routed to a transparent Shell actor until an unlock gesture is recognized or the timeout expires.
