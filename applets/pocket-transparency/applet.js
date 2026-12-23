const Applet = imports.ui.applet;
const PopupMenu = imports.ui.popupMenu;
const Settings = imports.ui.settings;
const Main = imports.ui.main;
const Meta = imports.gi.Meta;
const Clutter = imports.gi.Clutter;

class PocketTransparency extends Applet.IconApplet {
    constructor(metadata, orientation, panelHeight, instanceId) {
        super(orientation, panelHeight, instanceId);

        this.uuid = metadata.uuid;
        this.instanceId = instanceId;

        this.transparency = 25;
        this.hideIcon = false;
        this.hovered = false;
        this.maximized = false;
        this.panels = [];
        this.panelSignals = [];
        this.windowSignals = [];

        this.set_applet_icon_symbolic_name("view-fullscreen-symbolic");
        this.set_applet_tooltip("Transparência do painel");

        this.settings = new Settings.AppletSettings(
            this, this.uuid, this.instanceId
        );

        this.settings.bindProperty(
            Settings.BindingDirection.BIDIRECTIONAL,
            "transparency",
            "transparency",
            this._onSettingsChanged.bind(this),
            null
        );
        this.settings.bindProperty(
            Settings.BindingDirection.BIDIRECTIONAL,
            "hide-icon",
            "hideIcon",
            this._onHideIconChanged.bind(this),
            null
        );

        this._onHideIconChanged();
        this._buildMenu();
        this._connectSignals();
        this._refresh();
    }

    _buildMenu() {
        this.menuManager = new PopupMenu.PopupMenuManager(this);
        this.menu = new Applet.AppletPopupMenu(
            this, this.orientation, false
        );
        this.menuManager.addMenu(this.menu);

        this.menu.addMenuItem(
            new PopupMenu.PopupMenuItem(
                "Transparência do painel",
                { reactive: false }
            )
        );

        this.slider = new PopupMenu.PopupSliderMenuItem(
            this.transparency / 100
        );

        this.slider.connect("value-changed", (item, value) => {
            this.transparency = Math.round(value * 100);
            this.settings.setValue("transparency", this.transparency);
            this._updateLabel();
            this._apply();
        });

        this.menu.addMenuItem(this.slider);

        this.label = new PopupMenu.PopupMenuItem(
            "25% de transparência",
            { reactive: false }
        );
        this.menu.addMenuItem(this.label);

        this._updateLabel();
    }

    _updateLabel() {
        if (this.label)
            this.label.label.text =
                `${this.transparency}% de transparência`;
    }

    _onSettingsChanged() {
        this.transparency = Math.max(
            0, Math.min(100, Number(this.transparency) || 0)
        );

        if (this.slider)
            this.slider.setValue(this.transparency / 100);

        this._updateLabel();
        this._apply();
    }

    _onHideIconChanged() {
        if (this._applet_icon) {
            this._applet_icon.visible = !this.hideIcon;
        }
    }

    _connectSignals() {
        this._displaySignal = global.display.connect(
            "window-created",
            () => this._refresh()
        );

        this._workspaceSignal = global.workspace_manager.connect(
            "workspace-switched",
            () => this._refresh()
        );

        this._attachPanels();
    }

    _attachPanels() {
        this.panels = Main.panelManager.getPanels()
            .filter(panel => panel && panel.actor);

        for (let panel of this.panels) {
            let actor = panel.actor;

            let enterId = actor.connect("enter-event", () => {
                this.hovered = true;
                this._apply();
                return Clutter.EVENT_PROPAGATE;
            });

            let leaveId = actor.connect("leave-event", () => {
                this.hovered = false;
                this._apply();
                return Clutter.EVENT_PROPAGATE;
            });

            this.panelSignals.push({
                actor: actor,
                enterId: enterId,
                leaveId: leaveId
            });
        }
    }
    _watchWindows() {
        for (let item of this.windowSignals) {
            try {
                item.window.disconnect(item.id);
            } catch (e) {}
        }

        this.windowSignals = [];

        let workspace = global.workspace_manager.get_active_workspace();
        let windows = global.display.get_tab_list(
            Meta.TabList.NORMAL, workspace
        );

        for (let win of windows) {
            for (let signal of [
                "notify::maximized-horizontally",
                "notify::maximized-vertically",
                "notify::minimized",
                "unmanaged",
                "workspace-changed"
            ]) {
                try {
                    let id = win.connect(signal, () => this._refresh());
                    this.windowSignals.push({ window: win, id: id });
                } catch (e) {}
            }
        }

        return windows;
    }

    _refresh() {
        let windows = this._watchWindows();

        this.maximized = windows.some(win => {
            if (win.minimized)
                return false;

            let flags = win.get_maximized();

            return (flags & Meta.MaximizeFlags.BOTH) ===
                Meta.MaximizeFlags.BOTH;
        });

        this._apply();
    }

    _apply() {
        let opaque = this.maximized || this.hovered;

        let alpha = opaque
            ? 1
            : 1 - (this.transparency / 100);

        let style = `
            background-color: rgba(29, 29, 33, ${alpha});
            transition-duration: 500;
        `;

        for (let panel of this.panels) {
            if (!panel || !panel.actor)
                continue;

            panel.actor.set_style(style);
        }
    }
    on_applet_removed_from_panel() {
        if (this._displaySignal)
            global.display.disconnect(this._displaySignal);

        if (this._workspaceSignal)
            global.workspace_manager.disconnect(this._workspaceSignal);

        for (let item of this.windowSignals) {
            try {
                item.window.disconnect(item.id);
            } catch (e) {}
        }

        for (let item of this.panelSignals) {
            try {
                item.actor.disconnect(item.enterId);
                item.actor.disconnect(item.leaveId);
                item.actor.set_style(null);
            } catch (e) {}
        }

        this.settings.finalize();
    }
}

function main(metadata, orientation, panelHeight, instanceId) {
    return new PocketTransparency(
        metadata, orientation, panelHeight, instanceId
    );
}
