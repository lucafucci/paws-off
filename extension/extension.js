import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';


const EMERGENCY_WINDOW_SECONDS = 3;
const INHIBIT_SUSPEND = 1 << 2;
const INHIBIT_IDLE = 1 << 3;
const KEEP_AWAKE_FLAGS = INHIBIT_SUSPEND | INHIBIT_IDLE;
const DEFAULT_SHORTCUT = '<Control><Alt>k';
const SHORTCUT_MODIFIER_MASK =
    Clutter.ModifierType.SHIFT_MASK |
    Clutter.ModifierType.CONTROL_MASK |
    Clutter.ModifierType.MOD1_MASK |
    Clutter.ModifierType.SUPER_MASK;
const REQUIRED_SHORTCUT_MODIFIER_MASK =
    Clutter.ModifierType.CONTROL_MASK |
    Clutter.ModifierType.MOD1_MASK |
    Clutter.ModifierType.SUPER_MASK;
const MODES = new Set(['all', 'keyboard', 'keyboard-touchpad']);
const MODE_LABELS = {
    all: 'Keyboard + touchpad + mouse',
    keyboard: 'Keyboard only',
    'keyboard-touchpad': 'Keyboard + touchpad',
};

const ShortcutEntry = GObject.registerClass({
    Signals: {
        'shortcut-captured': {
            param_types: [GObject.TYPE_UINT, GObject.TYPE_UINT],
        },
    },
}, class ShortcutEntry extends St.Entry {
    vfunc_captured_event(event) {
        if (event.type() !== Clutter.EventType.KEY_PRESS)
            return Clutter.EVENT_PROPAGATE;

        const symbol = event.get_key_symbol();
        const modifiers = event.get_state() & SHORTCUT_MODIFIER_MASK;
        if (symbol === Clutter.KEY_Escape && modifiers === 0)
            return Clutter.EVENT_PROPAGATE;

        this.emit('shortcut-captured', modifiers, symbol);
        return Clutter.EVENT_STOP;
    }
});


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
        this._dialog = null;
        this._dialogOpenId = 0;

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

        this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._shortcutItem = this._indicator.menu.addAction(
            '',
            () => this._queueDialog(() => this._showShortcutDialog())
        );
        this._helpItem = this._indicator.menu.addAction(
            '?  How Paws Off works',
            () => this._queueDialog(() => this._showHelpDialog())
        );
        Main.panel.addToStatusArea(this.uuid, this._indicator);

        this._shortcutChangedId = this._settings.connect(
            'changed::toggle-lock',
            () => this._updateShortcutItem()
        );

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
        this._dialog?.close();
        this._dialog = null;
        if (this._dialogOpenId) {
            GLib.Source.remove(this._dialogOpenId);
            this._dialogOpenId = 0;
        }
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
        if (this._shortcutChangedId) {
            this._settings.disconnect(this._shortcutChangedId);
            this._shortcutChangedId = 0;
        }
        this._indicator?.destroy();
        this._indicator = null;
        this._icon = null;
        this._statusItem = null;
        this._actionItem = null;
        this._awakeItem = null;
        this._shortcutItem = null;
        this._helpItem = null;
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

    _showShortcutDialog() {
        if (this._dialog)
            return;

        const dialog = new ModalDialog.ModalDialog();
        const content = new Dialog.MessageDialogContent({
            title: 'Keyboard shortcut',
            description: 'Press the new key combination. Use Ctrl, Alt, or Super with another key.',
        });
        const current = new St.Label({
            text: `Current shortcut: ${this._formatShortcut(this._shortcut())}`,
            x_align: Clutter.ActorAlign.CENTER,
        });
        const prompt = new ShortcutEntry({
            style_class: 'modal-dialog-entry',
            hint_text: 'Press a shortcut',
            can_focus: true,
            x_expand: true,
        });
        content.add_child(current);
        content.add_child(prompt);
        dialog.contentLayout.add_child(content);

        dialog.addButton({
            label: 'Cancel',
            action: () => dialog.close(),
            key: Clutter.KEY_Escape,
        });
        dialog.addButton({
            label: 'Reset to Ctrl+Alt+K',
            action: () => {
                this._setShortcut(DEFAULT_SHORTCUT);
                dialog.close();
            },
        });

        prompt.connect('shortcut-captured', (_entry, modifiers, symbol) => {
            if (this._isModifierKey(symbol)) {
                prompt.hint_text = 'Now press another key';
                return;
            }

            if ((modifiers & REQUIRED_SHORTCUT_MODIFIER_MASK) === 0) {
                prompt.hint_text = 'Include Ctrl, Alt, or Super';
                return;
            }

            const accelerator = Meta.accelerator_name(modifiers, symbol);
            if (!accelerator) {
                prompt.hint_text = 'That combination is not supported';
                return;
            }

            this._setShortcut(accelerator);
            dialog.close();
        });

        this._trackDialog(dialog);
        dialog.setInitialKeyFocus(prompt);
        if (!dialog.open()) {
            dialog.destroy();
            this._dialog = null;
        }
    }

    _showHelpDialog() {
        if (this._dialog)
            return;

        const shortcut = this._formatShortcut(this._shortcut());
        const dialog = new ModalDialog.ModalDialog();
        const content = new Dialog.MessageDialogContent({
            title: 'How Paws Off works',
            description:
                'Choose which devices to block, then select “Lock now” or press ' +
                `${shortcut}. Use the same shortcut to unlock.\n\n` +
                'Emergency unlock: press Esc five times within three seconds. ' +
                'When the mouse is blocked, three right-clicks also unlock it. ' +
                'Input is restored automatically after five minutes.\n\n' +
                '“Keep awake” prevents automatic screen lock and suspend. ' +
                'Paws Off is not a security lock: the desktop remains visible.',
        });
        dialog.contentLayout.add_child(content);
        dialog.addButton({
            label: 'Close',
            action: () => dialog.close(),
            key: Clutter.KEY_Escape,
        });

        this._trackDialog(dialog);
        if (!dialog.open()) {
            dialog.destroy();
            this._dialog = null;
        }
    }

    _queueDialog(openDialog) {
        if (this._dialog || this._dialogOpenId)
            return;

        this._indicator.menu.close();
        this._dialogOpenId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._dialogOpenId = 0;
            if (this._enabled)
                openDialog();
            return GLib.SOURCE_REMOVE;
        });
    }

    _trackDialog(dialog) {
        this._dialog = dialog;
        dialog.connect('closed', () => {
            if (this._dialog === dialog)
                this._dialog = null;
        });
    }

    _isModifierKey(symbol) {
        return [
            Clutter.KEY_Shift_L,
            Clutter.KEY_Shift_R,
            Clutter.KEY_Control_L,
            Clutter.KEY_Control_R,
            Clutter.KEY_Alt_L,
            Clutter.KEY_Alt_R,
            Clutter.KEY_Meta_L,
            Clutter.KEY_Meta_R,
            Clutter.KEY_Super_L,
            Clutter.KEY_Super_R,
        ].includes(symbol);
    }

    _shortcut() {
        return this._settings.get_strv('toggle-lock').find(value => value) ??
            DEFAULT_SHORTCUT;
    }

    _setShortcut(accelerator) {
        this._settings.set_strv('toggle-lock', [accelerator]);
        Main.notify(
            'Paws Off',
            `Shortcut changed to ${this._formatShortcut(accelerator)}.`
        );
    }

    _formatShortcut(accelerator) {
        const names = {
            control: 'Ctrl',
            primary: 'Ctrl',
            alt: 'Alt',
            shift: 'Shift',
            super: 'Super',
            meta: 'Super',
        };
        const parts = [];
        const key = accelerator.replace(/<([^>]+)>/g, (_match, modifier) => {
            parts.push(names[modifier.toLowerCase()] ?? modifier);
            return '';
        });
        const keyName = key
            .replaceAll('_', ' ')
            .replace(/^.$/, value => value.toUpperCase());
        if (keyName)
            parts.push(keyName);
        return parts.join('+');
    }

    _matchesShortcut(event) {
        const modifiers = event.get_state() & SHORTCUT_MODIFIER_MASK;
        const accelerator = Meta.accelerator_name(modifiers, event.get_key_symbol());
        return this._settings.get_strv('toggle-lock')
            .some(value => this._normaliseAccelerator(value) ===
                this._normaliseAccelerator(accelerator));
    }

    _normaliseAccelerator(accelerator) {
        const value = accelerator.toLowerCase()
            .replaceAll('<primary>', '<control>')
            .replaceAll('<meta>', '<super>');
        const modifiers = ['shift', 'control', 'alt', 'super']
            .filter(modifier => value.includes(`<${modifier}>`));
        const key = value.replace(/<[^>]+>/g, '');
        return `${modifiers.join('+')}:${key}`;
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
            ? {modifiers: this._shortcutModifierMask(), key: true}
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
            `${description} blocked. Unlock with ` +
            `${this._formatShortcut(this._shortcut())} or Esc ×5.`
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
        if (this._unlockArmed && this._matchesShortcut(event)) {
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
        const modifier = this._modifierForKey(symbol);
        if (modifier)
            this._activationHeld.modifiers &= ~modifier;
        else
            this._activationHeld.key = false;

        if (this._activationHeld.modifiers === 0 &&
            !this._activationHeld.key) {
            this._activationHeld = null;
            this._unlockArmed = true;
        }
        return Clutter.EVENT_STOP;
    }

    _shortcutModifierMask() {
        const accelerator = this._shortcut().toLowerCase();
        let modifiers = 0;
        if (accelerator.includes('<control>') || accelerator.includes('<primary>'))
            modifiers |= Clutter.ModifierType.CONTROL_MASK;
        if (accelerator.includes('<alt>'))
            modifiers |= Clutter.ModifierType.MOD1_MASK;
        if (accelerator.includes('<shift>'))
            modifiers |= Clutter.ModifierType.SHIFT_MASK;
        if (accelerator.includes('<super>') || accelerator.includes('<meta>'))
            modifiers |= Clutter.ModifierType.SUPER_MASK;
        return modifiers;
    }

    _modifierForKey(symbol) {
        if (symbol === Clutter.KEY_Control_L || symbol === Clutter.KEY_Control_R)
            return Clutter.ModifierType.CONTROL_MASK;
        if (symbol === Clutter.KEY_Alt_L || symbol === Clutter.KEY_Alt_R)
            return Clutter.ModifierType.MOD1_MASK;
        if (symbol === Clutter.KEY_Shift_L || symbol === Clutter.KEY_Shift_R)
            return Clutter.ModifierType.SHIFT_MASK;
        if (symbol === Clutter.KEY_Meta_L || symbol === Clutter.KEY_Meta_R ||
            symbol === Clutter.KEY_Super_L || symbol === Clutter.KEY_Super_R)
            return Clutter.ModifierType.SUPER_MASK;
        return 0;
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
        this._shortcutItem.setSensitive(!this._locked);
        this._updateShortcutItem();
    }

    _updateShortcutItem() {
        if (this._shortcutItem)
            this._shortcutItem.label.text =
                `Shortcut: ${this._formatShortcut(this._shortcut())}`;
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
