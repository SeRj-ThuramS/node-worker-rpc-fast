import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { QueryConstructor } from "../src/runtime/index.js";
import { WorkerManager } from "../src/manager.js";
import { defineWorkerConfig } from "../src/worker.js";
import { SHM_THRESHOLD_BYTES, purgeAllOrphanShm } from "../src/transfer.js";

describe("WorkerManager, Directory Configs & WorkerRuntime E2E", () => {
    let tmpDir;
    let configDir;
    let workerAPath;
    let workerBPath;
    let crashWorkerPath;
    const manager = new WorkerManager();

    before(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-manager-test-"));
        configDir = path.join(tmpDir, "workers_config");
        fs.mkdirSync(configDir);

        const runtimeImportPath = JSON.stringify(path.resolve("src/runtime/index.js"));
        const mainIndexImportPath = JSON.stringify(path.resolve("src/index.js"));

        workerAPath = path.join(tmpDir, "workerA.mjs");
        fs.writeFileSync(
            workerAPath,
            `
            import { WorkerRuntime } from ${runtimeImportPath};
            const runtime = new WorkerRuntime();

            runtime.handle("getConfig", () => runtime.workerData);

            runtime.handle("callPeerAndMain", async ({ value, buffer }) => {
                const mainRes = await runtime.call.main.double({ value });
                const peerRes = await runtime.callWorker.workerB.processBuffer({
                    factor: mainRes.result,
                    buffer
                });
                return peerRes;
            });

            const app = runtime.Application(async () => {});
            await app();
            `,
            "utf8"
        );

        workerBPath = path.join(tmpDir, "workerB.mjs");
        fs.writeFileSync(
            workerBPath,
            `
            import { WorkerRuntime } from ${runtimeImportPath};
            const runtime = new WorkerRuntime();

            runtime.handle("processBuffer", async ({ factor, buffer }) => {
                return {
                    factor,
                    byteLength: buffer.byteLength,
                    firstByte: buffer[0]
                };
            });
            `,
            "utf8"
        );

        crashWorkerPath = path.join(tmpDir, "crashWorker.mjs");
        fs.writeFileSync(
            crashWorkerPath,
            `
            import { WorkerRuntime } from ${runtimeImportPath};
            const runtime = new WorkerRuntime();

            const app = runtime.Application(async () => {
                throw new Error("Intentional startup crash");
            });
            await app();
            `,
            "utf8"
        );

        // Create directory configs matching 01-*, 02-*, _*, *.disabled.js pattern
        fs.writeFileSync(
            path.join(configDir, "01-first.js"),
            `
            import { defineWorkerConfig } from ${mainIndexImportPath};
            export default defineWorkerConfig({
                name: "cfg-first",
                file: ${JSON.stringify(workerBPath)}
            });
            `,
            "utf8"
        );

        fs.writeFileSync(
            path.join(configDir, "02-second.js"),
            `
            import { defineWorkerConfig } from ${mainIndexImportPath};
            export default defineWorkerConfig({
                name: "cfg-second",
                file: ${JSON.stringify(workerAPath)},
                workerData: { version: 1 }
            });
            `,
            "utf8"
        );

        fs.writeFileSync(
            path.join(configDir, "03-ignored.disabled.js"),
            `export default { name: "should-not-load" };`,
            "utf8"
        );

        fs.writeFileSync(
            path.join(configDir, "_helper.js"),
            `export const helper = true;`,
            "utf8"
        );
    });

    after(async () => {
        for (const name of Array.from(manager.workers.keys())) {
            await manager.unregister(name);
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
        purgeAllOrphanShm();
    });

    it("QueryConstructor should build dot-separated paths", async () => {
        const recorded = [];
        const proxy = new QueryConstructor((methodPath, params) => {
            recorded.push({ methodPath, params });
            return Promise.resolve({ ok: true });
        });

        await proxy.auth.users.getById({ id: 7 });
        assert.deepEqual(recorded, [
            { methodPath: "auth.users.getById", params: { id: 7 } }
        ]);
    });

    it("should handle Worker -> Main and Worker -> Worker RPC calls with SHM buffers", async () => {
        manager.handle("main.double", ({ value }) => ({ result: value * 2 }));

        await manager.register(
            defineWorkerConfig({
                name: "workerA",
                file: workerAPath,
                workerData: { env: "test", retries: 3 }
            })
        );

        await manager.register(
            defineWorkerConfig({
                name: "workerB",
                file: workerBPath
            })
        );

        const cfg = await manager.callWorker.workerA.getConfig();
        assert.deepEqual(cfg, { env: "test", retries: 3 });

        const largeBuf = Buffer.alloc(SHM_THRESHOLD_BYTES + 1024, 0x7f);
        const result = await manager.call("workerA", "callPeerAndMain", {
            value: 21,
            buffer: largeBuf
        });

        assert.deepEqual(result, {
            factor: 42,
            byteLength: SHM_THRESHOLD_BYTES + 1024,
            firstByte: 0x7f
        });

        await manager.unregister("workerA");
        await manager.unregister("workerB");
    });

    it("should load sorted configs from directory, ignore disabled/underscore files, and reload all", async () => {
        manager.workersConfigPath = configDir;

        const configs = await manager.loadWorkersConfigFromDir(false);
        assert.equal(configs.length, 2);
        assert.equal(configs[0].name, "cfg-first");
        assert.equal(configs[1].name, "cfg-second");

        for (const cfg of configs) {
            await manager.register(cfg);
        }

        assert.deepEqual(Array.from(manager.workers.keys()), ["cfg-first", "cfg-second"]);

        // Test hot reload via reloadAllWorkers()
        await manager.reloadAllWorkers();
        assert.deepEqual(Array.from(manager.workers.keys()), ["cfg-first", "cfg-second"]);

        for (const name of Array.from(manager.workers.keys())) {
            await manager.unregister(name);
        }
    });

    it("should capture fatal errors reported by WorkerRuntime.Application", async () => {
        await manager.register(
            defineWorkerConfig({
                name: "crashWorker",
                file: crashWorkerPath
            })
        );

        await new Promise((r) => setTimeout(r, 150));

        const worker = manager.workers.get("crashWorker");
        assert.ok(worker);
        assert.match(worker.lastError, /Intentional startup crash/);

        await manager.unregister("crashWorker");
    });
});
