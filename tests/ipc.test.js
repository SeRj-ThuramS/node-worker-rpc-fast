import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { WorkerIPCServer, WorkerIPCClient, getDefaultSocketPath } from "../src/ipc.js";

describe("WorkerIPCServer & WorkerIPCClient", () => {
    const socketPath = getDefaultSocketPath(`test-ipc-${process.pid}-${Date.now()}`);
    let server;
    let client;

    const mockManager = {
        workers: new Map([["worker-a", {}], ["worker-b", {}]]),
        getAllMetrics: async () => ({
            "worker-a": { status: "online", threadId: 1234 }
        }),
        getMetrics: async (name) => ({ status: "online", name }),
        getAllLogs: () => ({ "worker-a": [] }),
        getLogs: () => [],
        listMethodWorker: async () => ["ping", "compute"],
        start: async () => true,
        restart: async () => true,
        stop: async () => true,
        reloadAllWorkers: async () => true,
        call: async (name, method, params) => {
            if (method === "slow") {
                await new Promise((r) => setTimeout(r, 300));
            }
            return { called: `${name}.${method}`, params };
        }
    };

    before(async () => {
        server = new WorkerIPCServer(mockManager, socketPath);
        await server.start();

        client = new WorkerIPCClient(socketPath);
        await client.connect();
    });

    after(async () => {
        client.close();
        await server.stop();
    });

    it("should list workers and fetch metrics over IPC", async () => {
        const list = await client.send("worker:list");
        assert.deepEqual(list, ["worker-a", "worker-b"]);

        const metrics = await client.send("metrics:all");
        assert.equal(metrics["worker-a"].status, "online");
        assert.equal(metrics["worker-a"].threadId, 1234);
    });

    it("should invoke worker:call and return response", async () => {
        const res = await client.send("worker:call", {
            name: "worker-a",
            method: "compute",
            params: { x: 42 }
        });
        assert.deepEqual(res, {
            called: "worker-a.compute",
            params: { x: 42 }
        });
    });

    it("should reject on unknown IPC command", async () => {
        await assert.rejects(
            () => client.send("unknown:cmd"),
            /Unknown IPC command/
        );
    });

    it("should reject when IPC command exceeds timeout", async () => {
        await assert.rejects(
            () => client.send("worker:call", { name: "worker-a", method: "slow" }, 50),
            /timed out/
        );
    });
});
