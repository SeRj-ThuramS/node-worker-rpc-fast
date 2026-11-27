import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {randomUUID} from "node:crypto";
import {safeSerializeError, deserializeError} from "./utils.js";

const gDSP = "threads-rpc-imm";

// Автоматически выбираем путь под Linux/macOS или Windows Named Pipe
export function getDefaultSocketPath(appName = gDSP) {
    if (process.platform === "win32") {
        return `\\\\.\\pipe\\${appName}`;
    }
    return path.join(os.tmpdir(), `${appName}.sock`);
}

export class WorkerIPCServer {
    constructor(manager, socketPath = getDefaultSocketPath()) {
        this.manager = manager;
        this.socketPath = socketPath;
        this.server = null;
        this.clients = new Set();
    }

    start() {
        return new Promise((resolve, reject) => {
            // Удаляем старый файл сокета на Unix, если процесс ранее упал некорректно
            if (process.platform !== "win32" && fs.existsSync(this.socketPath)) {
                try {
                    fs.unlinkSync(this.socketPath);
                } catch (err) {
                    return reject(err);
                }
            }

            this.server = net.createServer((socket) => {
                this.clients.add(socket);
                let buffer = "";

                socket.on("data", async (chunk) => {
                    buffer += chunk.toString("utf8");
                    let boundary;

                    while ((boundary = buffer.indexOf("\n")) !== -1) {
                        const rawLine = buffer.slice(0, boundary).trim();
                        buffer = buffer.slice(boundary + 1);
                        if (!rawLine) continue;

                        await this.#handleCommand(socket, rawLine);
                    }
                });

                socket.on("close", () => this.clients.delete(socket));
                socket.on("error", () => this.clients.delete(socket));
            });

            this.server.once("error", reject);

            this.server.listen(this.socketPath, () => {
                this.server.off("error", reject);
                // Ограничиваем права доступа к файлу сокета только для текущего пользователя (chmod 600)
                if (process.platform !== "win32") {
                    try {
                        fs.chmodSync(this.socketPath, 0o600);
                    } catch {}
                }
                resolve(this.socketPath);
            });
        });
    }

    async #handleCommand(socket, rawLine) {
        let req;
        try {
            req = JSON.parse(rawLine);
        } catch {
            return;
        }

        const {id, cmd, args = {}} = req;

        try {
            let result;
            switch (cmd) {
                case "metrics:all":
                    result = await this.manager.getAllMetrics();
                    break;
                case "metrics:one":
                    result = await this.manager.getMetrics(args.name);
                    break;
                case "logs:all":
                    result = this.manager.getAllLogs(args.sinceIds);
                    break;
                case "logs:one":
                    result = this.manager.getLogs(args.name, args.sinceId);
                    break;
                case "worker:list":
                    result = Array.from(this.manager.workers.keys());
                    break;
                case "worker:methods":
                    result = await this.manager.listMethodWorker(args.name);
                    break;
                case "worker:start":
                    result = await this.manager.start(args.name);
                    break;
                case "worker:restart":
                    await this.manager.restart(args.name);
                    result = {restarted: true, name: args.name};
                    break;
                case "worker:stop":
                    result = await this.manager.stop(args.name);
                    break;
                case "worker:reload_all_worker":
                    result = await this.manager.reloadAllWorkers();
                    break;
                case "worker:call":
                    result = await this.manager.call(args.name, args.method, args.params, args.timeout);
                    break;
                default:
                    throw new Error(`Unknown IPC command: "${cmd}"`);
            }

            if (!socket.destroyed) {
                socket.write(JSON.stringify({id, ok: true, data: result}) + "\n");
            }
        } catch (err) {
            if (!socket.destroyed) {
                const serialized = safeSerializeError(err);
                socket.write(JSON.stringify({
                    id,
                    ok: false,
                    error: serialized.message,
                    errorData: serialized
                }) + "\n");
            }
        }
    }

    async stop() {
        for (const client of this.clients) {
            client.destroy();
        }
        this.clients.clear();

        if (!this.server) return;

        await new Promise((resolve) => this.server.close(resolve));
        this.server = null;

        if (process.platform !== "win32" && fs.existsSync(this.socketPath)) {
            try {
                fs.unlinkSync(this.socketPath);
            } catch {}
        }
    }
}

export class WorkerIPCClient {
    constructor(socketPath = getDefaultSocketPath()) {
        this.socketPath = socketPath;
        this.socket = null;
        this.pending = new Map();
        this.buffer = "";
    }

    connect() {
        return new Promise((resolve, reject) => {
            this.socket = net.createConnection(this.socketPath);

            const onError = (err) => reject(err);
            this.socket.once("error", onError);

            this.socket.once("connect", () => {
                this.socket.off("error", onError);
                resolve();
            });

            this.socket.on("data", (chunk) => {
                this.buffer += chunk.toString("utf8");
                let boundary;

                while ((boundary = this.buffer.indexOf("\n")) !== -1) {
                    const line = this.buffer.slice(0, boundary).trim();
                    this.buffer = this.buffer.slice(boundary + 1);
                    if (!line) continue;

                    try {
                        const res = JSON.parse(line);
                        const req = this.pending.get(res.id);
                        if (req) {
                            clearTimeout(req.timer);
                            this.pending.delete(res.id);
                            if (res.ok) {
                                req.resolve(res.data);
                            } else {
                                const err = res.errorData
                                    ? deserializeError(res.errorData)
                                    : new Error(res.error);
                                req.reject(err);
                            }
                        }
                    } catch {}
                }
            });

            this.socket.on("close", () => {
                for (const req of this.pending.values()) {
                    clearTimeout(req.timer);
                    req.reject(new Error("IPC connection closed"));
                }
                this.pending.clear();
            });
        });
    }

    send(cmd, args = {}, timeout = 5000) {
        if (!this.socket || this.socket.destroyed) {
            return Promise.reject(new Error("IPC client is not connected"));
        }

        const id = randomUUID();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`IPC command "${cmd}" timed out`));
            }, timeout);

            this.pending.set(id, {resolve, reject, timer});
            this.socket.write(JSON.stringify({id, cmd, args}) + "\n");
        });
    }

    close() {
        if (this.socket) {
            this.socket.destroy();
            this.socket = null;
        }
    }
}