# Paws Off

Keep curious paws away from your GNOME desktop without hiding what is on screen.

Paws Off is a native GNOME Shell extension that temporarily blocks selected input devices. Choose a mode from the top-bar indicator, then use the menu or `Ctrl+Alt+K` to lock and unlock.

## Features

- Works on both Wayland and X11
- Native GNOME top-bar indicator
- Optional **Keep awake** switch to prevent automatic screen lock and suspend
- Three persistent modes: keyboard + touchpad + mouse, keyboard only, or keyboard + touchpad
- Configurable shortcut in the indicator menu (`Ctrl+Alt+K` by default)
- Built-in `?` help explaining lock modes, recovery options, and Keep awake
- Consistent locking from the shortcut or indicator menu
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

- Choose the lock mode from the top-bar indicator. The choice is saved across logins.
- Press the configured shortcut (`Ctrl+Alt+K` by default) while unlocked to apply the selected mode.
- Press the same shortcut again to restore input.
- Choose **Lock now** from the top-bar menu for the same behaviour as the shortcut.
- Choose **Shortcut** in the indicator and press a new key combination to change it.
- Choose **? How Paws Off works** for an in-app guide and emergency-unlock reminder.

Use your configured shortcut or press `Esc` five times to unlock. When the mouse is blocked, right-click three times is an additional emergency unlock. The safety timeout restores input automatically after five minutes.

Enable **Keep awake (no lock/suspend)** while a long-running job is active. It affects only automatic idle behaviour and resets to off at the next login or when the extension is disabled.

## Uninstall

```bash
./uninstall.sh
```

## How it works

The extension filters input inside GNOME Shell before events reach applications. This lets it distinguish the keyboard, touchpad, and external mouse under Mutter on both Wayland and X11, without root access or direct access to input devices.
