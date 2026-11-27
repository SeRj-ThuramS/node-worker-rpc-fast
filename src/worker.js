import { fork, spawn, execFile } from "node:child_process";
import { packBuffersForIPC, unpackBuffersFromIPC, cleanupShmIds } from "./transfer.js";
import { deserializeError } from "./utils.js";
import fs from "node:fs";
import os from "node:os";

const CPU_CORES = Math.max(1, os.cpus().length);

const MAX_WORKER_LOGS = 300;
const CLOCK_TICKS_PER_SEC = 100;

function resolveNoRPC(opts) {
    if (!opts || typeof opts !== "object") return false;
    if (opts.rpc === false || opts.RPC === false) return true;
    for (const [key, val] of Object.entries(opts)) {
        if (key.toLowerCase() === "norpc") {
            return Boolean(val);
        }
    }
    return false;
}

function resolveCpuMask(cpu) {
    if (cpu === null || cpu === undefined || cpu === "") {
        return `0-${CPU_CORES - 1}`;
    }
    if (Array.isArray(cpu)) {
        return cpu.join(",");
    }
    return String(cpu);
}

function readProcMetrics(pid) {
    let rssBytes = 0;
    let threadsCount = 1;
    let totalCpuTicks = 0;

    try {
        const smaps = fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
        const pssMatch = smaps.match(/^Pss:\s+(\d+)\s+kB$/m);
        if (pssMatch) {
            rssBytes = Number(pssMatch[1]) * 1024;
        }
    } catch {}

    try {
        const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
        if (rssBytes === 0) {
            const rssMatch = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
            if (rssMatch) {
                rssBytes = Number(rssMatch[1]) * 1024;
            }
        }
        const threadsMatch = status.match(/^Threads:\s+(\d+)$/m);
        if (threadsMatch) {
            threadsCount = Number(threadsMatch[1]);
        }
    } catch {}

    try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const rparenIdx = stat.lastIndexOf(")");
        if (rparenIdx !== -1) {
            const fields = stat.slice(rparenIdx + 2).split(" ");
            const utime = Number(fields[11]) || 0;
            const stime = Number(fields[12]) || 0;
            totalCpuTicks = utime + stime;
        }
    } catch {}

    return { rssBytes, threadsCount, totalCpuTicks };
}

const WorkerConfigDefault = {
    name: "",
    file: "",
    noRPC: false,
    cwd: process.cwd(),
    env: {},
    execArgv: [],
    execPath: "",
    args: [],
    cpu: null,
    stopTimeout: 3000,
    stopSignal: "SIGTERM",
    workerData: {},
    logRules: [],
};

export const defineWorkerConfig = (config = WorkerConfigDefault) => ({
    ...WorkerConfigDefault,
    ...config
});

export class Worker {
    constructor(opts = defineWorkerConfig()) {
        const merged = defineWorkerConfig(opts);
        merged.noRPC = resolveNoRPC(merged);
        this.opts = merged;

        this.thread = null;
        this.pending = new Map();
        this.activeShmIds = new Set();
        this.seq = 0;
        this.onExitCallback = null;
        this.lastError = null;
        this.lastErrorStack = null;
        this.isExplicitlyStopped = false;

        this.lastProcTicks = null;
        this.lastProcHrTime = null;

        // this.logs = [];
        // this.logSeq = 0;
        this.onLogCallback = null;


        this.stdoutBuffer = "";
        this.stderrBufferLine = "";
    }

    get threadId() {
        return this.thread && this.thread.pid ? this.thread.pid : -1;
    }

    appendLog(level, rawLine) {
        let text = String(rawLine).replace(/\r$/, "");
        if (!text) return;

        let currentLevel = level;

        if (Array.isArray(this.opts.logRules)) {
            for (const ruleFn of this.opts.logRules) {
                if (typeof ruleFn !== "function") continue;

                const result = ruleFn({ level: currentLevel, msg: text });

                // Фильтрация: отбрасываем строку
                if (result === null || result === false) return;

                if (typeof result === "string") {
                    text = result;
                } else if (result && typeof result === "object") {
                    if (result.msg !== undefined) text = String(result.msg);
                    if (result.level !== undefined) currentLevel = result.level;
                }
            }
        }

        if (!text) return;

        if (typeof this.onLogCallback === "function") {
            this.onLogCallback({
                level: currentLevel,
                worker: this.opts.name,
                msg: text
            });
        }
    }

    flushStreamBuffers() {
        if (this.stdoutBuffer.trim()) {
            this.appendLog("info", this.stdoutBuffer);
            this.stdoutBuffer = "";
        }
        if (this.stderrBufferLine.trim()) {
            this.appendLog("error", this.stderrBufferLine);
            this.stderrBufferLine = "";
        }
    }

    start(managerHandleRPC, onLogCallback = null) {
        if (this.thread) return Promise.resolve(false);

        this.onLogCallback = onLogCallback;

        this.lastProcTicks = null;
        this.lastProcHrTime = null;

        this.lastError = null;
        this.lastErrorStack = null;
        this.isExplicitlyStopped = false;
        this.stdoutBuffer = "";
        this.stderrBufferLine = "";

        return new Promise((resolve, reject) => {
            try {
                const { name, file, noRPC, cwd, env, execArgv, execPath, args, cpu, workerData } = this.opts || {};

                const isNodeScript = /\.(js|mjs|cjs|ts)$/i.test(file);
                const resolvedArgs = Array.isArray(args) ? args : [];
                const resolvedExecArgv = (Array.isArray(execArgv) && execArgv.length > 0)
                    ? execArgv
                    : process.execArgv;

                const resolvedCpuMask = resolveCpuMask(cpu);
                const canPinCpu = process.platform === "linux" && CPU_CORES > 1;

                const sharedEnv = {
                    ...process.env,
                    ...(env || {}),
                    THREADS_RPC_WORKER_NAME: name,
                    THREADS_RPC_WORKER_DATA: JSON.stringify(workerData)
                };

                if (noRPC) {
                    const binPath = execPath || file;
                    const finalCmd = canPinCpu ? "taskset" : binPath;
                    const finalArgs = canPinCpu
                        ? ["-c", resolvedCpuMask, binPath, ...resolvedArgs]
                        : resolvedArgs;

                    this.thread = spawn(finalCmd, finalArgs, {
                        cwd: cwd || process.cwd(),
                        env: sharedEnv,
                        stdio: ["ignore", "pipe", "pipe"]
                    });
                } else {
                    const resolvedExecPath = execPath || (!isNodeScript ? file : undefined);
                    const resolvedScript = resolvedExecPath ? "" : file;

                    this.thread = fork(resolvedScript, resolvedArgs, {
                        cwd: cwd || process.cwd(),
                        ...(resolvedExecPath ? { execPath: resolvedExecPath } : {}),
                        env: sharedEnv,
                        execArgv: resolvedExecPath ? [] : resolvedExecArgv,
                        serialization: "advanced",
                        stdio: ["ignore", "pipe", "pipe", "ipc"]
                    });
                }

                if (this.thread.stdout) {
                    this.thread.stdout.on("data", (chunk) => {
                        this.stdoutBuffer += chunk.toString("utf8");
                        let boundary;
                        while ((boundary = this.stdoutBuffer.indexOf("\n")) !== -1) {
                            const line = this.stdoutBuffer.slice(0, boundary);
                            this.stdoutBuffer = this.stdoutBuffer.slice(boundary + 1);
                            this.appendLog("info", line);
                        }
                    });
                }

                let stderrBuffer = "";
                if (this.thread.stderr) {
                    this.thread.stderr.on("data", (chunk) => {
                        const text = chunk.toString("utf8");
                        stderrBuffer += text;
                        if (stderrBuffer.length > 8192) {
                            stderrBuffer = stderrBuffer.slice(-8192);
                        }

                        this.stderrBufferLine += text;
                        let boundary;
                        while ((boundary = this.stderrBufferLine.indexOf("\n")) !== -1) {
                            const line = this.stderrBufferLine.slice(0, boundary);
                            this.stderrBufferLine = this.stderrBufferLine.slice(boundary + 1);
                            this.appendLog("error", line);
                        }
                    });
                }

                const onSpawn = () => {
                    this.thread.off("error", onInitError);

                    if (!noRPC && canPinCpu && this.thread.pid) {
                        execFile("taskset", ["-pc", resolvedCpuMask, String(this.thread.pid)], (err) => {
                            if (err) {
                                this.appendLog("error", `Failed to pin CPU (${resolvedCpuMask}): ${err.message}`);
                            }
                        });
                    }

                    resolve(true);
                };

                const onInitError = (err) => {
                    this.thread.off("spawn", onSpawn);
                    this.lastError = `${err.name}: ${err.message}`;
                    this.lastErrorStack = err.stack ?? null;
                    this.thread = null;
                    reject(new Error(this.lastError));
                };

                this.thread.once("spawn", onSpawn);
                this.thread.once("error", onInitError);

                if (!noRPC) {
                    this.thread.on("message", (msg) => {
                        if (!msg || typeof msg !== "object" || !msg.rpc) return;

                        if (msg.reply) {
                            const pending = this.pending.get(msg.id);
                            if (!pending) return;

                            if (pending.timer) clearTimeout(pending.timer);
                            this.pending.delete(msg.id);

                            if (msg.error) {
                                pending.reject(deserializeError(msg.error));
                            } else if (pending.rawResult) {
                                pending.resolve(msg.data);
                            } else {
                                try {
                                    const unpacked = unpackBuffersFromIPC(msg.data, true);
                                    pending.resolve(unpacked);
                                } catch (unpackErr) {
                                    pending.reject(unpackErr);
                                }
                            }
                            return;
                        }

                        if (!msg.reply) {
                            if (msg.method === "__worker_call") {
                                managerHandleRPC(this, msg, true);
                                return;
                            }

                            try {
                                const unpackedParams = unpackBuffersFromIPC(msg.params, true);
                                managerHandleRPC(this, { ...msg, params: unpackedParams }, false);
                            } catch {
                                managerHandleRPC(this, msg, false);
                            }
                        }
                    });
                }

                this.thread.on("error", (err) => {
                    this.lastError = `${err.name}: ${err.message}`;
                    this.lastErrorStack = err.stack ?? null;
                });

                this.thread.on("exit", (code, signal) => {
                    this.flushStreamBuffers();
                    this.thread = null;
                    this.cleanupPending("Worker process exited");
                    cleanupShmIds(this.activeShmIds);
                    this.activeShmIds.clear();

                    if (!this.isExplicitlyStopped && code !== 0 && !this.lastError) {
                        const reason = signal ? `signal ${signal}` : `code ${code}`;
                        this.lastError = stderrBuffer.trim()
                            ? stderrBuffer.trim().split("\n").slice(-5).join("\n")
                            : `Worker process exited unexpectedly with ${reason}`;
                        this.lastErrorStack = stderrBuffer.trim() || null;
                    }

                    if (typeof this.onExitCallback === "function") {
                        this.onExitCallback(this.opts.name, code ?? -1);
                    }
                });

            } catch (initError) {
                this.lastError = initError.message;
                reject(initError);
            }
        });
    }

    async stop(gracefulTimeoutMs = null) {
        this.isExplicitlyStopped = true;
        this.lastError = null;
        this.lastErrorStack = null;

        if (!this.thread) return false;

        const child = this.thread;
        this.thread = null;
        this.cleanupPending("Worker process was explicitly stopped");

        const timeoutMs = typeof gracefulTimeoutMs === "number"
            ? gracefulTimeoutMs
            : (typeof this.opts?.stopTimeout === "number" ? this.opts.stopTimeout : 3000);
        const signal = this.opts?.stopSignal || "SIGTERM";

        const killChild = (sig) => {
            try {
                if (process.platform !== "win32" && child.pid) {
                    process.kill(-child.pid, sig);
                } else {
                    child.kill(sig);
                }
            } catch {
                try { child.kill(sig); } catch {}
            }
        };

        await new Promise((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) {
                this.flushStreamBuffers();
                cleanupShmIds(this.activeShmIds);
                this.activeShmIds.clear();
                return resolve();
            }

            let forceKillTimer = null;
            let hardExitTimer = null;
            let settled = false;

            const finish = () => {
                if (settled) return;
                settled = true;
                if (forceKillTimer) clearTimeout(forceKillTimer);
                if (hardExitTimer) clearTimeout(hardExitTimer);
                this.flushStreamBuffers();
                cleanupShmIds(this.activeShmIds);
                this.activeShmIds.clear();
                resolve();
            };

            child.once("exit", finish);

            try {
                if (timeoutMs <= 0) {
                    killChild("SIGKILL");
                    hardExitTimer = setTimeout(finish, 300);
                } else {
                    killChild(signal);
                    forceKillTimer = setTimeout(() => {
                        if (child.exitCode === null && child.signalCode === null) {
                            killChild("SIGKILL");
                        }
                        hardExitTimer = setTimeout(finish, 300);
                    }, timeoutMs);
                }
            } catch {
                finish();
            }
        });

        return true;
    }

    cleanupPending(reason) {
        for (const pending of this.pending.values()) {
            if (pending.timer) clearTimeout(pending.timer);
            pending.reject(new Error(reason));
        }
        this.pending.clear();
    }

    call(method, params = {}, timeout = 10000, forwardOpts = null) {
        if (!this.thread) {
            return Promise.reject(
                new Error(`Worker "${this.opts.name}" is not running`)
            );
        }

        if (this.opts.noRPC) {
            if (method === "__init") {
                return Promise.resolve({ ready: true });
            }
            if (method === "__list_methods") {
                return Promise.resolve([]);
            }

            this.appendLog("info", `Ignored RPC call "${method}" (noRPC mode)`);
            return Promise.resolve(null);
        }

        if (!this.thread.connected) {
            return Promise.reject(
                new Error(`Worker "${this.opts.name}" is not running`)
            );
        }

        const id = (this.seq = (this.seq + 1) >>> 0);
        const rawParams = Boolean(forwardOpts?.rawParams);
        const rawResult = Boolean(forwardOpts?.rawResult);

        return new Promise((resolve, reject) => {
            let timer = null;

            if (typeof timeout === "number" && !isNaN(timeout) && timeout > 0) {
                timer = setTimeout(() => {
                    if (this.pending.has(id)) {
                        this.pending.delete(id);
                        reject(
                            new Error(`RPC timeout (${method}) after ${timeout}ms`)
                        );
                    }
                }, timeout);
            }

            this.pending.set(id, {
                resolve,
                reject,
                timer,
                rawResult
            });

            try {
                if (rawParams) {
                    this.thread.send({ rpc: true, id, method, params });
                } else {
                    const { payload, shmIds } = packBuffersForIPC(params);
                    for (const shmId of shmIds) {
                        this.activeShmIds.add(shmId);
                    }
                    this.thread.send({ rpc: true, id, method, params: payload });
                }
            } catch (err) {
                if (timer) clearTimeout(timer);
                this.pending.delete(id);
                reject(err);
            }
        });
    }

    async getMetrics(timeout = 1000) {
        if (!this.thread || !this.thread.pid) {
            throw new Error(`Worker "${this.opts.name}" is not running`);
        }

        const pid = this.thread.pid;
        const { rssBytes, threadsCount, totalCpuTicks } = readProcMetrics(pid);
        const currentHr = process.hrtime.bigint();

        let utilizationPercent = 0;
        let singleCorePercent = 0;
        let activeMs = 0;
        let elapsedMs = 0;

        if (this.lastProcTicks !== null && this.lastProcHrTime !== null) {
            elapsedMs = Number(currentHr - this.lastProcHrTime) / 1e6;
            const deltaTicks = Math.max(0, totalCpuTicks - this.lastProcTicks);
            activeMs = (deltaTicks / CLOCK_TICKS_PER_SEC) * 1000;

            if (elapsedMs > 0) {
                const rawSingleCore = (activeMs / elapsedMs) * 100;
                singleCorePercent = Number(Math.max(0, rawSingleCore).toFixed(1));

                const rawTotalSystem = rawSingleCore / CPU_CORES;
                utilizationPercent = Number(Math.min(100, Math.max(0, rawTotalSystem)).toFixed(1));
            }
        }

        this.lastProcTicks = totalCpuTicks;
        this.lastProcHrTime = currentHr;

        const rssMB = Number((rssBytes / 1024 / 1024).toFixed(1));

        let heapStats = {
            usedHeapSize: 0,
            totalHeapSize: 0,
            heapSizeLimit: 0,
            externalMemory: 0,
            usedHeapMB: 0,
            totalHeapMB: rssMB
        };

        if (!this.opts.noRPC && this.thread.connected) {
            try {
                const v8Metrics = await this.call("__metrics", {}, Math.min(timeout, 300));
                if (v8Metrics && v8Metrics.memory) {
                    heapStats = {
                        usedHeapSize: v8Metrics.memory.usedHeapSize ?? 0,
                        totalHeapSize: v8Metrics.memory.totalHeapSize ?? 0,
                        heapSizeLimit: v8Metrics.memory.heapSizeLimit ?? 0,
                        externalMemory: v8Metrics.memory.externalMemory ?? 0,
                        usedHeapMB: v8Metrics.memory.usedHeapMB ?? 0,
                        totalHeapMB: v8Metrics.memory.totalHeapMB ?? rssMB
                    };
                }
            } catch {}
        }

        return {
            threadId: pid,
            threadsCount,
            noRPC: this.opts.noRPC,
            timestamp: Date.now(),
            memory: {
                ...heapStats,
                rss: rssBytes,
                rssMB
            },
            cpu: {
                cores: CPU_CORES,
                utilizationPercent,
                totalUtilizationPercent: utilizationPercent,
                singleCorePercent,
                activeMs: Number(activeMs.toFixed(2)),
                idleMs: Number(Math.max(0, elapsedMs - activeMs).toFixed(2))
            }
        };
    }

    onExit(callback) {
        this.onExitCallback = callback;
    }
}
