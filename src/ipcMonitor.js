import readline from "node:readline";
import { WorkerIPCClient } from "./ipc.js";
import {
    App,
    Component,
    Page,
    PageManager,
    Column,
    Box,
    ANSI,
    CTRL,
    padLeft,
    padRight
} from "tiny-tui";

// --- Вспомогательные функции форматирования ---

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
        if (remaining.length > 0) lines.push(remaining);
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
            if (seenHeader && seenHeader.includes(trimmed)) continue;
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
    const pad = (n) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatUptime(ms) {
    const totalSec = Math.floor(ms / 1000);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(Math.floor(totalSec / 3600))}:${pad(Math.floor((totalSec % 3600) / 60))}:${pad(totalSec % 60)}`;
}

function renderProgressBar(percent, width = 12) {
    const clamped = Math.max(0, Math.min(100, percent));
    const filled = Math.round((clamped / 100) * width);
    const empty = width - filled;

    let color = ANSI.green;
    if (clamped >= 80) color = ANSI.red;
    else if (clamped >= 45) color = ANSI.yellow;

    return `${color("━".repeat(filled))}${ANSI.gray("─".repeat(empty))}`;
}

function renderSparkline(history, width = 11) {
    const blocks = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
    const slice = history.slice(-width);
    const padded = Array(Math.max(0, width - slice.length)).fill(0).concat(slice);

    return padded.map((val) => {
        const clamped = Math.max(0, Math.min(100, val));
        const idx = Math.min(blocks.length - 1, Math.floor((clamped / 100) * blocks.length));
        let color = ANSI.cyan;
        if (clamped >= 80) color = ANSI.red;
        else if (clamped >= 45) color = ANSI.yellow;
        return color(blocks[idx]);
    }).join("");
}

function formatLogs(logs, innerWidth, filterWorker = null) {
    const entries = filterWorker
        ? logs.filter((entry) => entry.worker === filterWorker)
        : logs;

    if (entries.length === 0) {
        const emptyText = filterWorker
            ? `No logs recorded for thread "${filterWorker}" yet...`
            : "Waiting for events and RPC responses...";
        return [ANSI.gray(emptyText)];
    }

    const rendered = [];
    const stackIndent = "    ";

    for (const entry of entries) {
        const workerBadge = `[${entry.worker}]`;
        const prefixWidth = entry.time.length + 1 + 1 + 1 + workerBadge.length + 1;
        const badgeColor = entry.worker === "system" ? ANSI.magenta : ANSI.cyan;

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
                    const textStyled = entry.isError ? ANSI.red(chunk) : chunk;
                    rendered.push(
                        `${ANSI.gray(entry.time)} ` +
                        `${entry.colorFn(entry.icon)} ` +
                        `${badgeColor(workerBadge)} ` +
                        `${textStyled}`
                    );
                } else {
                    const isStackFrame = chunk.startsWith("at ");
                    const lineStyled = isStackFrame
                        ? ANSI.gray(chunk)
                        : (entry.isError ? ANSI.yellow(chunk) : chunk);
                    rendered.push(`${stackIndent}${lineStyled}`);
                }
                lineCounter++;
            });
        }
    }
    return rendered;
}

// --- Страницы приложения ---

class DashboardPage extends Page {
    onKey(key) {
        const { monitor } = this.props;
        const { workerNames, selectedIndex } = monitor.state;
        const selectedName = workerNames[selectedIndex];

        if (key.name === "up" && workerNames.length > 0) {
            monitor.setState({
                selectedIndex: (selectedIndex - 1 + workerNames.length) % workerNames.length
            });
            return;
        }
        if (key.name === "down" && workerNames.length > 0) {
            monitor.setState({
                selectedIndex: (selectedIndex + 1) % workerNames.length
            });
            return;
        }
        if (key.name === "return" && selectedName) {
            monitor.openLogs(selectedName);
            return;
        }

        super.onKey(key);
    }

    renderWorkerTable(innerWidth, maxRows) {
        const { monitor } = this.props;
        const { workerNames, metrics, selectedIndex } = monitor.state;

        const fixedColsWidth = 2 + 1 + 6 + 2 + 4 + 3 + 21 + 1 + 13 + 1 + 20 + 3 + 22;
        const nameColWidth = Math.max(14, innerWidth - fixedColsWidth);

        const COL = { name: nameColWidth, tid: 6, thr: 4, cpu: 21, hist: 13, mem: 20 };

        const header = ANSI.bold.gray(
            `  ${padRight("WORKER", COL.name)} ` +
            `${padLeft("PID", COL.tid)}  ` +
            `${padLeft("THR", COL.thr)}   ` +
            `${padRight("CPU LOAD", COL.cpu)} ` +
            `${padRight("HISTORY", COL.hist)} ` +
            `${padLeft("MEMORY (MiB)", COL.mem)}   ` +
            `STATUS`
        );
        const separator = ANSI.gray("─".repeat(innerWidth));
        const lines = [header, separator];

        if (workerNames.length === 0) {
            lines.push(`  ${ANSI.gray("No registered workers. Waiting...")}`);
            return lines;
        }

        const visibleDataRows = Math.max(1, maxRows - 2);
        let startWorker = 0;
        if (selectedIndex >= visibleDataRows) {
            startWorker = selectedIndex - visibleDataRows + 1;
        }
        const visibleWorkers = workerNames.slice(startWorker, startWorker + visibleDataRows);

        visibleWorkers.forEach((name, visibleIdx) => {
            const realIdx = startWorker + visibleIdx;
            const isSelected = realIdx === selectedIndex;
            const cursor = isSelected ? ANSI.bold.cyan("> ") : "  ";
            const nameStyle = isSelected ? ANSI.bold : (s) => s;
            const m = metrics[name];

            let row;
            if (m?.status === "stopped") {
                row =
                    `${cursor}${nameStyle(padRight(name, COL.name))} ` +
                    `${ANSI.gray(padLeft("-", COL.tid))}  ` +
                    `${ANSI.gray(padLeft("-", COL.thr))}   ` +
                    `${ANSI.gray(padRight("─".repeat(12) + "   0.0%", COL.cpu))} ` +
                    `${ANSI.gray(padRight("·".repeat(11), COL.hist))} ` +
                    `${ANSI.gray(padLeft("- MiB", COL.mem))}   ` +
                    `${ANSI.yellow("● STOPPED")}`;
            } else if (!m || m.error || m.status === "error") {
                const errMsg = m?.error ? m.error.slice(0, 18) : "Unavailable";
                row =
                    `${cursor}${nameStyle(padRight(name, COL.name))} ` +
                    `${ANSI.gray(padLeft("-", COL.tid))}  ` +
                    `${ANSI.gray(padLeft("-", COL.thr))}   ` +
                    `${ANSI.gray(padRight("─".repeat(12) + "   ERR", COL.cpu))} ` +
                    `${ANSI.gray(padRight("·".repeat(11), COL.hist))} ` +
                    `${ANSI.gray(padLeft("- MiB", COL.mem))}   ` +
                    `${ANSI.red(`x ${errMsg}`)}`;
            } else {
                const cpuVal = m.cpu?.utilizationPercent ?? 0;
                const bar = renderProgressBar(cpuVal, 12);
                const cpuText = padLeft(`${cpuVal.toFixed(1)}%`, 6);
                const cpuCell = `${bar} ${cpuText}`;

                const hist = monitor.cpuHistory.get(name) || [cpuVal];
                const sparkCell = padRight(renderSparkline(hist, 11), COL.hist);

                const rss = m.memory?.rssMB ?? m.memory?.totalHeapMB ?? 0;
                const memCell = padLeft(`${rss.toFixed(1)} MiB`, COL.mem);
                const thrCount = m.threadsCount ?? 1;
                const rpcBadge = m?.noRPC ? "" : ` ${ANSI.cyan("[RPC]")}`;

                row =
                    `${cursor}${nameStyle(padRight(`${name}${rpcBadge}`, COL.name))} ` +
                    `${ANSI.cyan(padLeft(String(m.threadId), COL.tid))}  ` +
                    `${ANSI.magenta(padLeft(String(thrCount), COL.thr))}   ` +
                    `${cpuCell}   ` +
                    `${sparkCell} ` +
                    `${memCell}   ` +
                    `${ANSI.green("● ONLINE")}`;
            }

            lines.push(isSelected ? ANSI.bgGray(row) : row);
        });

        return lines;
    }

    render(width, height) {
        const { monitor } = this.props;
        const { workerNames, metrics, logs } = monitor.state;
        const innerWidth = Math.max(20, width - 4);

        let onlineCount = 0;
        let stoppedCount = 0;
        let errorCount = 0;
        let totalRamMB = 0;
        let totalThreads = 0;
        let totalCpu = 0;

        for (const name of workerNames) {
            const m = metrics[name];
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
        const uptime = formatUptime(Date.now() - monitor.startedAt);

        const overviewLines = [
            `${ANSI.bold.magenta(`* ${monitor.nameMonitor}`)}   ` +
            `${ANSI.green(`● ONLINE: ${ANSI.bold(onlineCount)}`)}   ` +
            `${ANSI.yellow(`● STOPPED: ${ANSI.bold(stoppedCount)}`)}   ` +
            `${ANSI.red(`x ERROR: ${ANSI.bold(errorCount)}`)}   ` +
            `${ANSI.cyan(`# MEMORY: ${ANSI.bold(`${totalRamMB.toFixed(1)} MiB`)}`)}   ` +
            `${ANSI.magenta(`≡ THREADS: ${ANSI.bold(totalThreads)}`)}   ` +
            `${ANSI.magenta(`~ AVG CPU: ${ANSI.bold(`${avgCpu}%`)}`)}`,
            `${ANSI.gray("IPC Socket:")} ${monitor.socketPath}   ` +
            `${ANSI.gray("Monitor Uptime:")} ${uptime}`
        ];

        const fixedHeight = 4 + 1;
        const dynamicHeight = Math.max(8, height - fixedHeight);
        const minLogHeight = Math.max(5, Math.floor(dynamicHeight * 0.35));
        const desiredWorkerHeight = Math.max(5, workerNames.length + 4);
        const workerBoxHeight = Math.min(desiredWorkerHeight, Math.max(5, dynamicHeight - minLogHeight));

        const workerLines = this.renderWorkerTable(innerWidth, workerBoxHeight - 2);
        const formattedLogs = formatLogs(logs, innerWidth, null);

        return new Column({
            width,
            height,
            children: [
                new Box({
                    title: ANSI.bold.blue("SYSTEM OVERVIEW"),
                    borderColor: ANSI.blue,
                    height: 4,
                    children: overviewLines
                }),
                new Box({
                    title: ANSI.bold.blue(`WORKER PROCESSES (${workerNames.length})`),
                    borderColor: ANSI.gray,
                    height: workerBoxHeight,
                    children: workerLines
                }),
                this.renderHotkeys("  "),
                new Box({
                    title: ANSI.bold.blue("ACTIVITY & RPC LOG"),
                    borderColor: ANSI.gray,
                    flex: 1,
                    scrollBottom: true,
                    children: formattedLogs
                })
            ]
        }).render(width, height);
    }
}

class FullscreenLogPage extends Page {
    constructor(props) {
        super(props);
        this.state = { scrollOffset: 0 };
    }

    resetScroll() {
        this.setState({ scrollOffset: 0 });
    }

    onKey(key) {
        if (key.name === "escape" || key.name === "return") {
            this.props.monitor.goToDashboard();
            return;
        }
        if (key.name === "up") {
            this.setState({ scrollOffset: this.state.scrollOffset + 1 });
            return;
        }
        if (key.name === "down") {
            this.setState({ scrollOffset: Math.max(0, this.state.scrollOffset - 1) });
            return;
        }
        super.onKey(key);
    }

    render(width, height) {
        const { monitor } = this.props;
        const { logs, logFilterWorker } = monitor.state;
        const innerWidth = Math.max(20, width - 4);
        const logBodyHeight = Math.max(5, height - 3);

        const allLines = formatLogs(logs, innerWidth, logFilterWorker);
        const maxOffset = Math.max(0, allLines.length - logBodyHeight);
        const offset = Math.min(this.state.scrollOffset, maxOffset);

        const endIdx = Math.max(0, allLines.length - offset);
        const startIdx = Math.max(0, endIdx - logBodyHeight);
        const visibleLines = allLines.slice(startIdx, endIdx);

        const scrollInfo = allLines.length > logBodyHeight
            ? ` (${startIdx + 1}-${endIdx} / ${allLines.length})`
            : ` (${allLines.length} lines)`;

        const boxTitle = logFilterWorker
            ? `WORKER LOGS > ${logFilterWorker}${scrollInfo}`
            : `FULLSCREEN ACTIVITY & RPC LOG${scrollInfo}`;

        return new Column({
            width,
            height,
            children: [
                new Box({
                    title: ANSI.bold.blue(boxTitle),
                    borderColor: ANSI.blue,
                    flex: 1,
                    children: visibleLines
                }),
                this.renderHotkeys("  ")
            ]
        }).render(width, height);
    }
}

class ErrorInspectPage extends Page {
    constructor(props) {
        super(props);
        this.state = { scrollOffset: 0 };
    }

    resetScroll() {
        this.setState({ scrollOffset: 0 });
    }

    onKey(key) {
        if (key.name === "escape" || key.name === "return") {
            this.props.monitor.goToDashboard();
            return;
        }
        if (key.name === "up") {
            this.setState({ scrollOffset: this.state.scrollOffset + 1 });
            return;
        }
        if (key.name === "down") {
            this.setState({ scrollOffset: Math.max(0, this.state.scrollOffset - 1) });
            return;
        }
        super.onKey(key);
    }

    render(width, height) {
        const { monitor } = this.props;
        const { workerNames, selectedIndex, metrics } = monitor.state;
        const selectedName = workerNames[selectedIndex] || "unknown";
        const m = metrics[selectedName] || {};
        const cleanedError = cleanErrorText(m.error, m.stack);

        const innerWidth = Math.max(20, width - 4);
        const bodyHeight = Math.max(6, height - 3);

        const rawLines = [
            `${ANSI.bold.red("Worker:")} ${selectedName}`,
            `${ANSI.bold.red("Status:")} ${ANSI.red(String(m.status || "error").toUpperCase())}`,
            ANSI.gray("─".repeat(innerWidth)),
            ...wrapText(cleanedError, innerWidth).map((l) =>
                l.trim().startsWith("at ") ? ANSI.gray(`  ${l.trim()}`) : ANSI.bold.red(l)
            )
        ];

        const maxOffset = Math.max(0, rawLines.length - bodyHeight);
        const offset = Math.min(this.state.scrollOffset, maxOffset);
        const visibleLines = rawLines.slice(offset, offset + bodyHeight);

        return new Column({
            width,
            height,
            children: [
                new Box({
                    title: ANSI.bold.red(`CRASH REPORT > ${selectedName}`),
                    borderColor: ANSI.red,
                    flex: 1,
                    children: visibleLines
                }),
                this.renderHotkeys("  ")
            ]
        }).render(width, height);
    }
}

// --- Главный компонент-контроллер ---

export class WorkerMonitorTUI extends Component {
    constructor(socketPath, nameMonitor = "WORKER-RPC") {
        super();
        this.nameMonitor = nameMonitor;
        this.socketPath = socketPath;
        this.client = new WorkerIPCClient(socketPath);

        this.cpuHistory = new Map();
        this.lastStatuses = new Map();
        this.lastErrorTexts = new Map();
        this.lastWorkerLogIds = {};
        this.startedAt = Date.now();

        this.timer = null;
        this.isBusy = false;
        this.isPrompting = false;
        this.reconnectPromise = null;
        this.lastConnectionError = null;
        this.app = null;

        this.state = {
            metrics: {},
            workerNames: [],
            selectedIndex: 0,
            logs: [],
            connected: false,
            logFilterWorker: null
        };

        this.dashboardPage = new DashboardPage({
            monitor: this,
            hotkeys: [
                { key: "enter", label: "Logs" },
                { key: "c", label: "Invoke", action: () => this.handleInvoke() },
                { key: "e", label: "Error", action: () => this.openErrorInspect() },
                { key: "m", label: "Methods", action: () => this.fetchMethods() },
                { key: "r", label: "Restart", action: () => this.restartSelected() },
                { key: "w", label: "Reload All", action: () => this.reloadAll() },
                { key: "k", label: "Stop", action: () => this.stopSelected() },
                { key: "l", label: "All Logs", action: () => this.openLogs(null) },
                { key: "space", label: "Refresh", action: () => this.forceRefresh() },
                { key: "q", label: "Quit", action: () => this.exit() }
            ]
        });

        this.logsPage = new FullscreenLogPage({
            monitor: this,
            hotkeys: [
                { key: "x", label: "Clear Logs", action: () => this.clearLogs() },
                { key: "l", label: "All Logs", action: () => this.openLogs(null) },
                { key: "esc", label: "Back", action: () => this.goToDashboard() },
                { key: "q", label: "Quit", action: () => this.exit() }
            ]
        });

        this.errorPage = new ErrorInspectPage({
            monitor: this,
            hotkeys: [
                { key: "r", label: "Restart", action: () => { this.goToDashboard(); this.restartSelected(); } },
                { key: "w", label: "Reload All", action: () => this.reloadAll() },
                { key: "e", label: "Back", action: () => this.goToDashboard() },
                { key: "q", label: "Quit", action: () => this.exit() }
            ]
        });

        this.pageManager = this.mount(
            new PageManager({
                initialPage: "dashboard",
                pages: {
                    dashboard: this.dashboardPage,
                    logs: this.logsPage,
                    error: this.errorPage
                }
            })
        );
    }

    get selectedWorker() {
        return this.state.workerNames[this.state.selectedIndex];
    }

    addLog(msg, colorFn = (s) => s, icon = "*", workerName = "system", timestamp = null, isError = false) {
        const time = formatDateTime(timestamp ? new Date(timestamp) : new Date());
        const nextLogs = [
            ...this.state.logs,
            { time, worker: workerName || "system", msg: String(msg), colorFn, icon, isError }
        ];
        if (nextLogs.length > 500) {
            nextLogs.splice(0, nextLogs.length - 500);
        }
        this.setState({ logs: nextLogs });
    }

    // --- Навигация по страницам ---

    goToDashboard() {
        this.setState({ logFilterWorker: null });
        this.pageManager.goTo("dashboard");
    }

    openLogs(workerName = null) {
        this.logsPage.resetScroll();
        this.setState({ logFilterWorker: workerName });
        this.pageManager.goTo("logs");
    }

    openErrorInspect() {
        const name = this.selectedWorker;
        if (!name) return;
        const m = this.state.metrics[name];
        if (m?.status !== "error" && !m?.error && !m?.stack) {
            this.addLog(`No error recorded for "${name}".`, ANSI.gray, "o", name);
            return;
        }
        this.errorPage.resetScroll();
        this.pageManager.goTo("error");
    }

    clearLogs() {
        const filter = this.state.logFilterWorker;
        const nextLogs = filter
            ? this.state.logs.filter((entry) => entry.worker !== filter)
            : [];
        this.logsPage.resetScroll();
        this.setState({ logs: nextLogs });
    }

    // --- IPC и управление воркерами ---

    async forceRefresh() {
        this.addLog("Force refreshing metrics...", ANSI.cyan, "~", "system");
        await this.refresh();
    }

    async restartSelected() {
        const name = this.selectedWorker;
        if (!name) return;
        this.addLog("Starting / restarting process...", ANSI.yellow, "~", name);
        try {
            await this.client.send("worker:restart", { name });
            this.addLog("Process is active.", ANSI.green, "+", name);
            await this.refresh();
        } catch (err) {
            this.addLog(`Failed to start: ${err.message}`, ANSI.red, "x", name, null, true);
        }
    }

    async reloadAll() {
        this.addLog("Reload all process...", ANSI.yellow, "~", "system");
        try {
            await this.client.send("worker:reload_all_worker", {});
            this.addLog("Reloaded all is active.", ANSI.green, "+", "system");
            await this.refresh();
        } catch (err) {
            this.addLog(`Failed to reload all: ${err.message}`, ANSI.red, "x", "system", null, true);
        }
    }

    async stopSelected() {
        const name = this.selectedWorker;
        if (!name) return;
        this.addLog("Stopping process...", ANSI.yellow, "-", name);
        try {
            await this.client.send("worker:stop", { name });
            this.addLog("Process stopped.", ANSI.yellow, "-", name);
            await this.refresh();
        } catch (err) {
            this.addLog(`Failed to stop: ${err.message}`, ANSI.red, "x", name, null, true);
        }
    }

    async fetchMethods() {
        const name = this.selectedWorker;
        if (!name) return;
        try {
            const methods = await this.client.send("worker:methods", { name });
            const list = methods.length > 0 ? methods.join(", ") : "no methods registered";
            this.addLog(`Methods: ${list}`, ANSI.cyan, "f", name);
        } catch (err) {
            this.addLog(`Failed to fetch methods: ${err.message}`, ANSI.red, "x", name, null, true);
        }
    }

    async handleInvoke() {
        const name = this.selectedWorker;
        if (!name) return;
        const m = this.state.metrics[name];
        if (m?.status !== "online") {
            this.addLog(`Process is not online (${m?.status ?? "unknown"}). Start it first [R].`, ANSI.yellow, "!", name);
            return;
        }
        await this.promptCallMethod(name);
    }

    async promptCallMethod(workerName) {
        if (!this.app) return;
        this.isPrompting = true;

        process.stdin.off("keypress", this.app.onKeypress);
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        process.stdout.write(CTRL.clearScreen + CTRL.cursorShow);

        let availableMethods = [];
        try {
            availableMethods = await this.client.send("worker:methods", { name: workerName }, 2000);
        } catch {}

        const width = Math.max(60, (process.stdout.columns || 90) - 3);
        const headerBox = new Box({
            title: ANSI.bold.blue(`RPC INVOKE > ${workerName}`),
            borderColor: ANSI.blue,
            width,
            children: [
                `${ANSI.gray("Available methods:")} ${ANSI.cyan(availableMethods.length ? availableMethods.join(", ") : "none")}`,
                `${ANSI.gray("Hint:")} Leave method name empty and press Enter to return to monitor.`
            ]
        }).render(width);

        console.log(headerBox.join("\n") + "\n");

        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

        try {
            const method = (await ask(`  ${ANSI.magenta(">")} ${ANSI.bold("Method name:")} `)).trim();
            if (!method) {
                this.addLog("RPC call cancelled.", ANSI.gray, "o", workerName);
                return;
            }

            const rawParams = (await ask(`  ${ANSI.magenta(">")} ${ANSI.bold("JSON params (Enter = {}):")} `)).trim();
            let params = {};

            if (rawParams) {
                try {
                    params = JSON.parse(rawParams);
                } catch (parseErr) {
                    this.addLog(`Invalid JSON: ${parseErr.message}`, ANSI.red, "x", workerName, null, true);
                    return;
                }
            }

            this.addLog(`Calling ${method}(${JSON.stringify(params)})...`, ANSI.cyan, ">", workerName);
            const t0 = performance.now();
            const result = await this.client.send("worker:call", {
                name: workerName,
                method,
                params,
                timeout: 10000
            }, 11000);
            const elapsed = (performance.now() - t0).toFixed(1);

            const formatted = typeof result === "object" ? JSON.stringify(result) : String(result);
            this.addLog(`Response ${method} (${elapsed}ms) -> ${formatted}`, ANSI.green, "+", workerName);
        } catch (err) {
            const detailedErr = cleanErrorText(err.message, err.stack);
            this.addLog(`RPC error in ${workerName}: ${detailedErr}`, ANSI.red, "x", workerName, null, true);
        } finally {
            rl.close();
            if (process.stdin.isTTY) process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.on("keypress", this.app.onKeypress);
            process.stdout.write(CTRL.clearScreen + CTRL.cursorHide);
            this.isPrompting = false;
            this.app.render();
        }
    }

    // --- Подключение и опрос сокета ---

    async waitForServer() {
        while (!this.app?.isExiting) {
            try {
                await this.client.connect();
                this.lastConnectionError = null;
                this.setState({ connected: true });
                this.addLog(`Connected to IPC socket (${this.socketPath})`, ANSI.green, "+", "system");
                this.watchConnection();
                return true;
            } catch (err) {
                this.client.close();
                if (this.lastConnectionError !== err.message) {
                    this.lastConnectionError = err.message;
                    this.setState({ connected: false, workerNames: [], metrics: {} });
                    this.addLog(`Waiting for IPC server: ${err.message}`, ANSI.yellow, "~", "system");
                }
                await new Promise((resolve) => setTimeout(resolve, 1000));
            }
        }
        return false;
    }

    watchConnection() {
        const socket = this.client.socket;
        if (!socket) return;

        socket.once("close", () => {
            if (this.app?.isExiting) return;

            this.setState({ connected: false, workerNames: [], metrics: {} });
            this.addLog("IPC server disconnected. Waiting for reconnection...", ANSI.yellow, "!", "system");

            if (!this.reconnectPromise) {
                this.reconnectPromise = (async () => {
                    try {
                        const connected = await this.waitForServer();
                        if (connected) {
                            this.addLog("IPC connection restored.", ANSI.green, "+", "system");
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
                this.addLog(
                    entry.msg,
                    isErr ? ANSI.red : (s) => s,
                    isErr ? "!" : "|",
                    entry.worker,
                    entry.timestamp,
                    isErr
                );
            }
        } catch {}
    }

    async refresh() {
        if (!this.state.connected || this.isBusy || this.isPrompting) return;
        this.isBusy = true;

        try {
            const [metricsData] = await Promise.all([
                this.client.send("metrics:all", {}, 2500),
                this.pollWorkerLogs()
            ]);

            const workerNames = Object.keys(metricsData);

            for (const name of workerNames) {
                const m = metricsData[name];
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
                    this.addLog(`Crashed: ${normalizedError}`, ANSI.red, "x", name, null, true);
                }

                this.lastStatuses.set(name, m?.status);
                this.lastErrorTexts.set(name, normalizedError);
            }

            const selectedIndex = this.state.selectedIndex >= workerNames.length
                ? Math.max(0, workerNames.length - 1)
                : this.state.selectedIndex;

            this.setState({ metrics: metricsData, workerNames, selectedIndex });
        } catch (err) {
            this.addLog(`Failed to poll metrics: ${err.message}`, ANSI.red, "!", "system", null, true);
        } finally {
            this.isBusy = false;
        }
    }

    // --- Жизненный цикл приложения ---

    handleKey(key) {
        if (this.isPrompting) return;
        super.handleKey(key);
    }

    render(width, height) {
        if (this.isPrompting) return [];
        return this.pageManager.render(width, height);
    }

    async start() {
        this.app = new App(this);
        this.app.start();

        this.addLog(`Waiting for IPC server (${this.socketPath})...`, ANSI.yellow, "~", "system");

        const connected = await this.waitForServer();
        if (!connected || this.app.isExiting) return;

        await this.refresh();
        this.timer = setInterval(() => this.refresh(), 1000);
    }

    exit(code = 0) {
        if (this.timer) clearInterval(this.timer);
        this.client.close();
        if (this.app) {
            this.app.exit(code);
        } else {
            process.exit(code);
        }
    }
}
