import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Worker, defineWorkerConfig } from "../src/worker.js";
import { SHM_THRESHOLD_BYTES, purgeAllOrphanShm } from "../src/transfer.js";

describe("Worker Process Lifecycle & LogRules", () => {
    let tmpDir;
    let workerScriptPath;

    before(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-rpc-test-"));
        workerScriptPath = path.join(tmpDir, "echoWorker.mjs");

        const runtimeImportPath = JSON.stringify(path.resolve("src/runtime/index.js"));
        const workerCode = `
            import { WorkerRuntime } from ${runtimeImportPath};
            const runtime = new WorkerRuntime();

            runtime.handle("echo", (params) => params);
            runtime.handle("echoBuffer", ({ buf }) => ({
                buf: Buffer.concat([buf, buf])
            }));
            runtime.handle("logTest", () => {
                console.log("2026-11-27 14:52:00 [ERROR] Database connection lost");
                console.log("2026-11-27 14:52:01 SECRET_TOKEN_123");
                return true;
            });
        `;
        fs.writeFileSync(workerScriptPath, workerCode, "utf8");
    });

    after(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        purgeAllOrphanShm();
    });

    it("should start an RPC worker, transfer SHM buffers, apply logRules, and stop", async () => {
        const collectedLogs = [];

        const worker = new Worker(defineWorkerConfig({
            name: "test-rpc-worker",
            file: workerScriptPath,
            logRules: [
                ({ msg }) => (msg.includes("SECRET") ? null : msg),
                ({ msg }) => msg.replace(/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+/, ""),
                ({ msg }) => (/\[ERROR\]/.test(msg) ? { level: "error", msg } : { level: "info", msg })
            ]
        }));

        await worker.start(
            () => {},
            (entry) => collectedLogs.push(entry)
        );

        assert.ok(worker.threadId > 0);

        const initRes = await worker.call("__init");
        assert.deepEqual(initRes, { ready: true });

        const echoRes = await worker.call("echo", { hello: "world" });
        assert.deepEqual(echoRes, { hello: "world" });

        // SHM roundtrip
        const bigPayload = Buffer.alloc(SHM_THRESHOLD_BYTES + 512, 0x55);
        const bufRes = await worker.call("echoBuffer", { buf: bigPayload });
        assert.equal(bufRes.buf.length, bigPayload.length * 2);

        // LogRules pipeline verification (similar to 01-mariadb.js)
        await worker.call("logTest");
        await new Promise((r) => setTimeout(r, 100));

        assert.equal(collectedLogs.length, 1);
        assert.equal(collectedLogs[0].level, "error");
        assert.equal(collectedLogs[0].msg, "[ERROR] Database connection lost");

        const metrics = await worker.getMetrics();
        assert.equal(metrics.threadId, worker.threadId);

        const stopped = await worker.stop();
        assert.equal(stopped, true);
        assert.equal(worker.threadId, -1);
    });

    it("should spawn and stop a noRPC process cleanly", async () => {
        const worker = new Worker(defineWorkerConfig({
            name: "test-norpc-worker",
            file: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000)"],
            noRPC: true
        }));

        await worker.start(() => {});
        assert.ok(worker.threadId > 0);

        const initRes = await worker.call("__init");
        assert.deepEqual(initRes, { ready: true });

        const stopped = await worker.stop(500);
        assert.equal(stopped, true);
    });
});
