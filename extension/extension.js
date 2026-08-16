import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';


const EMERGENCY_WINDOW_SECONDS = 3;
const INHIBIT_SUSPEND = 1 << 2;
const INHIBIT_IDLE = 1 << 3;
const KEEP_AWAKE_FLAGS = INHIBIT_SUSPEND | INHIBIT_IDLE;
const MODES = new Set(['all', 'keyboard', 'keyboard-touchpad']);
const MODE_LABELS = {
    all: 'Keyboard + touchpad + mouse',
    keyboard: 'Keyboard only',
    'keyboard-touchpad': 'Keyboard + touchpad',
};


export default class PawsOffExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._locked = false;
        this._activeMode = null;
        this._selectedMode = this._normaliseMode(this._settings.get_string('lock-mode'));
        this._timeoutId = 0;
        this._pendingLockId = 0;
        this._selfTestId = 0;
        this._escapePresses = [];
        this._rightClicks = [];
        this._unlockArmed = false;
        this._activationHeld = null;
        this._enabled = true;
        this._awakeRequested = false;
        this._inhibitPending = false;
        this._inhibitCookie = null;

        this._indicator = new PanelMenu.Button(0.0, this.metadata.name, false);
        this._icon = new St.Icon({
            icon_name: 'input-keyboard-symbolic',
            style_class: 'system-status-icon',
        });
        this._indicator.add_child(this._icon);

        this._statusItem = new PopupMenu.PopupMenuItem('Input is free', {
            reactive: false,
        });
        this._indicator.menu.addMenuItem(this._statusItem);
        this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._modeItems = new Map();
        for (const mode of ['all', 'keyboard', 'keyboard-touchpad']) {
            const item = new PopupMenu.PopupMenuItem(MODE_LABELS[mode]);
            item.connect('activate', () => this._selectMode(mode));
            this._indicator.menu.addMenuItem(item);
            this._modeItems.set(mode, item);
        }

        this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._actionItem = this._indicator.menu.addAction(
            'Lock now',
            () => this._toggleFromMenu()
        );
        this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._awakeItem = new PopupMenu.PopupSwitchMenuItem(
            'Keep awake (no lock/suspend)',
            false
        );
        this._awakeItem.connect('toggled', (_item, state) =>
            this._toggleKeepAwake(state));
        this._indicator.menu.addMenuItem(this._awakeItem);
        Main.panel.addToStatusArea(this.uuid, this._indicator);

        this._capturedEventId = global.stage.connect(
            'captured-event',
            (_stage, event) => this._onCapturedEvent(event)
        );

        Main.wm.addKeybinding(
            'toggle-lock',
            this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._toggleFromShortcut()
        );

        this._updateIndicator();

        if (GLib.getenv('PAWS_OFF_SELF_TEST') === '1') {
            this._selfTestId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                this._selfTestId = 0;
                this._runSelfTest();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    disable() {
        this._enabled = false;
        this._awakeRequested = false;
        this._releaseAutomaticIdle(false);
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
        if (this._capturedEventId) {
            global.stage.disconnect(this._capturedEventId);
            this._capturedEventId = 0;
        }
        this._indicator?.destroy();
        this._indicator = null;
        this._icon = null;
        this._statusItem = null;
        this._actionItem = null;
        this._awakeItem = null;
        this._modeItems = null;
        this._settings = null;
    }

    _normaliseMode(mode) {
        return MODES.has(mode) ? mode : 'all';
    }

    _selectMode(mode) {
        if (this._locked)
            return;

        this._selectedMode = this._normaliseMode(mode);
        this._settings.set_string('lock-mode', this._selectedMode);
        this._updateIndicator();
    }

    _toggleFromMenu() {
        if (this._locked) {
            this._unlock();
            return;
        }

        if (this._pendingLockId)
            return;

        // Give the panel menu time to close before filtering input.
        this._pendingLockId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            this._pendingLockId = 0;
            this._lock(this._selectedMode, false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _toggleFromShortcut() {
        if (this._locked)
            this._unlock();
        else
            this._lock(this._selectedMode, true);
    }

    _toggleKeepAwake(state) {
        this._awakeRequested = state;
        if (state)
            this._inhibitAutomaticIdle();
        else
            this._releaseAutomaticIdle();
    }

    _inhibitAutomaticIdle() {
        if (this._inhibitCookie !== null || this._inhibitPending)
            return;

        this._inhibitPending = true;
        Gio.DBus.session.call(
            'org.gnome.SessionManager',
            '/org/gnome/SessionManager',
            'org.gnome.SessionManager',
            'Inhibit',
            new GLib.Variant('(susu)', [
                'Paws Off',
                0,
                'Keep awake was enabled by the user',
                KEEP_AWAKE_FLAGS,
            ]),
            new GLib.VariantType('(u)'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (connection, result) => {
                this._inhibitPending = false;
                let cookie;
                try {
                    [cookie] = connection.call_finish(result).deepUnpack();
                } catch (error) {
                    if (this._enabled && this._awakeRequested) {
                        this._awakeRequested = false;
                        this._awakeItem?.setToggleState(false);
                        Main.notify('Paws Off', `Could not enable Keep awake: ${error.message}`);
                    }
                    return;
                }

                if (!this._enabled || !this._awakeRequested) {
                    this._uninhibit(cookie);
                    return;
                }

                this._inhibitCookie = cookie;
                Main.notify('Paws Off', 'Automatic screen lock and suspend are disabled.');
            }
        );
    }

    _releaseAutomaticIdle(notify = true) {
        if (this._inhibitCookie === null)
            return;

        const cookie = this._inhibitCookie;
        this._inhibitCookie = null;
        this._uninhibit(cookie);
        if (notify)
            Main.notify('Paws Off', 'Automatic screen lock and suspend are restored.');
    }

    _uninhibit(cookie) {
        Gio.DBus.session.call(
            'org.gnome.SessionManager',
            '/org/gnome/SessionManager',
            'org.gnome.SessionManager',
            'Uninhibit',
            new GLib.Variant('(u)', [cookie]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            null
        );
    }

    _lock(mode, fromShortcut = false) {
        if (this._locked)
            return;

        this._activeMode = this._normaliseMode(mode);
        this._escapePresses = [];
        this._rightClicks = [];
        this._unlockArmed = !fromShortcut;
        this._activationHeld = fromShortcut
            ? {ctrl: true, alt: true, key: true}
            : null;
        this._locked = true;
        this._updateIndicator();

        const timeout = this._settings.get_uint('safety-timeout');
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeout, () => {
            this._timeoutId = 0;
            this._unlock(false);
            Main.notify('Paws Off', 'Input restored by the safety timeout.');
            return GLib.SOURCE_REMOVE;
        });

        const description = MODE_LABELS[this._activeMode].toLowerCase();
        Main.notify(
            'Paws Off',
            `${description} blocked. Unlock with Ctrl+Alt+K or Esc ×5.`
        );
    }

    _onCapturedEvent(event) {
        if (!this._locked)
            return Clutter.EVENT_PROPAGATE;

        const type = event.type();
        if (type === Clutter.EventType.KEY_PRESS)
            return this._onKeyPress(event);
        if (type === Clutter.EventType.KEY_RELEASE)
            return this._onKeyRelease(event);

        if (this._activeMode === 'all' && type === Clutter.EventType.BUTTON_PRESS)
            this._onButtonPress(event);

        return this._shouldBlockEvent(event)
            ? Clutter.EVENT_STOP
            : Clutter.EVENT_PROPAGATE;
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
        if (event.get_button() !== 3)
            return;

        const now = GLib.get_monotonic_time() / 1_000_000;
        this._rightClicks = this._recent(this._rightClicks, now);
        this._rightClicks.push(now);
        if (this._rightClicks.length >= 3)
            this._unlock();
    }

    _shouldBlockEvent(event) {
        const type = event.type();
        if (type === Clutter.EventType.KEY_PRESS || type === Clutter.EventType.KEY_RELEASE)
            return true;

        if (this._activeMode === 'keyboard')
            return false;

        const device = event.get_source_device?.();
        const deviceType = device?.get_device_type?.() ?? device?.device_type;
        if (deviceType === Clutter.InputDeviceType.TOUCHPAD_DEVICE)
            return this._activeMode === 'all' || this._activeMode === 'keyboard-touchpad';

        if (deviceType === Clutter.InputDeviceType.POINTER_DEVICE)
            return this._activeMode === 'all';

        return false;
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
        this._activeMode = null;
        this._unlockArmed = false;
        this._activationHeld = null;
        this._updateIndicator();
        if (notify)
            Main.notify('Paws Off', 'Keyboard, touchpad, and mouse restored.');
    }

    _updateIndicator() {
        const ornament = PopupMenu.Ornament;
        for (const [mode, item] of this._modeItems) {
            item.setOrnament(mode === this._selectedMode ? ornament.DOT : ornament.NONE);
            item.setSensitive(!this._locked);
        }

        if (this._locked) {
            this._icon.icon_name = 'system-lock-screen-symbolic';
            this._statusItem.label.text = `${MODE_LABELS[this._activeMode]} blocked`;
            this._actionItem.label.text = 'Unlock';
        } else {
            this._icon.icon_name = 'input-keyboard-symbolic';
            this._statusItem.label.text = `Ready: ${MODE_LABELS[this._selectedMode]}`;
            this._actionItem.label.text = 'Lock now';
        }
    }

    _runSelfTest() {
        const keyboardEvent = {
            type: () => Clutter.EventType.KEY_PRESS,
            get_source_device: () => null,
        };
        const pointerEvent = deviceType => ({
            type: () => Clutter.EventType.MOTION,
            get_source_device: () => ({get_device_type: () => deviceType}),
        });
        const touchpadEvent = pointerEvent(Clutter.InputDeviceType.TOUCHPAD_DEVICE);
        const mouseEvent = pointerEvent(Clutter.InputDeviceType.POINTER_DEVICE);

        const expected = {
            all: [true, true, true],
            keyboard: [true, false, false],
            'keyboard-touchpad': [true, true, false],
        };
        let passed = true;
        for (const [mode, result] of Object.entries(expected)) {
            this._activeMode = mode;
            const actual = [keyboardEvent, touchpadEvent, mouseEvent]
                .map(event => this._shouldBlockEvent(event));
            passed &&= actual.every((value, index) => value === result[index]);
        }
        this._activeMode = null;
        console.log(`[Paws Off self-test] selective input filters: ${passed}`);
    }
}
