import { WorkerIPCServer, WorkerIPCClient } from './ipc.js';
import { InstanceManager } from "./instance.js";
import { WorkerMonitorTUI } from "./ipcMonitor.js";

import { execFile } from "node:child_process";

const args = process.argv.slice(2);
const isMonitorMode = args.some((arg) => ["ls", "ps", "--monitor", "-m", "monitor"].includes(arg));

async function isServerAlreadyRunning(socketPath) {
    const probeClient = new WorkerIPCClient(socketPath);
    try {
        await probeClient.connect();
        probeClient.close();
        return true;
    } catch {
        probeClient.close();
        return false;
    }
}

async function runMonitor(socketThreadLink = 'worker-rpc', nameMonitor = 'WORKER-RPC') {
    const monitor = new WorkerMonitorTUI(socketThreadLink, nameMonitor);
    await monitor.start();
}

async function runServer(socketThreadLink = 'worker-rpc', workersConfig=[]) {
    const running = await isServerAlreadyRunning(socketThreadLink);
    if (running) {
        console.error("[Main] The server is already running. To connect to the monitor, use: node app.js ls (or ps)");
        process.exit(1);
    }

    const ipcServer = new WorkerIPCServer(InstanceManager, socketThreadLink);

    const shutdown = async () => {
        await ipcServer.stop();
        const names = Array.from(InstanceManager.workers.keys());
        await Promise.all(names.map((name) => InstanceManager.unregister(name)));
        process.exit(0);
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);

    await ipcServer.start();

    for (const opts of workersConfig) {
        try {
            await InstanceManager.register(opts);
        } catch (err) {
            console.error(`[Main] Error starting "${opts.name}":`, err.message);
        }
    }

    console.log("[Main] The main application has started!");
}


function pinCurrentProcess(cpu) {
    if (process.platform !== "linux" || cpu === null || cpu === undefined) {
        return Promise.resolve(false);
    }

    const cpuMask = Array.isArray(cpu) ? cpu.join(",") : String(cpu);

    return new Promise((resolve) => {
        execFile("taskset", ["-pc", cpuMask, String(process.pid)], (err) => {
            if (err) {
                console.error(`[Main] Failed to pin main process CPU (${cpuMask}):`, err.message);
                return resolve(false);
            }
            resolve(true);
        });
    });
}


export async function Running(socketThreadLink = 'worker-rpc', workersConfig = [], mainCpu = null, nameMonitor = 'WORKER-RPC') {
    if (isMonitorMode) {
        console.log(nameMonitor)
        await runMonitor(socketThreadLink, nameMonitor);
        return;
    }

    if (mainCpu !== null && mainCpu !== undefined) {
        await pinCurrentProcess(mainCpu);
    }

    await runServer(socketThreadLink, workersConfig);
}