import { packBuffersForIPC, unpackBuffersFromIPC, cleanupShmIds } from "../transfer.js";
import { safeSerializeError, deserializeError } from "../utils.js";

const dummyFn = () => {};

function formatError(value) {
    if (!value) return String(value);
    if (typeof value === "object" && (value.name && value.message && value.stack)) {
        return `${value.name}: ${value.message}\n\n${value.stack}`;
    }
    if (value instanceof Error) {
        return `${value.name}: ${value.message}\n\n${value.stack ?? ""}`;
    }
    try {
        if (typeof value === "object") return JSON.stringify(value, null, 2);
    } catch {
        return String(value);
    }
    return String(value);
}

export class QueryConstructor {
    constructor(call = (path = "", params = {}) => {}) {
        return new Proxy({}, {
            get(target, prop) {
                if (typeof prop === "symbol") return target[prop];
                return QueryConstructor.#createSingleTracker(String(prop), call);
            }
        });
    }

    static #createSingleTracker(rootName, call = (path = "", params = {}) => {}) {
        return new Proxy(dummyFn, {
            apply(target, thisArg, argumentsList) {
                return call(rootName, ...argumentsList);
            },
            get(target, prop) {
                if (prop === "toString") return () => rootName;
                if (typeof prop === "symbol") return target[prop];
                if (String(prop).startsWith("inspect") || String(prop) === "prototype") {
                    return target[prop];
                }
                if (prop === "then") {
                    return (resolve, reject) => {
                        try {
                            const result = call(rootName);
                            resolve(result);
                        } catch (err) {
                            reject(err);
                        }
                    };
                }

                const nextPath = `${rootName}.${String(prop)}`;
                return QueryConstructor.#createSingleTracker(nextPath, call);
            }
        });
    }
}

export class WorkerRuntime {
    constructor() {
        this.handlers = new Map();
        this.pending = new Map();
        this.activeShmIds = new Set();
        this.seq = 0;

        if (typeof process.send !== "function") {
            throw new Error("WorkerRuntime must be executed inside a forked child process.");
        }

        if (process.stdout && process.stdout._handle && typeof process.stdout._handle.setBlocking === "function") {
            try { process.stdout._handle.setBlocking(true); } catch {}
        }
        if (process.stderr && process.stderr._handle && typeof process.stderr._handle.setBlocking === "function") {
            try { process.stderr._handle.setBlocking(true); } catch {}
        }

        this.workerData = {};
        if (process.env.THREADS_RPC_WORKER_DATA) {
            try {
                this.workerData = JSON.parse(process.env.THREADS_RPC_WORKER_DATA);
            } catch {}
        }

        this.messageHandler = (msg) => this.#onMessage(msg);
        process.on("message", this.messageHandler);

        process.on("disconnect", () => {
            this.destroy();
            process.exit(0);
        });

        process.on("uncaughtException", (err) => {
            this.reportFatalError(err);
            setTimeout(() => process.exit(1), 30);
        });

        process.on("unhandledRejection", (reason) => {
            this.reportFatalError(reason);
            setTimeout(() => process.exit(1), 30);
        });

        this.handle("__init", () => {
            return { ready: true };
        });

        this.handle("__list_methods", () => {
            return Array.from(this.handlers.keys()).filter((method) => !method.startsWith("__"));
        });

        this.call = new QueryConstructor((path = "", params = {}) => {
            return this.#call(path, params);
        });

        this.callWorker = new QueryConstructor((path = "", params = {}) => {
            const firstDotIndex = path.indexOf(".");
            let targetWorker = path;
            let methodPath = "";

            if (firstDotIndex !== -1) {
                targetWorker = path.slice(0, firstDotIndex);
                methodPath = path.slice(firstDotIndex + 1);
            }

            return this.#call("__worker_call", { target: targetWorker, method: methodPath, params });
        });
    }

    reportFatalError(err) {
        if (!process.connected) return;
        const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        const stack = formatError(err);
        try {
            process.send({
                rpc: true,
                method: "__fatal_error",
                params: { message, stack }
            });
        } catch {}
    }

    destroy() {
        for (const pending of this.pending.values()) {
            if (pending.timer) clearTimeout(pending.timer);
            pending.reject(new Error("WorkerRuntime was explicitly destroyed"));
        }
        this.pending.clear();
        this.handlers.clear();
        cleanupShmIds(this.activeShmIds);
        this.activeShmIds.clear();

        process.off("message", this.messageHandler);
    }

    handle(name, fn) {
        this.handlers.set(name, fn);
    }

    async #onMessage(msg) {
        if (!msg || typeof msg !== "object" || !msg.rpc) return;

        if (msg.reply) {
            const pending = this.pending.get(msg.id);
            if (!pending) return;

            if (pending.timer) clearTimeout(pending.timer);
            this.pending.delete(msg.id);

            if (msg.error) {
                pending.reject(deserializeError(msg.error));
            } else {
                try {
                    const unpacked = unpackBuffersFromIPC(msg.data, true);
                    pending.resolve(unpacked);
                } catch (err) {
                    pending.reject(err);
                }
            }
            return;
        }

        if (!msg.reply) {
            const handler = this.handlers.get(msg.method);
            if (!handler) {
                if (process.connected) {
                    process.send({
                        rpc: true,
                        reply: true,
                        id: msg.id,
                        error: { message: `Method "${msg.method}" not found` }
                    });
                }
                return;
            }

            try {
                const unpackedParams = unpackBuffersFromIPC(msg.params, true);
                const data = await handler(unpackedParams);
                const { payload, shmIds } = packBuffersForIPC(data);
                for (const shmId of shmIds) {
                    this.activeShmIds.add(shmId);
                }

                if (process.connected) {
                    process.send({
                        rpc: true,
                        reply: true,
                        id: msg.id,
                        data: payload
                    });
                }
            } catch (error) {
                if (process.connected) {
                    process.send({
                        rpc: true,
                        reply: true,
                        id: msg.id,
                        error: safeSerializeError(error)
                    });
                }
            }
        }
    }

    #call(method, params = {}, timeout = 10000) {
        if (!process.connected) {
            return Promise.reject(new Error("IPC channel to parent process is closed"));
        }

        const id = (this.seq = (this.seq + 1) >>> 0);

        return new Promise((resolve, reject) => {
            let timer = null;

            if (typeof timeout === "number" && !isNaN(timeout) && timeout > 0) {
                timer = setTimeout(() => {
                    if (this.pending.has(id)) {
                        this.pending.delete(id);
                        reject(new Error(`RPC timeout for method "${method}" after ${timeout}ms`));
                    }
                }, timeout);
            }

            this.pending.set(id, { resolve, reject, timer });

            try {
                const { payload, shmIds } = packBuffersForIPC(params);
                for (const shmId of shmIds) {
                    this.activeShmIds.add(shmId);
                }
                process.send({ rpc: true, id, method, params: payload });
            } catch (err) {
                if (timer) clearTimeout(timer);
                this.pending.delete(id);
                reject(err);
            }
        });
    }

    Application(
        fn = async (data, ...args) => {},
        onError = (err, data) => {}
    ) {
        return async () => {
            try {
                return await fn(this.workerData);
            } catch (err) {
                this.reportFatalError(err);
                if (typeof onError === "function") {
                    return onError(formatError(err), this.workerData);
                }
                setTimeout(() => process.exit(1), 30);
            }
        };
    }
}
