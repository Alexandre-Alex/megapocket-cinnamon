const Applet = imports.ui.applet;
const Main = imports.ui.main;
const St = imports.gi.St;
const Clutter = imports.gi.Clutter;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;

const FIREFOX_BIN = "/usr/bin/firefox";
const FALLBACK_SEARCH_URL = "https://duckduckgo.com/?q=";
const TERMINAL_CANDIDATES = [
    "x-terminal-emulator",
    "gnome-terminal",
    "xfce4-terminal",
    "tilix",
    "konsole",
    "xterm"
];

function WebSearchApplet(metadata, orientation, panel_height, instance_id) {
    this._init(metadata, orientation, panel_height, instance_id);
}

WebSearchApplet.prototype = {
    __proto__: Applet.Applet.prototype,

    _init: function(metadata, orientation, panel_height, instance_id) {
        Applet.Applet.prototype._init.call(
            this, orientation, panel_height, instance_id
        );

        this._modalActive = false;
        this._signals = [];
        this._stageCaptureId = null;
        this._savedSize = null;

        this._entry = new St.Entry({
            name: "web-search-entry",
            style_class: "web-search-entry",
            hint_text: "Pesquisar ou executar...",
            can_focus: true,
            track_hover: true
        });

        if (this._entry.hint_actor) {
            this._entry.hint_actor.reactive = false;
        }

        this._icon = new St.Icon({
            icon_name: "system-search",
            style_class: "web-search-icon",
            icon_size: 16
        });

        this._entry.set_secondary_icon(this._icon);

        this._box = new St.BoxLayout({
            vertical: false,
            style_class: "web-search-box",
            track_hover: true
        });

        this._box.add_actor(this._entry);
        this.actor.add_style_class_name("web-search-applet");
        this.actor.add_actor(this._box);

        this._connectSignal(this._entry.clutter_text, "key-press-event", (actor, event) => {
            const key = event.get_key_symbol();

            if (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter) {
                this._search();
                return Clutter.EVENT_STOP;
            }

            if (key === Clutter.KEY_Escape) {
                this._clearAndRelease();
                return Clutter.EVENT_STOP;
            }

            return Clutter.EVENT_PROPAGATE;
        });

        this._connectSignal(this._entry, "button-press-event", (actor, event) => {
            if (event.get_button() === 1) {
                this._activateEntry();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._connectSignal(this._entry.clutter_text, "button-press-event", (actor, event) => {
            if (event.get_button() === 1) {
                this._activateEntry();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._connectSignal(this._entry, "secondary-icon-clicked", () => {
            this._search();
        });

        this._stageCaptureId = global.stage.connect("captured-event", (stage, event) => {
            if (!this._modalActive)
                return Clutter.EVENT_PROPAGATE;

            if (event.type() === Clutter.EventType.BUTTON_PRESS) {
                const source = event.get_source();
                if (!this.actor.contains(source)) {
                    this._releaseModal();
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this.set_applet_tooltip(
            "Pesquisa Web / Launcher\n" +
            "• Texto normal: busca no Firefox\n" +
            "• ? termo: força busca na web\n" +
            "• f: nome: busca arquivos em ~\n" +
            "• URL ou IP: abre direto (ex: github.com)\n" +
            "• Nome de app: abre o programa (ex: firefox)\n" +
            "• > ou ! comando: roda no terminal\n" +
            "  (ex: > sudo apt update)\n" +
            "• Esc: limpa e fecha o foco"
        );
    },

    _connectSignal: function(obj, signal, callback) {
        const id = obj.connect(signal, callback);
        this._signals.push({ obj, id });
    },

    _normalizeUrl: function(input) {
        const value = input.trim();
        if (!value || /\s/.test(value)) {
            return null;
        }

        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
            return value;
        }

        if (/^localhost(:\d+)?(\/.*)?$/i.test(value)) {
            return "http://" + value;
        }

        if (/^(?:\d{1,3}\.){3}\d{1,3}(:\d+)?(\/.*)?$/.test(value)) {
            return "http://" + value;
        }

        if (/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+([/?#].*)?$/.test(value)) {
            return "https://" + value;
        }

        return null;
    },

    _findAppInfo: function(query) {
        const needle = query.trim().toLowerCase();
        if (!needle || /\s/.test(needle)) {
            return null;
        }

        const apps = Gio.AppInfo.get_all();
        for (const app of apps) {
            if (!app.should_show()) {
                continue;
            }

            const name = (app.get_name() || "").toLowerCase();
            const id = (app.get_id() || "").toLowerCase().replace(/\.desktop$/, "");
            const exe = (app.get_executable() || "").toLowerCase();

            if (id === needle || exe === needle || name === needle) {
                return app;
            }
        }

        return null;
    },

    _findTerminal: function() {
        for (const bin of TERMINAL_CANDIDATES) {
            if (GLib.find_program_in_path(bin)) {
                return bin;
            }
        }
        return null;
    },

    _runInTerminal: function(command) {
        const term = this._findTerminal();
        if (!term) {
            Main.notify("Pesquisa Web", "Nenhum emulador de terminal encontrado.");
            return;
        }

        const shellCmd = `${command}; echo ""; echo "Pressione Enter para fechar..."; read -r _`;

        try {
            if (term === "gnome-terminal") {
                Gio.Subprocess.new(
                    [term, "--", "bash", "-lc", shellCmd],
                    Gio.SubprocessFlags.NONE
                );
            } else {
                Gio.Subprocess.new(
                    [term, "-e", "bash", "-lc", shellCmd],
                    Gio.SubprocessFlags.NONE
                );
            }
        } catch (error) {
            global.logError("[Pesquisa Web] Falha ao abrir terminal: " + error);
            Main.notify("Pesquisa Web", "Não foi possível executar o comando no terminal.");
        }
    },

    _findFiles: function(term) {
        const safeTerm = term.replace(/'/g, "'\\''");
        const cmd =
            `echo "Buscando por: ${safeTerm}"; ` +
            `find "$HOME" -maxdepth 4 -iname "*${safeTerm}*" 2>/dev/null | head -n 30`;
        this._runInTerminal(cmd);
    },

    _activateEntry: function() {
        const width = this._entry.get_width();
        const height = this._entry.get_height();

        if (!this._modalActive) {
            try {
                Main.pushModal(this._entry);
                this._modalActive = true;
            } catch (e) {
                global.logError("[Pesquisa Web] Falha ao ativar modal: " + e);
            }
        }

        if (width > 0 && height > 0 && !this._savedSize) {
            this._savedSize = { width, height };
            this._entry.set_size(width, height);
        }

        this._entry.clutter_text.grab_key_focus();
        global.stage.set_key_focus(this._entry.clutter_text);
    },

    _releaseModal: function() {
        if (this._modalActive) {
            try {
                Main.popModal(this._entry);
            } catch (e) {
                global.logError("[Pesquisa Web] Falha ao liberar modal: " + e);
            }
            this._modalActive = false;
        }

        if (this._savedSize) {
            this._entry.set_size(-1, -1);
            this._savedSize = null;
        }
    },

    _clearAndRelease: function() {
        this._entry.set_text("");
        this._releaseModal();
    },

    _search: function() {
        const raw = this._entry.get_text().trim();
        if (!raw) {
            this._releaseModal();
            return;
        }

        this._clearAndRelease();

        // 1. Comando explícito no terminal: "> sudo apt update" ou "! htop"
        if (raw.startsWith(">") || raw.startsWith("!")) {
            const cmd = raw.slice(1).trim();
            if (cmd) {
                this._runInTerminal(cmd);
            }
            return;
        }

        // 2. Busca forçada na web: "? termo"
        if (raw.startsWith("?")) {
            const query = raw.slice(1).trim();
            if (query) {
                this._searchFirefox(query);
            }
            return;
        }

        // 3. Busca de arquivos: "f: termo"
        if (/^f:\s*/i.test(raw)) {
            const term = raw.replace(/^f:\s*/i, "").trim();
            if (term) {
                this._findFiles(term);
            }
            return;
        }

        // 4. URL direta
        const targetUrl = this._normalizeUrl(raw);
        if (targetUrl) {
            this._openUrlFirefox(targetUrl, raw);
            return;
        }

        // 5. App instalado
        const appInfo = this._findAppInfo(raw);
        if (appInfo) {
            try {
                appInfo.launch([], null);
                return;
            } catch (error) {
                global.logError("[Pesquisa Web] Falha ao abrir app: " + error);
            }
        }

        // 6. Fallback: pesquisa no Firefox
        this._searchFirefox(raw);
    },

    _openUrlFirefox: function(targetUrl, rawQuery) {
        try {
            Gio.Subprocess.new(
                [FIREFOX_BIN, targetUrl],
                Gio.SubprocessFlags.NONE
            );
        } catch (error) {
            global.logError("[Pesquisa Web] Falha ao abrir URL no Firefox: " + error);
            try {
                Gio.AppInfo.launch_default_for_uri(targetUrl || (FALLBACK_SEARCH_URL + encodeURIComponent(rawQuery)), null);
            } catch (fallbackError) {
                global.logError("[Pesquisa Web] " + fallbackError);
                Main.notify("Pesquisa Web", "Não foi possível abrir o Firefox.");
            }
        }
    },

    _searchFirefox: function(query) {
        try {
            Gio.Subprocess.new(
                [FIREFOX_BIN, "--search", query],
                Gio.SubprocessFlags.NONE
            );
        } catch (error) {
            global.logError("[Pesquisa Web] Falha no firefox --search, usando fallback: " + error);
            try {
                const url = FALLBACK_SEARCH_URL + encodeURIComponent(query);
                Gio.AppInfo.launch_default_for_uri(url, null);
            } catch (fallbackError) {
                global.logError("[Pesquisa Web] " + fallbackError);
                Main.notify("Pesquisa Web", "Não foi possível abrir o Firefox.");
            }
        }
    },

    on_applet_removed_from_panel: function() {
        this._releaseModal();

        if (this._stageCaptureId) {
            try {
                global.stage.disconnect(this._stageCaptureId);
            } catch (e) {
                // Ignora se já destruído
            }
            this._stageCaptureId = null;
        }

        for (const item of this._signals) {
            try {
                item.obj.disconnect(item.id);
            } catch (e) {
                // Ignora se já destruído
            }
        }
        this._signals = [];
    }
};

function main(metadata, orientation, panel_height, instance_id) {
    return new WebSearchApplet(metadata, orientation, panel_height, instance_id);
}

