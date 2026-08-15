import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';


const REQUIRED_GRAB = Clutter.GrabState.KEYBOARD | Clutter.GrabState.POINTER;
const EMERGENCY_WINDOW_SECONDS = 3;


export default class PawsOffExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._locked = false;
        this._blocker = null;
        this._grab = null;
        this._timeoutId = 0;
        this._pendingLockId = 0;
        this._selfTestId = 0;
        this._escapePresses = [];
        this._rightClicks = [];
        this._unlockArmed = false;
        this._activationHeld = null;

        this._indicator = new PanelMenu.Button(0.0, this.metadata.name, false);
        this._icon = new St.Icon({
            icon_name: 'input-keyboard-symbolic',
            style_class: 'system-status-icon',
        });
        this._indicator.add_child(this._icon);

        this._statusItem = new PopupMenu.PopupMenuItem('Keyboard and mouse are free', {
            reactive: false,
        });
        this._indicator.menu.addMenuItem(this._statusItem);
        this._actionItem = this._indicator.menu.addAction(
            'Block keyboard and mouse',
            () => this._scheduleLock()
        );
        Main.panel.addToStatusArea(this.uuid, this._indicator);

        Main.wm.addKeybinding(
            'toggle-lock',
            this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._toggleFromShortcut()
        );

        if (GLib.getenv('PAWS_OFF_SELF_TEST') === '1') {
            this._selfTestId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                this._selfTestId = 0;
                this._lock(false);
                console.log(`[Paws Off self-test] modal grab acquired: ${this._locked}`);
                this._unlock(false);
                console.log(`[Paws Off self-test] modal grab released: ${!this._locked}`);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    disable() {
        if (this._selfTestId) {
            GLib.Source.remove(this._selfTestId);
            this._selfTestId = 0;
        }
        if (this._pendingLockId) {
            GLib.Source.remove(this._pendingLockId);
            this._pendingLockId = 0;
        }
        this._unlock(false);
        Main.wm.removeKeybinding('toggle-lock');
        this._indicator?.destroy();
        this._indicator = null;
        this._icon = null;
        this._statusItem = null;
        this._actionItem = null;
        this._settings = null;
    }

    _scheduleLock() {
        if (this._locked || this._pendingLockId)
            return;

        // The panel menu briefly owns a grab while closing. Wait for it.
        this._pendingLockId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            this._pendingLockId = 0;
            this._lock();
            return GLib.SOURCE_REMOVE;
        });
    }

    _toggle() {
        if (this._locked)
            this._unlock();
        else
            this._lock(false);
    }

    _toggleFromShortcut() {
        if (this._locked)
            this._unlock();
        else
            this._lock(true);
    }

    _lock(fromShortcut = false) {
        if (this._locked)
            return;

        this._escapePresses = [];
        this._rightClicks = [];
        this._unlockArmed = !fromShortcut;
        this._activationHeld = fromShortcut
            ? {ctrl: true, alt: true, key: true}
            : null;
        this._blocker = new St.Widget({
            reactive: true,
            can_focus: true,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
        });
        Main.uiGroup.add_child(this._blocker);
        this._blocker.connect('key-press-event', (_actor, event) =>
            this._onKeyPress(event));
        this._blocker.connect('key-release-event', (_actor, event) =>
            this._onKeyRelease(event));
        this._blocker.connect('button-press-event', (_actor, event) =>
            this._onButtonPress(event));

        this._grab = Main.pushModal(this._blocker);
        const seatState = this._grab.get_seat_state();
        if ((seatState & REQUIRED_GRAB) !== REQUIRED_GRAB) {
            Main.popModal(this._grab);
            this._grab = null;
            this._blocker.destroy();
            this._blocker = null;
            Main.notify('Paws Off', 'Could not block both keyboard and pointer input.');
            return;
        }

        this._blocker.grab_key_focus();
        this._locked = true;
        this._updateIndicator();

        const timeout = this._settings.get_uint('safety-timeout');
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeout, () => {
            this._timeoutId = 0;
            this._unlock(false);
            Main.notify('Paws Off', 'Input restored by the safety timeout.');
            return GLib.SOURCE_REMOVE;
        });
        Main.notify(
            'Paws Off',
            'Input blocked. Unlock with Ctrl+Alt+K, Esc ×5, or right-click ×3.'
        );
    }

    _onKeyPress(event) {
        const symbol = event.get_key_symbol();
        const modifiers = event.get_state();
        const isUnlockKey = symbol === Clutter.KEY_k || symbol === Clutter.KEY_K;
        const hasCtrl = (modifiers & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const hasAlt = (modifiers & Clutter.ModifierType.MOD1_MASK) !== 0;

        if (this._unlockArmed && isUnlockKey && hasCtrl && hasAlt) {
            this._unlock();
            return Clutter.EVENT_STOP;
        }

        if (symbol === Clutter.KEY_Escape) {
            const now = GLib.get_monotonic_time() / 1_000_000;
            this._escapePresses = this._recent(this._escapePresses, now);
            this._escapePresses.push(now);
            if (this._escapePresses.length >= 5)
                this._unlock();
        }
        return Clutter.EVENT_STOP;
    }

    _onKeyRelease(event) {
        if (!this._activationHeld)
            return Clutter.EVENT_STOP;

        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Control_L || symbol === Clutter.KEY_Control_R)
            this._activationHeld.ctrl = false;
        else if (symbol === Clutter.KEY_Alt_L || symbol === Clutter.KEY_Alt_R)
            this._activationHeld.alt = false;
        else if (symbol === Clutter.KEY_k || symbol === Clutter.KEY_K)
            this._activationHeld.key = false;

        if (!this._activationHeld.ctrl &&
            !this._activationHeld.alt &&
            !this._activationHeld.key) {
            this._activationHeld = null;
            this._unlockArmed = true;
        }
        return Clutter.EVENT_STOP;
    }

    _onButtonPress(event) {
        if (event.get_button() === 3) {
            const now = GLib.get_monotonic_time() / 1_000_000;
            this._rightClicks = this._recent(this._rightClicks, now);
            this._rightClicks.push(now);
            if (this._rightClicks.length >= 3)
                this._unlock();
        }
        return Clutter.EVENT_STOP;
    }

    _recent(timestamps, now) {
        return timestamps.filter(stamp => now - stamp <= EMERGENCY_WINDOW_SECONDS);
    }

    _unlock(notify = true) {
        if (this._timeoutId) {
            GLib.Source.remove(this._timeoutId);
            this._timeoutId = 0;
        }
        if (!this._locked)
            return;

        this._locked = false;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this._blocker?.destroy();
        this._blocker = null;
        this._unlockArmed = false;
        this._activationHeld = null;
        this._updateIndicator();
        if (notify)
            Main.notify('Paws Off', 'Keyboard, touchpad, and mouse restored.');
    }

    _updateIndicator() {
        if (this._locked) {
            this._icon.icon_name = 'system-lock-screen-symbolic';
            this._statusItem.label.text = 'Keyboard and mouse are blocked';
            this._actionItem.label.text = 'Unlock with Ctrl+Alt+K';
            this._actionItem.setSensitive(false);
        } else {
            this._icon.icon_name = 'input-keyboard-symbolic';
            this._statusItem.label.text = 'Keyboard and mouse are free';
            this._actionItem.label.text = 'Block keyboard and mouse';
            this._actionItem.setSensitive(true);
        }
    }
}
