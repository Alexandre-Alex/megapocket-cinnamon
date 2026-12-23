const Desklet = imports.ui.desklet;
const Main = imports.ui.main;
const Settings = imports.ui.settings;
const St = imports.gi.St;
const GLib = imports.gi.GLib;
const ByteArray = imports.byteArray;

const KiB_PER_GiB = 1024 * 1024;

function SystemMonitor(metadata, desklet_id) {
    this._init(metadata, desklet_id);
}

SystemMonitor.prototype = {
    __proto__: Desklet.Desklet.prototype,

    _init: function(metadata, desklet_id) {
        Desklet.Desklet.prototype._init.call(this, metadata, desklet_id);

        this._previousCPU = {};
        this._lastNotifications = {};
        this._cpuUsage = 0;
        this._cpuTemp = null;
        this._cpuMaxCoreTemp = null;
        this._memoryUsage = 0;
        this._swapUsage = 0;
        this._diskUsages = {};
        this._gpuUsage = null;
        this._memorySlotsCache = null;
        this._timer = null;
        this._removed = false;

        // Defaults seguros
        this.updateInterval = 2;
        this.debugLogging = false;
        this.notificationsEnabled = true;
        this.cpuNotifications = true;
        this.cpuTempNotifications = true;
        this.memoryNotifications = true;
        this.diskNotifications = true;
        this.gpuNotifications = false;
        this.cooldownSeconds = 300;
        this.cpuThreshold = 90;
        this.cpuTempThreshold = 80;
        this.memoryThreshold = 90;
        this.diskThreshold = 90;
        this.gpuThreshold = 90;
        this.cpuDisplayMode = "cores";
        this.showMemory = true;
        this.showSwap = true;
        this.showDisks = true;
        this.showGpu = false;
        this.fontSize = 11;
        this.fontColor = "#ffffff";

        this._label = new St.Label({
            text: "Iniciando monitoramento...",
            style: "font-size: 11pt; color: #ffffff;"
        });
        this.setContent(this._label);

        this._bindSettings(desklet_id);
        this._applyStyle();
        this._restartTimer();
        this._update();
    },

    _bindSettings: function(desklet_id) {
        this.settings = new Settings.DeskletSettings(
            this,
            this.metadata.uuid,
            desklet_id
        );

        const bindings = [
            ["update-interval", "updateInterval", () => this._restartTimer()],
            ["debug-logging", "debugLogging", null],
            ["notifications-enabled", "notificationsEnabled", null],
            ["cpu-notifications", "cpuNotifications", null],
            ["cpu-temp-notifications", "cpuTempNotifications", null],
            ["memory-notifications", "memoryNotifications", null],
            ["disk-notifications", "diskNotifications", null],
            ["gpu-notifications", "gpuNotifications", null],
            ["notification-cooldown", "cooldownSeconds", null],
            ["cpu-threshold", "cpuThreshold", null],
            ["cpu-temp-threshold", "cpuTempThreshold", null],
            ["memory-threshold", "memoryThreshold", null],
            ["disk-threshold", "diskThreshold", null],
            ["gpu-threshold", "gpuThreshold", null],
            ["cpu-display-mode", "cpuDisplayMode", () => this._update()],
            ["show-memory", "showMemory", () => this._update()],
            ["show-swap", "showSwap", () => this._update()],
            ["show-disks", "showDisks", () => this._update()],
            ["show-gpu", "showGpu", () => this._update()],
            ["font-size", "fontSize", () => this._applyStyle()],
            ["font-color", "fontColor", () => this._applyStyle()]
        ];

        for (let [key, prop, callback] of bindings) {
            try {
                this.settings.bindProperty(
                    Settings.BindingDirection.IN,
                    key,
                    prop,
                    callback,
                    null
                );
            } catch (e) {
                if (this.debugLogging)
                    global.log("SYSTEM MONITOR DEBUG | bind ignorado para " + key + ": " + e);
            }
        }
    },

    _applyStyle: function() {
        let size = Number(this.fontSize) || 11;
        let color = (typeof this.fontColor === "string" && this.fontColor.trim())
            ? this.fontColor.trim()
            : "#ffffff";
        this._label.set_style("font-size: " + size + "pt; color: " + color + ";");
    },

    _restartTimer: function() {
        this._clearTimer();

        if (this._removed)
            return;

        let interval = Math.max(1, Number(this.updateInterval) || 2);
        this._timer = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            interval,
            () => {
                if (this._removed)
                    return GLib.SOURCE_REMOVE;

                this._update();
                return GLib.SOURCE_CONTINUE;
            }
        );
    },

    _clearTimer: function() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = null;
        }
    },

    _readFile: function(path) {
        try {
            let [ok, content] = GLib.file_get_contents(path);
            return ok ? ByteArray.toString(content) : "";
        } catch (e) {
            global.logError(e, "System Monitor: erro lendo " + path);
            return "";
        }
    },

    _readCPUTemperatures: function() {
        let result = { packageTemp: null, coreTemps: {}, maxTemp: null };
        let base = "/sys/class/hwmon";

        if (GLib.file_test(base, GLib.FileTest.EXISTS)) {
            try {
                let dir = GLib.Dir.open(base, 0);
                let entry;
                while ((entry = dir.read_name()) !== null) {
                    let hwDir = GLib.build_filenamev([base, entry]);
                    let name = this._readFile(GLib.build_filenamev([hwDir, "name"])).trim().toLowerCase();

                    if (
                        name !== "coretemp" &&
                        name !== "k10temp" &&
                        name !== "zenpower" &&
                        !name.includes("cpu")
                    ) {
                        continue;
                    }

                    let subDir = GLib.Dir.open(hwDir, 0);
                    let file;
                    while ((file = subDir.read_name()) !== null) {
                        let match = file.match(/^temp(\d+)_input$/);
                        if (!match)
                            continue;

                        let idx = match[1];
                        let raw = Number(this._readFile(GLib.build_filenamev([hwDir, file])).trim());
                        if (!Number.isFinite(raw))
                            continue;

                        let tempC = Math.round(raw / 1000);
                        let label = this._readFile(
                            GLib.build_filenamev([hwDir, "temp" + idx + "_label"])
                        ).trim().toLowerCase();

                        if (label.includes("package") || label.includes("tctl") || label.includes("tdie")) {
                            result.packageTemp = tempC;
                        } else {
                            let coreMatch = label.match(/core\s*(\d+)/);
                            if (coreMatch)
                                result.coreTemps[coreMatch[1]] = tempC;
                        }

                        if (result.maxTemp === null || tempC > result.maxTemp)
                            result.maxTemp = tempC;
                    }
                    subDir.close();
                }
                dir.close();
            } catch (_) {
                // Ignora falhas de permissão ou ausência de sensores hwmon
            }
        }

        if (result.packageTemp === null) {
            let tz = "/sys/class/thermal/thermal_zone0/temp";
            if (GLib.file_test(tz, GLib.FileTest.EXISTS)) {
                let raw = Number(this._readFile(tz).trim());
                if (Number.isFinite(raw)) {
                    let tempC = Math.round(raw / 1000);
                    result.packageTemp = tempC;
                    if (result.maxTemp === null || tempC > result.maxTemp)
                        result.maxTemp = tempC;
                }
            }
        }

        return result;
    },

    _readCPU: function() {
        let data = this._readFile("/proc/stat");
        if (!data) {
            this._cpuTemp = null;
            this._cpuMaxCoreTemp = null;
            return { cores: [] };
        }

        let temps = this._readCPUTemperatures();
        let cores = [];
        let maxCore = null;

        for (let line of data.split("\n")) {
            let match = line.match(/^cpu(\d*)\s+/);
            if (!match)
                continue;

            let values = line.trim().split(/\s+/).slice(1).map(Number);
            let total = values.reduce((acc, v) => acc + (Number.isFinite(v) ? v : 0), 0);
            let idle = (values[3] || 0) + (values[4] || 0);
            let id = match[1] === "" ? "all" : match[1];

            let usage = 0;
            let prev = this._previousCPU[id];
            if (prev) {
                let totalDiff = total - prev.total;
                let idleDiff = idle - prev.idle;
                if (totalDiff > 0)
                    usage = Math.max(0, Math.min(100, (1 - idleDiff / totalDiff) * 100));
            }

            this._previousCPU[id] = { total, idle };

            let rounded = Math.round(usage);
            if (id === "all") {
                this._cpuUsage = rounded;
            } else {
                let hasCoreTemp = Object.prototype.hasOwnProperty.call(temps.coreTemps, id);
                let temp = hasCoreTemp ? temps.coreTemps[id] : temps.packageTemp;

                if (temp !== null && Number.isFinite(temp)) {
                    if (maxCore === null || temp > maxCore)
                        maxCore = temp;
                    cores.push("CPU " + id + ": " + rounded + "% (" + temp + "°C)");
                } else {
                    cores.push("CPU " + id + ": " + rounded + "%");
                }
            }
        }

        this._cpuMaxCoreTemp = maxCore;
        this._cpuTemp = temps.packageTemp !== null ? temps.packageTemp : maxCore;

        return { cores };
    },

    _readMemorySlots: function() {
        if (this._memorySlotsCache !== null)
            return this._memorySlotsCache;

        let slots = [];
        let dmiBase = "/sys/devices/virtual/dmi/id";
        if (GLib.file_test(dmiBase, GLib.FileTest.EXISTS) && GLib.find_program_in_path("dmidecode")) {
            try {
                let [ok, stdout, , status] = GLib.spawn_command_line_sync("dmidecode -t memory");
                if (ok && status === 0) {
                    let text = ByteArray.toString(stdout);
                    let blocks = text.split(/\n\s*\n/);
                    let idx = 0;

                    for (let block of blocks) {
                        if (!block.includes("Memory Device"))
                            continue;

                        let sizeMatch = block.match(/^\s*Size:\s*(.+)$/m);
                        if (!sizeMatch)
                            continue;

                        let sizeStr = sizeMatch[1].trim();
                        if (sizeStr.startsWith("No Module Installed") || sizeStr === "Not Specified")
                            continue;

                        let locatorMatch = block.match(/^\s*Locator:\s*(.+)$/m);
                        let typeMatch = block.match(/^\s*Type:\s*(.+)$/m);
                        let speedMatch = block.match(/^\s*Speed:\s*(.+)$/m);

                        let label = locatorMatch ? locatorMatch[1].trim() : ("DIMM " + idx);
                        let details = [sizeStr];
                        if (typeMatch && typeMatch[1].trim() !== "Unknown")
                            details.push(typeMatch[1].trim());
                        if (speedMatch && !speedMatch[1].trim().startsWith("Unknown"))
                            details.push(speedMatch[1].trim());

                        slots.push(label + ": " + details.join(" "));
                        idx++;
                    }
                }
            } catch (_) {
                // Fallback silencioso sem permissão
            }
        }

        this._memorySlotsCache = slots;
        return slots;
    },

    _readMemory: function() {
        let data = this._readFile("/proc/meminfo");
        if (!data)
            return { ramLines: ["RAM: indisponível"], swapLine: "Swap: indisponível" };

        let values = {};
        for (let line of data.split("\n")) {
            let match = line.match(/^(\w+):\s+(\d+)/);
            if (match)
                values[match[1]] = Number(match[2]);
        }

        let total = values.MemTotal || 0;
        let available = Object.prototype.hasOwnProperty.call(values, "MemAvailable")
            ? values.MemAvailable
            : Math.max(0, total - (values.MemFree || 0) - (values.Buffers || 0) - (values.Cached || 0));
        let used = Math.max(0, total - available);

        let swapTotal = values.SwapTotal || 0;
        let swapFree = values.SwapFree || 0;
        let swapUsed = Math.max(0, swapTotal - swapFree);

        this._memoryUsage = this._percentage(used, total);
        this._swapUsage = this._percentage(swapUsed, swapTotal);

        let slots = this._readMemorySlots();
        let ramLines = [];

        if (slots.length > 0) {
            ramLines.push("RAM (" + this._memoryUsage + "%):");
            for (let slot of slots)
                ramLines.push("  • " + slot);
        } else {
            ramLines.push(
                "RAM: " + this._formatGiB(used / KiB_PER_GiB) +
                " / " + this._formatGiB(total / KiB_PER_GiB) +
                " (" + this._memoryUsage + "%)"
            );
        }

        return {
            ramLines,
            swapLine: "Swap: " + this._formatGiB(swapUsed / KiB_PER_GiB) +
                " / " + this._formatGiB(swapTotal / KiB_PER_GiB) +
                " (" + this._swapUsage + "%)"
        };
    },

    _baseDiskKey: function(device) {
        if (!device.startsWith("/dev/"))
            return device;

        let name = device.replace(/^\/dev\//, "");

        let nvmeMatch = name.match(/^(nvme\d+n\d+|mmcblk\d+)p\d+$/);
        if (nvmeMatch)
            return nvmeMatch[1];

        let sdMatch = name.match(/^([a-z]+)\d+$/);
        if (sdMatch)
            return sdMatch[1];

        return name;
    },

    _readDisks: function() {
        this._diskUsages = {};

        try {
            let [ok, stdout, stderr, exitStatus] = GLib.spawn_command_line_sync(
                "df -P -B1 -x tmpfs -x devtmpfs -x squashfs -x overlay"
            );

            if (!ok || exitStatus !== 0) {
                let errText = stderr ? ByteArray.toString(stderr).trim() : "";
                return ["Disco: indisponível" + (errText ? " (" + errText + ")" : "")];
            }

            let lines = ByteArray.toString(stdout).trim().split("\n");
            let seenMounts = new Set();
            let disksMap = {};

            for (let i = 1; i < lines.length; i++) {
                let parts = lines[i].trim().split(/\s+/);
                if (parts.length < 6)
                    continue;

                let device = parts[0];
                let total = Number(parts[1]);
                let used = Number(parts[2]);
                let avail = Number(parts[3]);
                let mount = parts[5];

                if (!device.startsWith("/dev/") || !Number.isFinite(total) || total <= 0)
                    continue;

                let mountKey = device + ":" + mount;
                if (seenMounts.has(mountKey))
                    continue;
                seenMounts.add(mountKey);

                let diskKey = this._baseDiskKey(device);
                if (!disksMap[diskKey]) {
                    disksMap[diskKey] = {
                        total: 0,
                        used: 0,
                        label: diskKey
                    };
                }

                let safeUsed = Math.max(0, Number.isFinite(used) ? used : 0);
                let effectiveTotal = Number.isFinite(avail) && avail >= 0
                    ? (safeUsed + avail)
                    : total;

                disksMap[diskKey].total += effectiveTotal;
                disksMap[diskKey].used += safeUsed;

                if (mount === "/")
                    disksMap[diskKey].label = "/";
            }

            let keys = Object.keys(disksMap).sort((a, b) => {
                if (disksMap[a].label === "/") return -1;
                if (disksMap[b].label === "/") return 1;
                return a.localeCompare(b);
            });

            if (!keys.length)
                return ["Disco: indisponível"];

            let linesOut = [];
            for (let key of keys) {
                let info = disksMap[key];
                let pct = this._percentage(info.used, info.total);
                this._diskUsages[key] = pct;
                linesOut.push("Disco (" + info.label + "): " + pct + "%");
            }

            return linesOut;
        } catch (e) {
            global.logError(e, "System Monitor: erro ao consultar discos");
            return ["Disco: erro"];
        }
    },

    _readGPU: function() {
        this._gpuUsage = null;

        if (GLib.find_program_in_path("nvidia-smi")) {
            try {
                let [ok, stdout, , status] = GLib.spawn_command_line_sync(
                    "nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits"
                );
                if (ok && status === 0) {
                    let val = Number(ByteArray.toString(stdout).trim().split("\n")[0]);
                    if (Number.isFinite(val)) {
                        this._gpuUsage = Math.round(val);
                        return "GPU (NVIDIA): " + this._gpuUsage + "%";
                    }
                }
            } catch (e) {
                global.logError(e, "System Monitor: erro ao ler GPU NVIDIA");
            }
        }

        let busyPath = "/sys/class/drm/card0/device/gpu_busy_percent";
        if (GLib.file_test(busyPath, GLib.FileTest.EXISTS)) {
            let raw = this._readFile(busyPath).trim();
            let val = Number(raw);
            if (Number.isFinite(val)) {
                this._gpuUsage = Math.round(val);
                return "GPU: " + this._gpuUsage + "%";
            }
        }

        return "GPU: indisponível";
    },

    _notifyIfNeeded: function(enabled, key, value, threshold, message) {
        if (!this.notificationsEnabled || !enabled)
            return;

        let limit = Number(threshold);
        if (!Number.isFinite(limit) || value < limit)
            return;

        let now = GLib.get_monotonic_time() / 1000000;
        let previous = this._lastNotifications[key] || 0;
        let cooldown = Number(this.cooldownSeconds) || 300;

        if (now - previous < cooldown)
            return;

        Main.notify("System Monitor", message);
        this._lastNotifications[key] = now;
    },

    _formatGiB: function(value) {
        return (Number.isFinite(value) ? value : 0).toFixed(2) + " GB";
    },

    _percentage: function(used, total) {
        if (!total)
            return 0;
        return Math.round((used / total) * 100);
    },

    _update: function() {
        if (this._removed)
            return;

        try {
            let sections = [];
            let debugParts = [];

            let cpu = this._readCPU();
            if (this.cpuDisplayMode === "summary" || !cpu.cores.length) {
                let tempSuffix = this._cpuTemp !== null ? " (" + this._cpuTemp + "°C)" : "";
                let baseText = cpu.cores.length
                    ? cpu.cores.length + " núcleos ativos"
                    : "CPU: " + this._cpuUsage + "%";
                sections.push(baseText + tempSuffix);
            } else {
                sections.push(cpu.cores.join("\n"));
            }

            let tempDebug = this._cpuTemp !== null ? " TEMP=" + this._cpuTemp + "°C" : "";
            debugParts.push("CPU=" + this._cpuUsage + "%" + tempDebug);

            this._notifyIfNeeded(
                this.cpuNotifications,
                "cpu",
                this._cpuUsage,
                this.cpuThreshold,
                "Utilização geral da CPU acima de " + this.cpuThreshold + "% (" + this._cpuUsage + "%)."
            );

            let alertTemp = this._cpuMaxCoreTemp !== null ? this._cpuMaxCoreTemp : this._cpuTemp;
            if (alertTemp !== null) {
                this._notifyIfNeeded(
                    this.cpuTempNotifications,
                    "cpu_temp",
                    alertTemp,
                    this.cpuTempThreshold,
                    "Temperatura da CPU acima de " + this.cpuTempThreshold + "°C (" + alertTemp + "°C)."
                );
            }

            if (this.showMemory || this.showSwap) {
                let mem = this._readMemory();
                let memLines = [];
                if (this.showMemory)
                    memLines = memLines.concat(mem.ramLines);
                if (this.showSwap)
                    memLines.push(mem.swapLine);

                sections.push(memLines.join("\n"));
                debugParts.push("MEM=" + this._memoryUsage + "% SWAP=" + this._swapUsage + "%");

                if (this.showMemory) {
                    this._notifyIfNeeded(
                        this.memoryNotifications,
                        "memory",
                        this._memoryUsage,
                        this.memoryThreshold,
                        "Utilização da RAM acima de " + this.memoryThreshold + "% (" + this._memoryUsage + "%)."
                    );
                }
            }

            if (this.showDisks) {
                let diskLines = this._readDisks();
                sections.push(diskLines.join("\n"));
                debugParts.push("DISKS=" + JSON.stringify(this._diskUsages));

                for (let diskKey in this._diskUsages) {
                    let pct = this._diskUsages[diskKey];
                    this._notifyIfNeeded(
                        this.diskNotifications,
                        "disk:" + diskKey,
                        pct,
                        this.diskThreshold,
                        "Espaço utilizado no disco (" + diskKey + ") acima de " + this.diskThreshold + "% (" + pct + "%)."
                    );
                }
            }

            if (this.showGpu) {
                let gpuLine = this._readGPU();
                sections.push(gpuLine);
                debugParts.push(gpuLine);

                if (this._gpuUsage !== null) {
                    this._notifyIfNeeded(
                        this.gpuNotifications,
                        "gpu",
                        this._gpuUsage,
                        this.gpuThreshold,
                        "Utilização da GPU acima de " + this.gpuThreshold + "% (" + this._gpuUsage + "%)."
                    );
                }
            }

            if (this.debugLogging)
                global.log("SYSTEM MONITOR DEBUG | " + debugParts.join(" | "));

            this._label.set_text(
                sections.length ? sections.join("\n\n") : "Nenhum componente selecionado."
            );
        } catch (e) {
            global.logError(e, "System Monitor: falha no ciclo de atualização");
        }
    },

    on_desklet_removed: function() {
        this._removed = true;
        this._clearTimer();
    }
};

function main(metadata, desklet_id) {
    return new SystemMonitor(metadata, desklet_id);
}

