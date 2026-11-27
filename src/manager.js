import { Worker, defineWorkerConfig } from "./worker.js";
import { QueryConstructor } from "./runtime/runtime.js";
import { packBuffersForIPC } from "./transfer.js";
import { safeSerializeError } from "./utils.js";
import fs from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";

const INSTANCE_KEY = Symbol.for("worker-rpc.InstanceManager");

const MAX_MANAGER_LOGS = 2000;
const MAX_PER_WORKER_LOGS = 300;

export class WorkerManager {
    constructor() {
        if (globalThis[INSTANCE_KEY]) {
            return globalThis[INSTANCE_KEY];
        }

        this.workersConfigPath = null;

        this.workers = new Map();
        this.handlers = new Map();
        this.startingLocks = new Map();

        this.logs = [];
        this.logsByWorker = new Map();
        this.logSeq = 0;

        this.handle("__fatal_error", (params, worker) => {
            worker.lastError = params?.message || "Fatal worker error";
            worker.lastErrorStack = params?.stack || null;
            return { received: true };
        });

        this.handle("__worker_call", async (params) => {
            const { target, method, params: innerParams } = params;
            const worker = this.workers.get(target);
            if (!worker) {
                throw new Error(`Worker process "${target}" not found`);
            }
            return await worker.call(method, innerParams, 10000, {
                rawParams: true,
                rawResult: true
            });
        });

        this.callWorker = new QueryConstructor((path, params) => {
            const firstDotIndex = path.indexOf(".");
            let targetWorker = path;
            let methodPath = "";

            if (firstDotIndex !== -1) {
                targetWorker = path.slice(0, firstDotIndex);
                methodPath = path.slice(firstDotIndex + 1);
            }

            return this.#call(targetWorker, methodPath, params);
        });

        globalThis[INSTANCE_KEY] = this;
    }

    recordLog({ level, worker, msg }) {
        this.logSeq += 1;
        const entry = {
            id: this.logSeq,
            timestamp: Date.now(),
            level,
            worker,
            msg
        };

        // 1. В общую хронологическую ленту
        this.logs.push(entry);
        if (this.logs.length > MAX_MANAGER_LOGS) {
            this.logs.shift();
        }

        // 2. В персональный буфер воркера (переживает unregister и reload)
        let wLogs = this.logsByWorker.get(worker);
        if (!wLogs) {
            wLogs = [];
            this.logsByWorker.set(worker, wLogs);
        }
        wLogs.push(entry);
        if (wLogs.length > MAX_PER_WORKER_LOGS) {
            wLogs.shift();
        }
    }

    getLogs(name, sinceId = 0) {
        const wLogs = this.logsByWorker.get(name) || [];
        return wLogs.filter((entry) => entry.id > sinceId);
    }

    getAllLogs(sinceIds = {}) {
        const result = {};
        for (const [name, wLogs] of this.logsByWorker.entries()) {
            const lastId = Number(sinceIds?.[name] ?? 0);
            result[name] = wLogs.filter((entry) => entry.id > lastId);
        }
        return result;
    }

    getUnifiedLogs(sinceId = 0) {
        return this.logs.filter((entry) => entry.id > sinceId);
    }

    clearLogs(name = null) {
        if (name) {
            this.logsByWorker.delete(name);
            this.logs = this.logs.filter((entry) => entry.worker !== name);
        } else {
            this.logs = [];
            this.logsByWorker.clear();
        }
    }

    async register(opts = defineWorkerConfig()) {
        const config = defineWorkerConfig(opts);

        if (config.name.length > 0 && this.workers.has(config.name)) {
            throw new Error(`Worker process "${config.name}" already exists`);
        }

        const worker = new Worker(config);

        this.workers.set(worker.opts.name, worker);

        try {
            await this.start(worker.opts.name);
        } catch (err) {
            const savedError = worker.lastError || err.message;
            const savedStack = worker.lastErrorStack;
            await worker.stop();
            worker.lastError = savedError;
            worker.lastErrorStack = savedStack;
            throw new Error(`Worker "${worker.opts.name}" failed to initialize runtime: ${savedError}`);
        }

        return worker;
    }

    async start(name) {
        const worker = this.workers.get(name);
        if (!worker) {
            throw new Error(`Worker process "${name}" not found`);
        }

        if (worker.thread) {
            return false;
        }

        if (this.startingLocks.has(name)) {
            return this.startingLocks.get(name);
        }

        const startPromise = (async () => {
            await worker.start(
                (w, msg, isForward) => this.#handleRPC(w, msg, isForward),
                (logEntry) => this.recordLog(logEntry)
            );

            try {
                await worker.call("__init", {}, 5000);
                worker.methods = await worker.call("__list_methods", {}, 5000);
                return true;
            } catch (err) {
                const savedError = worker.lastError || err.message;
                const savedStack = worker.lastErrorStack;
                await worker.stop();
                worker.lastError = savedError;
                worker.lastErrorStack = savedStack;
                throw new Error(savedError);
            } finally {
                this.startingLocks.delete(name);
            }
        })();

        this.startingLocks.set(name, startPromise);
        return startPromise;
    }

    async stop(name) {
        const worker = this.workers.get(name);
        if (!worker) {
            return false;
        }
        return await worker.stop();
    }

    async restart(name) {
        const worker = this.workers.get(name);
        if (!worker) {
            throw new Error(`Worker process "${name}" not found`);
        }

        if (worker.thread) {
            await worker.stop();
        }

        return await this.start(name);
    }

    async listMethodWorker(name) {
        const worker = this.workers.get(name);
        if (!worker) {
            throw new Error(`Worker process "${name}" not found`);
        }

        try {
            if (worker.opts.noRPC) {
                return [];
            }

            return await worker.call("__list_methods", {}, 5000);
        } catch (err) {
            throw new Error(`Failed to list methods for worker "${name}": ${err.message}`);
        }
    }

    // getLogs(name, sinceId = 0) {
    //     const worker = this.workers.get(name);
    //     if (!worker) {
    //         throw new Error(`Worker process "${name}" not found`);
    //     }
    //     return worker.getLogs(sinceId);
    // }
    //
    // getAllLogs(sinceIds = {}) {
    //     const result = {};
    //     for (const [name, worker] of this.workers.entries()) {
    //         const lastId = Number(sinceIds?.[name] ?? 0);
    //         result[name] = worker.getLogs(lastId);
    //     }
    //     return result;
    // }

    async getMetrics(name, timeout = 3000) {
        const worker = this.workers.get(name);
        if (!worker) {
            throw new Error(`Worker process "${name}" not found`);
        }
        if (!worker.thread) {
            if (worker.lastError) {
                return { status: "error", error: worker.lastError, stack: worker.lastErrorStack };
            }
            return { status: "stopped" };
        }
        const metrics = await worker.getMetrics(timeout);
        return { status: "online", ...metrics };
    }

    async getAllMetrics(timeout = 3000) {
        const entries = Array.from(this.workers.entries());

        const results = await Promise.allSettled(
            entries.map(async ([name, worker]) => {
                if (!worker.thread) {
                    if (worker.lastError) {
                        return [name, { status: "error", error: worker.lastError, stack: worker.lastErrorStack }];
                    }
                    return [name, { status: "stopped" }];
                }
                const metrics = await worker.getMetrics(timeout);
                return [name, { status: "online", ...metrics }];
            })
        );

        const summary = {};
        for (let i = 0; i < results.length; i++) {
            const name = entries[i][0];
            const res = results[i];
            if (res.status === "fulfilled") {
                summary[name] = res.value[1];
            } else {
                summary[name] = {
                    status: "error",
                    error: res.reason?.message ?? "Failed to collect metrics"
                };
            }
        }
        return summary;
    }

    handle(method, callback) {
        this.handlers.set(method, callback);
    }

    async #handleRPC(worker, msg, isForward = false) {
        if (!worker.thread || !worker.thread.connected) return;

        const handler = this.handlers.get(msg.method);

        if (!handler) {
            worker.thread.send({
                rpc: true,
                reply: true,
                id: msg.id,
                error: { message: `Method "${msg.method}" not found` }
            });
            return;
        }

        try {
            const result = await handler(msg.params, worker);

            if (isForward) {
                if (worker.thread && worker.thread.connected) {
                    worker.thread.send({
                        rpc: true,
                        reply: true,
                        id: msg.id,
                        data: result
                    });
                }
                return;
            }

            const { payload, shmIds } = packBuffersForIPC(result);
            for (const shmId of shmIds) {
                worker.activeShmIds.add(shmId);
            }

            if (worker.thread && worker.thread.connected) {
                worker.thread.send({
                    rpc: true,
                    reply: true,
                    id: msg.id,
                    data: payload
                });
            }
        } catch (error) {
            if (worker.thread && worker.thread.connected) {
                worker.thread.send({
                    rpc: true,
                    reply: true,
                    id: msg.id,
                    error: safeSerializeError(error)
                });
            }
        }
    }

    #call(name, method, params = {}, timeout = 10000) {
        const worker = this.workers.get(name);
        if (!worker) {
            return Promise.reject(new Error(`Worker "${name}" not found`));
        }
        return worker.call(method, params, timeout);
    }

    async call(name, method, params = {}, timeout = 10000) {
        return this.#call(name, method, params, timeout);
    }

    has(name) {
        return this.workers.has(name);
    }

    async unregister(name) {
        const worker = this.workers.get(name);
        if (!worker) return false;

        this.workers.delete(name);
        await worker.stop();
        return true;
    }

    async loadWorkersConfigFromDir(bustCache = false) {
        if (this.workersConfigPath == null) return

        const files = fs.readdirSync(this.workersConfigPath)
            .filter((file) =>
                file.endsWith('.js') &&
                !file.startsWith('_') &&
                !file.endsWith('.disabled.js')
            )
            .sort();

        const workers = [];
        const cacheQuery = bustCache ? `?t=${Date.now()}` : '';

        for (const file of files) {
            const fullPath = path.join(this.workersConfigPath, file);
            const fileUrl = `${pathToFileURL(fullPath).href}${cacheQuery}`;
            const mod = await import(fileUrl);
            const exported = mod.default;

            if (Array.isArray(exported)) {
                workers.push(...exported);
            } else if (exported) {
                workers.push(exported);
            }
        }

        return workers;
    }

    async reloadAllWorkers() {
        console.log('[Manager] Starting reboot of all workers...');

        const activeNames = Array.from(this.workers.keys()).reverse();
        for (const name of activeNames) {
            console.log(`[Manager] Stop and delete: ${name}`);
            await this.stop(name)
            await this.unregister(name);
        }

        const freshConfigs = await this.loadWorkersConfigFromDir(true);
        console.log(`[Manager] Configs found: ${freshConfigs.length}. Launching...`);

        // Регистрируем и запускаем новые воркеры по порядку (01-mariadb -> 02-directus...)
        for (const config of freshConfigs) {
            console.log(`[Manager] Launch: ${config.name}`);
            await this.register(config);
        }

        console.log('[Manager] Restart of all workers completed successfully.');
    }
}
