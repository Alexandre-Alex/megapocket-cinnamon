const Desklet = imports.ui.desklet;
const Settings = imports.ui.settings;
const Main = imports.ui.main;
const St = imports.gi.St;
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const ByteArray = imports.byteArray;

function readFile(path) {
    try {
        let result = Gio.File.new_for_path(path).load_contents(null);
        if (result[0])
            return ByteArray.toString(result[1]);
    } catch (e) {
    }
    return null;
}

function readMemory() {
    let data = readFile("/proc/meminfo");
    if (!data)
        return null;

    let total = 0;
    let available = 0;

    data.split("\n").forEach(line => {
        let parts = line.split(/\s+/);

        if (parts[0] === "MemTotal:")
            total = Number(parts[1]);

        if (parts[0] === "MemAvailable:")
            available = Number(parts[1]);
    });

    if (!total || !available)
        return null;

    let used = Math.max(0, total - available);

    return {
        total: total,
        available: available,
        used: used,
        percent: (used / total) * 100
    };
}

function readSystemCPU() {
    let data = readFile("/proc/stat");
    if (!data)
        return null;

    let line = data.split("\n")[0];
    let values = line.trim().split(/\s+/).slice(1).map(Number);

    if (values.length < 4)
        return null;

    let total = values.reduce((a, b) => a + b, 0);
    let idle = values[3] + (values[4] || 0);

    return { total: total, idle: idle };
}

function readProcesses() {
    let processes = {};
    let proc = Gio.File.new_for_path("/proc");
    let enumerator;

    try {
        enumerator = proc.enumerate_children(
            "standard::name",
            Gio.FileQueryInfoFlags.NONE,
            null
        );
    } catch (e) {
        return processes;
    }

    let info;

    while ((info = enumerator.next_file(null)) !== null) {
        let pid = info.get_name();

        if (!/^\d+$/.test(pid))
            continue;

        let stat = readFile("/proc/" + pid + "/stat");
        let status = readFile("/proc/" + pid + "/status");

        if (!stat || !status)
            continue;

        let end = stat.lastIndexOf(")");
        if (end < 0)
            continue;

        let name = stat.substring(stat.indexOf("(") + 1, end);
        let fields = stat.substring(end + 2).trim().split(/\s+/);

        if (fields.length < 20)
            continue;

        let utime = Number(fields[11]);
        let stime = Number(fields[12]);
        let starttime = fields[19];

        let rssMatch = status.match(/^VmRSS:\s+(\d+)/m);
        if (!rssMatch)
            continue;

        processes[pid] = {
            pid: pid,
            name: name,
            starttime: starttime,
            cpuTicks: utime + stime,
            rss: Number(rssMatch[1])
        };
    }

    try {
        enumerator.close(null);
    } catch (e) {
    }

    return processes;
}

function ProcessWatcher(metadata, instance_id) {
    this._init(metadata, instance_id);
}

ProcessWatcher.prototype = {
    __proto__: Desklet.Desklet.prototype,

    _init: function(metadata, instance_id) {
        Desklet.Desklet.prototype._init.call(this, metadata, instance_id);

        this._previousCPU = null;
        this._previousProcesses = {};
        this._confirmations = {};
        this._notified = {};
        this._pendingNotifications = {};
        this._ignoredUntil = {};

        this._pollInterval = 3;
        this._ramGlobalThreshold = 50;
        this._ramProcessThreshold = 30;
        this._cpuGlobalThreshold = 70;
        this._cpuProcessThreshold = 50;
        this._notificationsEnabled = true;
        this._ignoreCooldownMinutes = 5;

        this._timer = null;

        this.settings = new Settings.DeskletSettings(
            this,
            metadata.uuid,
            instance_id
        );

        this.settings.bindProperty(
            Settings.BindingDirection.IN,
            "poll_interval",
            "_pollInterval",
            this._onSettingsChanged,
            null
        );

        this.settings.bindProperty(
            Settings.BindingDirection.IN,
            "ram_global_threshold",
            "_ramGlobalThreshold",
            null,
            null
        );

        this.settings.bindProperty(
            Settings.BindingDirection.IN,
            "ram_process_threshold",
            "_ramProcessThreshold",
            null,
            null
        );

        this.settings.bindProperty(
            Settings.BindingDirection.IN,
            "cpu_global_threshold",
            "_cpuGlobalThreshold",
            null,
            null
        );

        this.settings.bindProperty(
            Settings.BindingDirection.IN,
            "cpu_process_threshold",
            "_cpuProcessThreshold",
            null,
            null
        );

        this.settings.bindProperty(
            Settings.BindingDirection.IN,
            "notifications_enabled",
            "_notificationsEnabled",
            null,
            null
        );

        this.settings.bindProperty(
            Settings.BindingDirection.IN,
            "ignore_cooldown_minutes",
            "_ignoreCooldownMinutes",
            null,
            null
        );

        // Conteúdo praticamente invisível: o desklet não exibe um painel.
        this.setContent(new St.Bin({
            width: 1,
            height: 1,
            style: "opacity: 0;"
        }));

        this._startTimer();
        this._sample();
    },

    _onSettingsChanged: function() {
        this._startTimer();
    },

    _startTimer: function() {
        if (this._timer !== null) {
            GLib.source_remove(this._timer);
            this._timer = null;
        }

        let interval = Math.max(2, Number(this._pollInterval) || 3);

        this._timer = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            interval,
            () => {
                this._sample();
                return GLib.SOURCE_CONTINUE;
            }
        );
    },

    _notify: function(key, process, title, message) {
        if (!this._notificationsEnabled)
            return;

        let now = GLib.get_monotonic_time() / 1000000;
        if (this._ignoredUntil[key] && now < this._ignoredUntil[key])
            return;

        if (this._notified[key] || this._pendingNotifications[key])
            return;

        this._notified[key] = true;

        let notification;

        try {
            notification = Main.createSystemNotification(
                title, message, null, 0
            );

            notification.setResident(true);
            notification.addButton("terminate", "Encerrar");
            notification.addButton("ignore", "Ignorar");

            this._pendingNotifications[key] = notification;

            notification.connect("action-invoked", (n, action) => {
                if (action === "terminate") {
                    this._terminateProcess(process.pid, process.starttime);
                } else if (action === "ignore") {
                    let cooldownMinutes = Math.max(1, Number(this._ignoreCooldownMinutes) || 5);
                    this._ignoredUntil[key] = (GLib.get_monotonic_time() / 1000000) + (cooldownMinutes * 60);
                    this._confirmations[key] = 0;
                }

                delete this._pendingNotifications[key];
                n.destroy();
            });

            notification.connect("destroy", () => {
                delete this._pendingNotifications[key];
            });

            notification.source.notify(notification);
        } catch (e) {
            global.logError("Process Watcher: erro na notificação: " + e);
            delete this._pendingNotifications[key];
            delete this._notified[key];
        }
    },

    _terminateProcess: function(pid, expectedStarttime) {
        if (!/^\d+$/.test(pid))
            return;

        let stat = readFile("/proc/" + pid + "/stat");
        if (!stat)
            return;

        let end = stat.lastIndexOf(")");
        if (end < 0)
            return;

        let fields = stat.substring(end + 2).trim().split(/\s+/);

        if (fields.length < 20 || fields[19] !== expectedStarttime) {
            global.log("Process Watcher: processo mudou ou já terminou; encerramento cancelado.");
            return;
        }

        try {
            GLib.spawn_async(
                null,
                ["kill", "-TERM", pid],
                null,
                GLib.SpawnFlags.SEARCH_PATH,
                null
            );
        } catch (e) {
            global.logError("Process Watcher: não foi possível encerrar o processo: " + e);
        }
    },

    _cleanupStaleState: function(processes) {
        let activeKeys = {};
        for (let pid in processes) {
            let p = processes[pid];
            activeKeys[pid + ":" + p.starttime] = true;
        }

        let now = GLib.get_monotonic_time() / 1000000;

        for (let mapName of ["_confirmations", "_notified", "_pendingNotifications"]) {
            let map = this[mapName];
            for (let key in map) {
                let baseKey = key.replace(/:(ram|cpu)$/, "");
                if (!activeKeys[baseKey]) {
                    if (mapName === "_pendingNotifications" && map[key]) {
                        try {
                            map[key].destroy();
                        } catch (e) {
                        }
                    }
                    delete map[key];
                }
            }
        }

        for (let key in this._ignoredUntil) {
            let baseKey = key.replace(/:(ram|cpu)$/, "");
            if (!activeKeys[baseKey] || now >= this._ignoredUntil[key])
                delete this._ignoredUntil[key];
        }
    },

    _sample: function() {
        try {
            let memory = readMemory();
            let cpu = readSystemCPU();
            let processes = readProcesses();

            if (!memory || !cpu)
                return;

            let ramActive =
                memory.percent >= Number(this._ramGlobalThreshold);

            let cpuUsage = null;
            let totalDelta = 0;

            if (this._previousCPU !== null) {
                totalDelta = cpu.total - this._previousCPU.total;
                let idleDelta = cpu.idle - this._previousCPU.idle;

                if (totalDelta > 0) {
                    cpuUsage = ((totalDelta - idleDelta) / totalDelta) * 100;
                }
            }

            let cpuActive =
                cpuUsage !== null &&
                cpuUsage >= Number(this._cpuGlobalThreshold);

            for (let pid in processes) {
                let current = processes[pid];
                let key = pid + ":" + current.starttime;

                let previous = this._previousProcesses[pid];
                let sameProcess = previous &&
                    previous.starttime === current.starttime;

                let ramShare = memory.used > 0 ?
                    (current.rss / memory.used) * 100 : 0;

                let cpuShare = null;

                if (sameProcess && totalDelta > 0) {
                    let processDelta = current.cpuTicks - previous.cpuTicks;
                    cpuShare = Math.max(0, (processDelta / totalDelta) * 100);
                }

                this._checkProcess(
                    key,
                    current,
                    ramActive,
                    cpuActive,
                    ramShare,
                    cpuShare
                );
            }

            this._cleanupStaleState(processes);

            this._previousCPU = cpu;
            this._previousProcesses = processes;
        } catch (e) {
            global.logError("Process Watcher: falha em _sample: " + e);
        }
    },

    _checkProcess: function(
        key,
        process,
        ramActive,
        cpuActive,
        ramShare,
        cpuShare
    ) {
        let ramKey = key + ":ram";
        let cpuKey = key + ":cpu";

        let ramExceeded = ramActive &&
            ramShare >= Number(this._ramProcessThreshold);

        let cpuExceeded = cpuActive &&
            cpuShare !== null &&
            cpuShare >= Number(this._cpuProcessThreshold);

        this._checkThreshold(
            ramKey,
            ramExceeded,
            () => {
                let mb = (process.rss / 1024).toFixed(0);

                this._notify(
                    ramKey,
                    process,
                    "MegaPocket Process Watcher",
                    process.name + " está usando " + mb +
                    " MB de RAM (" + ramShare.toFixed(1) +
                    "% da RAM em uso)."
                );
            }
        );

        this._checkThreshold(
            cpuKey,
            cpuExceeded,
            () => {
                this._notify(
                    cpuKey,
                    process,
                    "MegaPocket Process Watcher",
                    process.name + " está usando " +
                    cpuShare.toFixed(1) +
                    "% da capacidade total da CPU."
                );
            }
        );
    },

    _checkThreshold: function(key, exceeded, notifyCallback) {
        if (!exceeded) {
            this._confirmations[key] = 0;
            delete this._notified[key];
            return;
        }

        if (this._notified[key])
            return;

        this._confirmations[key] =
            (this._confirmations[key] || 0) + 1;

        // Duas amostras consecutivas acima do limite.
        if (this._confirmations[key] >= 2)
            notifyCallback();
    },

    on_desklet_removed: function() {
        if (this._timer !== null) {
            GLib.source_remove(this._timer);
            this._timer = null;
        }

        for (let key in this._pendingNotifications) {
            try {
                this._pendingNotifications[key].destroy();
            } catch (e) {
            }
        }
        this._pendingNotifications = {};

        this.settings.finalize();
    }
};

function main(metadata, instance_id) {
    return new ProcessWatcher(metadata, instance_id);
}

