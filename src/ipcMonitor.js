import readline from "node:readline";
import {WorkerIPCClient} from "./ipc.js";

const ESC = "\x1b";
const RESET = `${ESC}[0m`;
const BOLD = `${ESC}[1m`;
const DIM = `${ESC}[2m`;

const fg = (r, g, b) => `${ESC}[38;2;${r};${g};${b}m`;
const bg = (r, g, b) => `${ESC}[48;2;${r};${g};${b}m`;

const THEME = {
    border: fg(65, 72, 104),
    borderActive: fg(122, 162, 247),
    borderError: fg(247, 118, 142),
    title: fg(122, 162, 247),
    text: fg(192, 202, 245),
    muted: fg(86, 95, 137),
    accent: fg(187, 154, 247),
    green: fg(158, 206, 106),
    yellow: fg(224, 175, 104),
    red: fg(247, 118, 142),
    cyan: fg(125, 207, 255),
    rowSelectBg: bg(41, 46, 66),
    badgeBg: bg(52, 59, 88),
    badgeFg: fg(192, 202, 245)
};

const CTRL = {
    altScreenOn: `${ESC}[?1049h`,
    altScreenOff: `${ESC}[?1049l`,
    cursorHide: `${ESC}[?25l`,
    cursorShow: `${ESC}[?25h`,
    cursorHome: `${ESC}[H`,
    clearScreen: `${ESC}[2J${ESC}[H`,
    clearLineEnd: `${ESC}[K`
};

const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

function stripAnsi(str) {
    return String(str).replace(ANSI_REGEX, "");
}

function visibleLength(str) {
    return stripAnsi(str).length;
}

function padRight(str, len) {
    const vLen = visibleLength(str);
    if (vLen >= len) return str;
    return str + " ".repeat(len - vLen);
}

function padLeft(str, len) {
    const vLen = visibleLength(str);
    if (vLen >= len) return str;
    return " ".repeat(len - vLen) + str;
}

function truncateAnsi(str, maxLen) {
    if (visibleLength(str) <= maxLen) return str;
    const plain = stripAnsi(str);
    if (maxLen <= 1) return plain.slice(0, maxLen);
    return plain.slice(0, maxLen - 1) + "…";
}

function wrapText(text, maxWidth) {
    const str = String(text);
    if (maxWidth <= 0) return [str];
    const lines = [];
    for (const rawLine of str.split("\n")) {
        if (rawLine.length <= maxWidth) {
            lines.push(rawLine);
            continue;
        }
        let remaining = rawLine;
        while (remaining.length > maxWidth) {
            let splitAt = remaining.lastIndexOf(" ", maxWidth);
            if (splitAt <= 0) splitAt = maxWidth;
            lines.push(remaining.slice(0, splitAt));
            remaining = remaining.slice(splitAt).trimStart();
        }
        if (remaining.length > 0) {
            lines.push(remaining);
        }
    }
    return lines.length > 0 ? lines : [""];
}

function cleanErrorText(errorMsg, stackText) {
    const raw = stackText || errorMsg || "Unknown error";
    const lines = String(raw).split("\n").map((l) => l.trimEnd());
    const cleaned = [];
    let seenHeader = "";

    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        if (!trimmed.startsWith("at ")) {
            if (seenHeader === trimmed) continue;
            if (seenHeader && trimmed.includes(seenHeader)) {
                cleaned[0] = trimmed;
                seenHeader = trimmed;
                continue;
            }
            if (seenHeader && seenHeader.includes(trimmed)) {
                continue;
            }
            if (!seenHeader) {
                seenHeader = trimmed;
                cleaned.push(trimmed);
                continue;
            }
        }
        cleaned.push(line);
    }

    return cleaned.join("\n");
}

function formatDateTime(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    const ss = String(date.getSeconds()).padStart(2, "0");
    return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
}

function formatUptime(ms) {
    const totalSec = Math.floor(ms / 1000);
    const h = String(Math.floor(totalSec / 3600)).padStart(2, "0");
    const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
    const s = String(totalSec % 60).padStart(2, "0");
    return `${h}:${m}:${s}`;
}

function renderProgressBar(percent, width = 12) {
    const clamped = Math.max(0, Math.min(100, percent));
    const filled = Math.round((clamped / 100) * width);
    const empty = width - filled;

    let color = THEME.green;
    if (clamped >= 80) color = THEME.red;
    else if (clamped >= 45) color = THEME.yellow;

    return `${color}${"━".repeat(filled)}${THEME.muted}${"─".repeat(empty)}${RESET}`;
}

function renderSparkline(history, width = 11) {
    const blocks = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
    const slice = history.slice(-width);
    const padded = Array(Math.max(0, width - slice.length)).fill(0).concat(slice);

    return padded.map((val) => {
        const clamped = Math.max(0, Math.min(100, val));
        const idx = Math.min(blocks.length - 1, Math.floor((clamped / 100) * blocks.length));
        let color = THEME.cyan;
        if (clamped >= 80) color = THEME.red;
        else if (clamped >= 45) color = THEME.yellow;
        return `${color}${blocks[idx]}${RESET}`;
    }).join("");
}

function drawBox(title, contentLines, width, borderColor = THEME.border, rowBackgrounds = []) {
    const innerWidth = Math.max(20, width - 4);
    const cleanTitle = title ? ` ${title} ` : "";
    const titleLen = visibleLength(cleanTitle);
    const topDashCount = Math.max(0, width - 3 - titleLen);
    const rightBorderPos = `${ESC}[${width}G`;

    const top = `${borderColor}┌─${BOLD}${THEME.title}${cleanTitle}${RESET}${borderColor}${"─".repeat(topDashCount)}${rightBorderPos}┐${RESET}`;
    const bottom = `${borderColor}└${"─".repeat(Math.max(0, width - 2))}${rightBorderPos}┘${RESET}`;

    const body = contentLines.map((line, idx) => {
        const rowBg = rowBackgrounds[idx] || "";
        const clipped = truncateAnsi(line, innerWidth);
        if (rowBg) {
            const padded = padRight(clipped, innerWidth);
            const restoredBg = padded.split(RESET).join(RESET + rowBg);
            return `${borderColor}│${RESET}${rowBg} ${restoredBg}${CTRL.clearLineEnd}${rightBorderPos}${RESET}${borderColor}│${RESET}`;
        }
        return `${borderColor}│${RESET} ${clipped}${CTRL.clearLineEnd}${rightBorderPos}${borderColor}│${RESET}`;
    });

    return [top, ...body, bottom];
}


function keyBadge(key, label) {
    return `${THEME.badgeBg}${BOLD}${THEME.cyan} ${key} ${RESET} ${THEME.text}${label}${RESET}`;
}

export class WorkerMonitorTUI {
    constructor(socketPath, nameMonitor = 'WORKER-RPC') {
        this.nameMonitor = nameMonitor;

        this.client = new WorkerIPCClient(socketPath);
        this.socketPath = socketPath;
        this.metrics = {};
        this.cpuHistory = new Map();
        this.lastStatuses = new Map();
        this.lastErrorTexts = new Map();
        this.lastWorkerLogIds = {};
        this.workerNames = [];
        this.selectedIndex = 0;
        this.logs = [];
        this.timer = null;
        this.isBusy = false;
        this.isPrompting = false;
        this.isLogFullscreen = false;
        this.logFilterWorker = null;
        this.isErrorInspect = false;
        this.logScrollOffset = 0;
        this.errorScrollOffset = 0;
        this.connected = false;
        this.startedAt = Date.now();
        this.isExiting = false;
        this.reconnectPromise = null;
        this.lastConnectionError = null;
        this.onKeypress = (_, key) => this.handleKey(key);
        this.onResize = () => {
            if (!this.isPrompting) {
                process.stdout.write(CTRL.clearScreen);
                this.render();
            }
        };
    }

    addLog(msg, color = THEME.text, icon = "*", workerName = "system", timestamp = null) {
        const time = formatDateTime(timestamp ? new Date(timestamp) : new Date());
        this.logs.push({
            time,
            worker: workerName || "system",
            msg: String(msg),
            color,
            icon
        });
        if (this.logs.length > 500) {
            this.logs.shift();
        }
    }

    buildAllFormattedLogLines(innerWidth, filterWorker = null) {
        const entries = filterWorker
            ? this.logs.filter((entry) => entry.worker === filterWorker)
            : this.logs;

        if (entries.length === 0) {
            const emptyText = filterWorker
                ? `No logs recorded for thread "${filterWorker}" yet...`
                : "Waiting for events and RPC responses...";
            return [`${THEME.muted}${emptyText}${RESET}`];
        }

        const rendered = [];
        const stackIndent = "    ";

        for (const entry of entries) {
            const workerBadge = `[${entry.worker}]`;
            const prefixWidth = entry.time.length + 1 + 1 + 1 + workerBadge.length + 1;
            const badgeColor = entry.worker === "system" ? THEME.accent : THEME.cyan;

            const rawParagraphs = entry.msg.split("\n");
            let lineCounter = 0;

            for (const para of rawParagraphs) {
                const isFirstLine = lineCounter === 0;
                const availWidth = isFirstLine
                    ? Math.max(20, innerWidth - prefixWidth)
                    : Math.max(20, innerWidth - stackIndent.length);

                const wrapped = wrapText(para.trim(), availWidth);

                wrapped.forEach((chunk) => {
                    if (lineCounter === 0) {
                        rendered.push(
                            `${THEME.muted}${entry.time}${RESET} ` +
                            `${entry.color}${entry.icon}${RESET} ` +
                            `${badgeColor}${workerBadge}${RESET} ` +
                            `${entry.color === THEME.red ? THEME.red : THEME.text}${chunk}${RESET}`
                        );
                    } else {
                        const isStackFrame = chunk.startsWith("at ");
                        const lineColor = isStackFrame ? THEME.muted : (entry.color === THEME.red ? THEME.yellow : THEME.text);
                        rendered.push(`${stackIndent}${lineColor}${chunk}${RESET}`);
                    }
                    lineCounter++;
                });
            }
        }

        return rendered;
    }

    formatLogLines(innerWidth, maxVisibleLines) {
        const all = this.buildAllFormattedLogLines(innerWidth, null);
        const visible = all.slice(-maxVisibleLines);
        while (visible.length < maxVisibleLines) {
            visible.push("");
        }
        return visible;
    }

    async waitForServer() {
        while (!this.isExiting) {
            try {
                await this.client.connect();

                this.connected = true;
                this.lastConnectionError = null;

                this.addLog(
                    `Connected to IPC socket (${this.socketPath})`,
                    THEME.green,
                    "+",
                    "system"
                );

                this.watchConnection();

                return true;
            } catch (err) {
                this.client.close();
                this.connected = false;

                if (this.lastConnectionError !== err.message) {
                    this.lastConnectionError = err.message;
                    this.workerNames = [];
                    this.metrics = {};

                    this.addLog(
                        `Waiting for IPC server: ${err.message}`,
                        THEME.yellow,
                        "~",
                        "system"
                    );
                }

                this.render();

                await new Promise(resolve => setTimeout(resolve, 1000));
            }
        }

        return false;
    }

    watchConnection() {
        const socket = this.client.socket;

        if (!socket) return;

        socket.once("close", () => {
            if (this.isExiting) return;

            this.connected = false;
            this.workerNames = [];
            this.metrics = {};

            this.addLog(
                "IPC server disconnected. Waiting for reconnection...",
                THEME.yellow,
                "!",
                "system"
            );

            this.render();

            if (!this.reconnectPromise) {
                this.reconnectPromise = (async () => {
                    try {
                        const connected = await this.waitForServer();

                        if (connected) {
                            this.addLog(
                                "IPC connection restored.",
                                THEME.green,
                                "+",
                                "system"
                            );

                            this.lastWorkerLogIds = {};

                            await this.refresh();
                        }
                    } finally {
                        this.reconnectPromise = null;
                    }
                })();
            }
        });
    }

    async pollWorkerLogs() {
        try {
            const logsByWorker = await this.client.send("logs:all", { sinceIds: this.lastWorkerLogIds }, 2000);
            if (!logsByWorker || typeof logsByWorker !== "object") return;

            const newEntries = [];

            for (const [workerName, entries] of Object.entries(logsByWorker)) {
                if (!Array.isArray(entries) || entries.length === 0) continue;

                for (const entry of entries) {
                    newEntries.push(entry);
                    if (entry.id > (this.lastWorkerLogIds[workerName] ?? 0)) {
                        this.lastWorkerLogIds[workerName] = entry.id;
                    }
                }
            }

            newEntries.sort((a, b) => (a.timestamp - b.timestamp) || (a.id - b.id));

            for (const entry of newEntries) {
                const isErr = entry.level === "error";
                const color = isErr ? THEME.red : THEME.text;
                const icon = isErr ? "!" : "|";
                this.addLog(entry.msg, color, icon, entry.worker, entry.timestamp);
            }
        } catch {}
    }

    async start() {
        process.stdout.write(
            CTRL.altScreenOn +
            CTRL.cursorHide +
            CTRL.clearScreen
        );

        readline.emitKeypressEvents(process.stdin);

        if (process.stdin.isTTY) {
            process.stdin.setRawMode(true);
        }

        process.stdin.on("keypress", this.onKeypress);
        process.stdout.on("resize", this.onResize);

        process.on("SIGINT", () => this.exit());
        process.on("SIGTERM", () => this.exit());
        process.on("uncaughtException", (err) => this.exit(1, err));
        process.on("unhandledRejection", (err) => this.exit(1, err));

        this.addLog(
            `Waiting for IPC server (${this.socketPath})...`,
            THEME.yellow,
            "~",
            "system"
        );

        this.render();

        const connected = await this.waitForServer();

        if (!connected || this.isExiting) return;

        await this.refresh();

        this.timer = setInterval(() => this.refresh(), 1000);
    }

    async refresh() {
        if (!this.connected || this.isBusy || this.isPrompting) return;
        this.isBusy = true;

        try {
            const [metricsData] = await Promise.all([
                this.client.send("metrics:all", {}, 2500),
                this.pollWorkerLogs()
            ]);

            this.metrics = metricsData;
            this.workerNames = Object.keys(this.metrics);

            for (const name of this.workerNames) {
                const m = this.metrics[name];
                const cpu = m?.status === "online" ? (m.cpu?.utilizationPercent ?? 0) : 0;
                const hist = this.cpuHistory.get(name) || [];
                hist.push(cpu);
                if (hist.length > 15) hist.shift();
                this.cpuHistory.set(name, hist);

                const prevStatus = this.lastStatuses.get(name);
                const prevError = this.lastErrorTexts.get(name);
                const normalizedError = m?.status === "error"
                    ? cleanErrorText(m.error, m.stack)
                    : null;

                if (m?.status === "error" && (prevStatus !== "error" || prevError !== normalizedError)) {
                    this.addLog(`Crashed: ${normalizedError}`, THEME.red, "x", name);
                }

                this.lastStatuses.set(name, m?.status);
                this.lastErrorTexts.set(name, normalizedError);
            }

            if (this.selectedIndex >= this.workerNames.length) {
                this.selectedIndex = Math.max(0, this.workerNames.length - 1);
            }
        } catch (err) {
            this.addLog(`Failed to poll metrics: ${err.message}`, THEME.red, "!", "system");
        } finally {
            this.isBusy = false;
            if (!this.isPrompting) {
                this.render();
            }
        }
    }

    async promptCallMethod(workerName) {
        this.isPrompting = true;
        process.stdin.off("keypress", this.onKeypress);
        if (process.stdin.isTTY) {
            process.stdin.setRawMode(false);
        }
        process.stdout.write(CTRL.clearScreen + CTRL.cursorShow);

        let availableMethods = [];
        try {
            availableMethods = await this.client.send("worker:methods", {name: workerName}, 2000);
        } catch {}

        const width = Math.max(60, (process.stdout.columns || 90) - 3);
        const headerBox = drawBox(
            `RPC INVOKE > ${workerName}`,
            [
                `${THEME.muted}Available methods:${RESET} ${THEME.cyan}${availableMethods.length ? availableMethods.join(", ") : "none"}${RESET}`,
                `${THEME.muted}Hint:${RESET} Leave method name empty and press Enter to return to monitor.`
            ],
            width,
            THEME.borderActive
        );

        console.log(headerBox.join("\n") + "\n");

        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });

        const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

        try {
            const method = (await ask(`  ${THEME.accent}>${RESET} ${BOLD}Method name:${RESET} `)).trim();
            if (!method) {
                this.addLog(`RPC call cancelled.`, THEME.muted, "o", workerName);
                return;
            }

            const rawParams = (await ask(`  ${THEME.accent}>${RESET} ${BOLD}JSON params (Enter = {}):${RESET} `)).trim();
            let params = {};

            if (rawParams) {
                try {
                    params = JSON.parse(rawParams);
                } catch (parseErr) {
                    this.addLog(`Invalid JSON: ${parseErr.message}`, THEME.red, "x", workerName);
                    return;
                }
            }

            this.addLog(`Calling ${method}(${JSON.stringify(params)})...`, THEME.cyan, ">", workerName);
            const t0 = performance.now();
            const result = await this.client.send("worker:call", {
                name: workerName,
                method,
                params,
                timeout: 10000
            }, 11000);
            const elapsed = (performance.now() - t0).toFixed(1);

            const formatted = typeof result === "object" ? JSON.stringify(result) : String(result);
            this.addLog(`Response ${method} (${elapsed}ms) -> ${formatted}`, THEME.green, "+", workerName);
        } catch (err) {
            const detailedErr = cleanErrorText(err.message, err.stack);
            this.addLog(`RPC error in ${workerName}: ${detailedErr}`, THEME.red, "x", workerName);
        } finally {
            rl.close();
            if (process.stdin.isTTY) {
                process.stdin.setRawMode(true);
            }
            process.stdin.resume();
            process.stdin.on("keypress", this.onKeypress);
            process.stdout.write(CTRL.clearScreen + CTRL.cursorHide);
            this.isPrompting = false;
            this.render();
        }
    }

    async handleKey(key) {
        if (!key || this.isPrompting) return;

        if ((key.ctrl && key.name === "c") || key.name === "q") {
            return this.exit();
        }

        const selectedName = this.workerNames[this.selectedIndex];

        if (this.isErrorInspect) {
            if (key.name === "escape" || key.name === "e" || key.name === "return") {
                this.isErrorInspect = false;
                this.errorScrollOffset = 0;
                process.stdout.write(CTRL.clearScreen);
                this.render();
                return;
            }
            if (key.name === "up") {
                this.errorScrollOffset += 1;
                this.render();
                return;
            }
            if (key.name === "down") {
                this.errorScrollOffset = Math.max(0, this.errorScrollOffset - 1);
                this.render();
                return;
            }
            if (key.name === "r" && selectedName) {
                this.isErrorInspect = false;
                this.errorScrollOffset = 0;
                this.addLog(`Restarting process...`, THEME.yellow, "~", selectedName);
                try {
                    await this.client.send("worker:restart", {name: selectedName});
                    this.addLog(`Process is active.`, THEME.green, "+", selectedName);
                    await this.refresh();
                } catch (err) {
                    this.addLog(`Failed to start: ${err.message}`, THEME.red, "x", selectedName);
                    this.render();
                }
            }

            if (key.name === "w") {
                this.addLog(`Reload all process...`, THEME.yellow, "~",);
                this.render();
                try {
                    await this.client.send("worker:reload_all_worker", {});
                    this.addLog(`Reloaded all is active.`, THEME.green, "+");
                    await this.refresh();
                } catch (err) {
                    this.addLog(`Failed to reloaded all: ${err.message}`, THEME.red, "x");
                    this.render();
                }
            }

            return;
        }

        if (key.name === "l") {
            if (this.isLogFullscreen && this.logFilterWorker !== null) {
                this.logFilterWorker = null;
                this.logScrollOffset = 0;
            } else {
                this.isLogFullscreen = !this.isLogFullscreen;
                this.logFilterWorker = null;
                this.logScrollOffset = 0;
            }
            process.stdout.write(CTRL.clearScreen);
            this.render();
            return;
        }

        if (this.isLogFullscreen) {
            if (key.name === "escape" || key.name === "return") {
                this.isLogFullscreen = false;
                this.logFilterWorker = null;
                this.logScrollOffset = 0;
                process.stdout.write(CTRL.clearScreen);
                this.render();
                return;
            }
            if (key.name === "up") {
                this.logScrollOffset += 1;
                this.render();
                return;
            }
            if (key.name === "down") {
                this.logScrollOffset = Math.max(0, this.logScrollOffset - 1);
                this.render();
                return;
            }
            if (key.name === "x") {
                if (this.logFilterWorker) {
                    this.logs = this.logs.filter((entry) => entry.worker !== this.logFilterWorker);
                } else {
                    this.logs = [];
                }
                this.logScrollOffset = 0;
                this.render();
                return;
            }
            return;
        }

        if (key.name === "return" && selectedName) {
            this.isLogFullscreen = true;
            this.logFilterWorker = selectedName;
            this.logScrollOffset = 0;
            process.stdout.write(CTRL.clearScreen);
            this.render();
            return;
        }

        if (key.name === "up") {
            if (this.workerNames.length > 0) {
                this.selectedIndex = (this.selectedIndex - 1 + this.workerNames.length) % this.workerNames.length;
                this.render();
            }
            return;
        }

        if (key.name === "down") {
            if (this.workerNames.length > 0) {
                this.selectedIndex = (this.selectedIndex + 1) % this.workerNames.length;
                this.render();
            }
            return;
        }

        if (key.name === "space") {
            this.addLog("Force refreshing metrics...", THEME.cyan, "~", "system");
            await this.refresh();
            return;
        }

        if (!selectedName) return;

        if (key.name === "e") {
            const m = this.metrics[selectedName];
            if (m?.status !== "error" && !m?.error && !m?.stack) {
                this.addLog(`No error recorded for "${selectedName}".`, THEME.muted, "o", selectedName);
                this.render();
                return;
            }
            this.isErrorInspect = true;
            this.errorScrollOffset = 0;
            process.stdout.write(CTRL.clearScreen);
            this.render();
            return;
        }

        if (key.name === "c") {
            const m = this.metrics[selectedName];
            if (m?.status !== "online") {
                this.addLog(`Process is not online (${m?.status ?? "unknown"}). Start it first [R].`, THEME.yellow, "!", selectedName);
                this.render();
                return;
            }
            await this.promptCallMethod(selectedName);
            return;
        }

        if (key.name === "r") {
            this.addLog(`Starting / restarting process...`, THEME.yellow, "~", selectedName);
            this.render();
            try {
                await this.client.send("worker:restart", {name: selectedName});
                this.addLog(`Process is active.`, THEME.green, "+", selectedName);
                await this.refresh();
            } catch (err) {
                this.addLog(`Failed to start: ${err.message}`, THEME.red, "x", selectedName);
                this.render();
            }
        }

        if (key.name === "w") {
            this.addLog(`Reload all process...`, THEME.yellow, "~");
            this.render();
            try {
                await this.client.send("worker:reload_all_worker", {});
                this.addLog(`Reloaded all is active.`, THEME.green, "+");
                await this.refresh();
            } catch (err) {
                this.addLog(`Failed to reloaded all: ${err.message}`, THEME.red, "x");
                this.render();
            }
        }

        if (key.name === "k") {
            this.addLog(`Stopping process...`, THEME.yellow, "-", selectedName);
            this.render();
            try {
                await this.client.send("worker:stop", {name: selectedName});
                this.addLog(`Process stopped.`, THEME.yellow, "-", selectedName);
                await this.refresh();
            } catch (err) {
                this.addLog(`Failed to stop: ${err.message}`, THEME.red, "x", selectedName);
                this.render();
            }
        }

        if (key.name === "m") {
            try {
                const methods = await this.client.send("worker:methods", {name: selectedName});
                const list = methods.length > 0 ? methods.join(", ") : "no methods registered";
                this.addLog(`Methods: ${list}`, THEME.cyan, "f", selectedName);
            } catch (err) {
                this.addLog(`Failed to fetch methods: ${err.message}`, THEME.red, "x", selectedName);
            }
            this.render();
        }
    }

    renderErrorInspect(termWidth, termHeight) {
        const innerWidth = termWidth - 4;
        const selectedName = this.workerNames[this.selectedIndex] || "unknown";
        const m = this.metrics[selectedName] || {};
        const cleanedError = cleanErrorText(m.error, m.stack);

        const bodyHeight = Math.max(6, termHeight - 3);
        const rawLines = [
            `${BOLD}${THEME.red}Worker:${RESET} ${THEME.text}${selectedName}${RESET}`,
            `${BOLD}${THEME.red}Status:${RESET} ${THEME.red}${String(m.status || "error").toUpperCase()}${RESET}`,
            `${THEME.border}${"─".repeat(innerWidth)}${RESET}`,
            ...wrapText(cleanedError, innerWidth).map((l) => {
                if (l.trim().startsWith("at ")) return `${THEME.muted}  ${l.trim()}${RESET}`;
                return `${BOLD}${THEME.red}${l}${RESET}`;
            })
        ];

        const maxOffset = Math.max(0, rawLines.length - bodyHeight);
        if (this.errorScrollOffset > maxOffset) {
            this.errorScrollOffset = maxOffset;
        }

        const startIdx = this.errorScrollOffset;
        const visibleLines = rawLines.slice(startIdx, startIdx + bodyHeight);
        while (visibleLines.length < bodyHeight) {
            visibleLines.push("");
        }

        const controls =
            ` ${keyBadge("Up/Dn", "Scroll")}  ` +
            `${keyBadge("R", "Restart Worker")}  ` +
            `${keyBadge("E / Esc", "Back to Dashboard")}  ` +
            `${keyBadge("Q", "Quit")}`;

        const output = [
            ...drawBox(`CRASH REPORT > ${selectedName}`, visibleLines, termWidth, THEME.borderError),
            controls
        ];

        const frame = CTRL.cursorHome + output.map((line) => line + CTRL.clearLineEnd).join("\n") + CTRL.clearLineEnd;
        process.stdout.write(frame);
    }

    renderFullscreenLog(termWidth, termHeight) {
        const innerWidth = termWidth - 4;
        const logBodyHeight = Math.max(5, termHeight - 3);

        const allLines = this.buildAllFormattedLogLines(innerWidth, this.logFilterWorker);
        const maxOffset = Math.max(0, allLines.length - logBodyHeight);
        if (this.logScrollOffset > maxOffset) {
            this.logScrollOffset = maxOffset;
        }

        const endIdx = Math.max(0, allLines.length - this.logScrollOffset);
        const startIdx = Math.max(0, endIdx - logBodyHeight);
        const visibleLines = allLines.slice(startIdx, endIdx);

        while (visibleLines.length < logBodyHeight) {
            visibleLines.push("");
        }

        const scrollInfo = allLines.length > logBodyHeight
            ? ` (${startIdx + 1}-${endIdx} / ${allLines.length})`
            : ` (${allLines.length} lines)`;

        const boxTitle = this.logFilterWorker
            ? `WORKER LOGS > ${this.logFilterWorker}${scrollInfo}`
            : `FULLSCREEN ACTIVITY & RPC LOG${scrollInfo}`;

        const controls =
            ` ${keyBadge("Up/Dn", "Scroll")}  ` +
            `${keyBadge("X", this.logFilterWorker ? `Clear ${this.logFilterWorker} Logs` : "Clear All Logs")}  ` +
            `${keyBadge("L", "All Logs")}  ` +
            `${keyBadge("Enter / Esc", "Back to Dashboard")}  ` +
            `${keyBadge("Q", "Quit")}`;

        const output = [
            ...drawBox(boxTitle, visibleLines, termWidth, THEME.borderActive),
            controls
        ];

        const frame = CTRL.cursorHome + output.map((line) => line + CTRL.clearLineEnd).join("\n") + CTRL.clearLineEnd;
        process.stdout.write(frame);
    }

    render() {
        if (this.isPrompting) return;

        const rawCols = process.stdout.columns || 110;
        const termWidth = Math.max(80, rawCols - 1);
        const termHeight = Math.max(20, process.stdout.rows || 30);

        if (this.isErrorInspect) {
            this.renderErrorInspect(termWidth, termHeight);
            return;
        }

        if (this.isLogFullscreen) {
            this.renderFullscreenLog(termWidth, termHeight);
            return;
        }

        const innerWidth = termWidth - 4;

        let onlineCount = 0;
        let stoppedCount = 0;
        let errorCount = 0;
        let totalRamMB = 0;
        let totalThreads = 0;
        let totalCpu = 0;

        for (const name of this.workerNames) {
            const m = this.metrics[name];
            if (m?.status === "online") {
                onlineCount++;
                totalRamMB += m.memory?.rssMB ?? m.memory?.totalHeapMB ?? 0;
                totalThreads += m.threadsCount ?? 1;
                totalCpu += m.cpu?.utilizationPercent ?? 0;
            } else if (m?.status === "stopped") {
                stoppedCount++;
            } else if (m?.status === "error") {
                errorCount++;
            }
        }

        const avgCpu = onlineCount > 0 ? (totalCpu / onlineCount).toFixed(1) : "0.0";
        const uptime = formatUptime(Date.now() - this.startedAt);

        const overviewLines = [
            `${BOLD}${THEME.accent}* ${this.nameMonitor}${RESET}   ` +
            `${THEME.green}● ONLINE: ${BOLD}${onlineCount}${RESET}   ` +
            `${THEME.yellow}● STOPPED: ${BOLD}${stoppedCount}${RESET}   ` +
            `${THEME.red}x ERROR: ${BOLD}${errorCount}${RESET}   ` +
            `${THEME.cyan}# MEMORY (MiB): ${BOLD}${totalRamMB.toFixed(1)} MiB${RESET}   ` +
            `${THEME.accent}≡ THREADS: ${BOLD}${totalThreads}${RESET}   ` +
            `${THEME.accent}~ AVG CPU: ${BOLD}${avgCpu}%${RESET}`,
            `${THEME.muted}IPC Socket:${RESET} ${THEME.text}${this.socketPath}${RESET}   ` +
            `${THEME.muted}Monitor Uptime:${RESET} ${THEME.text}${uptime}${RESET}`
        ];

        const availableDynamicRows = Math.max(6, termHeight - 11);
        const minLogRows = Math.max(4, Math.floor(availableDynamicRows * 0.35));
        const desiredWorkerRows = Math.max(3, this.workerNames.length);
        const workerContentRows = Math.min(desiredWorkerRows, Math.max(3, availableDynamicRows - minLogRows));
        const logContentRows = Math.max(3, availableDynamicRows - workerContentRows);

        const fixedColsWidth = 2 + 1 + 6 + 2 + 4 + 3 + 21 + 1 + 13 + 1 + 20 + 3 + 22;
        const nameColWidth = Math.max(14, innerWidth - fixedColsWidth);

        const COL = {
            name: nameColWidth,
            tid: 6,
            thr: 4,
            cpu: 21,
            hist: 13,
            mem: 20
        };

        const tableHeader =
            `${BOLD}${THEME.muted}` +
            `  ${padRight("WORKER", COL.name)} ` +
            `${padLeft("PID", COL.tid)}  ` +
            `${padLeft("THR", COL.thr)}   ` +
            `${padRight("CPU LOAD", COL.cpu)} ` +
            `${padRight("HISTORY", COL.hist)} ` +
            `${padLeft("MEMORY (MiB)", COL.mem)}   ` +
            `STATUS` +
            `${RESET}`;

        const tableSeparator = `${THEME.border}${"─".repeat(innerWidth)}${RESET}`;
        const tableLines = [tableHeader, tableSeparator];
        const tableRowBgs = ["", ""];

        if (this.workerNames.length === 0) {
            tableLines.push(`  ${THEME.muted}No registered workers. Waiting...${RESET}`);
            tableRowBgs.push("");
        } else {
            let startWorker = 0;
            if (this.selectedIndex >= workerContentRows) {
                startWorker = this.selectedIndex - workerContentRows + 1;
            }
            const visibleWorkers = this.workerNames.slice(startWorker, startWorker + workerContentRows);

            visibleWorkers.forEach((name, visibleIdx) => {
                const realIdx = startWorker + visibleIdx;
                const isSelected = realIdx === this.selectedIndex;
                const rowBg = isSelected ? THEME.rowSelectBg : "";
                const cursor = isSelected ? `${BOLD}${THEME.cyan}> ${RESET}` : "  ";
                const nameStyle = isSelected ? `${BOLD}${THEME.text}` : THEME.text;
                const m = this.metrics[name];

                if (m?.status === "stopped") {
                    const row =
                        `${cursor}${nameStyle}${padRight(`${name}`, COL.name)}${RESET} ` +
                        `${THEME.muted}${padLeft("-", COL.tid)}${RESET}  ` +
                        `${THEME.muted}${padLeft("-", COL.thr)}${RESET}   ` +
                        `${THEME.muted}${padRight("─".repeat(12) + "   0.0%", COL.cpu)}${RESET} ` +
                        `${THEME.muted}${padRight("·".repeat(11), COL.hist)}${RESET} ` +
                        `${THEME.muted}${padLeft("- MiB", COL.mem)}${RESET}   ` +
                        `${THEME.yellow}● STOPPED${RESET}`;
                    tableLines.push(row);
                    tableRowBgs.push(rowBg);
                    return;
                }

                if (!m || m.error || m.status === "error") {
                    const errMsg = m?.error ? m.error.slice(0, 18) : "Unavailable";
                    const row =
                        `${cursor}${nameStyle}${padRight(name, COL.name)}${RESET} ` +
                        `${THEME.muted}${padLeft("-", COL.tid)}${RESET}  ` +
                        `${THEME.muted}${padLeft("-", COL.thr)}${RESET}   ` +
                        `${THEME.muted}${padRight("─".repeat(12) + "   ERR", COL.cpu)}${RESET} ` +
                        `${THEME.muted}${padRight("·".repeat(11), COL.hist)}${RESET} ` +
                        `${THEME.muted}${padLeft("- MiB", COL.mem)}${RESET}   ` +
                        `${THEME.red}x ${errMsg}${RESET}`;
                    tableLines.push(row);
                    tableRowBgs.push(rowBg);
                    return;
                }

                const cpuVal = m.cpu?.utilizationPercent ?? 0;
                const bar = renderProgressBar(cpuVal, 12);
                const cpuText = padLeft(`${cpuVal.toFixed(1)}%`, 6);
                const cpuCell = `${bar} ${THEME.text}${cpuText}${RESET}`;

                const hist = this.cpuHistory.get(name) || [cpuVal];
                const sparkCell = padRight(renderSparkline(hist, 11), COL.hist);

                // const used = m.memory?.usedHeapMB ?? 0;
                const rss = m.memory?.rssMB ?? m.memory?.totalHeapMB ?? 0;
                const memCell = padLeft(`${THEME.text}${rss.toFixed(1)} MiB${RESET}`, COL.mem);
                const thrCount = m.threadsCount ?? 1;

                const rpcBadge = m?.noRPC ? '' : ` ${THEME.cyan}[RPC]${RESET}`;

                const row =
                    `${cursor}${nameStyle}${padRight(`${name}${rpcBadge}`, COL.name)}${RESET} ` +
                    `${THEME.cyan}${padLeft(String(m.threadId), COL.tid)}${RESET}  ` +
                    `${THEME.accent}${padLeft(String(thrCount), COL.thr)}${RESET}   ` +
                    `${cpuCell}   ` +
                    `${sparkCell} ` +
                    `${memCell}   ` +
                    `${THEME.green}● ONLINE${RESET}`;

                tableLines.push(row);
                tableRowBgs.push(rowBg);
            });
        }

        while (tableLines.length - 2 < workerContentRows) {
            tableLines.push("");
            tableRowBgs.push("");
        }

        const logLines = this.formatLogLines(innerWidth, logContentRows);

        const controls =
            ` ${keyBadge("Up/Dn", "Select")}  ` +
            `${keyBadge("Enter", "Logs")}  ` +
            `${keyBadge("C", "Invoke")}  ` +
            `${keyBadge("E", "Error")}  ` +
            `${keyBadge("M", "Methods")}  ` +
            `${keyBadge("R", "Restart")}  ` +
            `${keyBadge("W", "Reload All")}  ` +
            `${keyBadge("K", "Stop")}  ` +
            // `${keyBadge("D", "Delete")}  ` +
            `${keyBadge("L", "All Logs")}  ` +
            `${keyBadge("Q", "Quit")}`;

        const output = [
            ...drawBox("SYSTEM OVERVIEW", overviewLines, termWidth, THEME.borderActive),
            ...drawBox(`WORKER PROCESSES (${this.workerNames.length})`, tableLines, termWidth, THEME.border, tableRowBgs),
            controls,
            ...drawBox("ACTIVITY & RPC LOG", logLines, termWidth, THEME.border)
        ];

        const frame = CTRL.cursorHome + output.map((line) => line + CTRL.clearLineEnd).join("\n") + CTRL.clearLineEnd;
        process.stdout.write(frame);
    }

    exit(code = 0, err = null) {
        if (this.isExiting) return;
        this.isExiting = true;

        if (this.timer) clearInterval(this.timer);

        this.client.close();
        process.stdout.off("resize", this.onResize);
        process.stdin.off("keypress", this.onKeypress);

        if (process.stdin.isTTY) {
            process.stdin.setRawMode(false);
        }

        process.stdout.write(CTRL.cursorShow + CTRL.altScreenOff);

        if (err) {
            console.error(err);
        }

        process.exit(code);
    }
}

