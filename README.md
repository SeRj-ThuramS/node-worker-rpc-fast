# worker-rpc-fast

A lightweight, high-performance **Node.js multi-process worker & service manager** featuring bidirectional Proxy RPC, automatic **Shared Memory (`/dev/shm`)** transfer for large binary payloads, Linux CPU affinity pinning, non-RPC binary supervision (e.g., MariaDB, Redis), modular directory-based worker configs with hot reload, and an interactive **Terminal UI (TUI) dashboard**.

---

## ✨ Key Features

- **Modular Config Directory & Hot Reload (`W` key)**: Organize workers as numbered modules (`01-mariadb.js`, `02-directus.js`), disable files with `.disabled.js` or `_` prefixes, and reload all workers in order without restarting the main daemon.
- **Hybrid Process Supervision (`noRPC`)**: Manage both Node.js RPC workers and native system daemons (like `mariadbd`) under a single lifecycle and unified log stream.
- **Ergonomic Proxy RPC (`QueryConstructor`)**: Invoke methods across processes using clean dot-notation (`runtime.call.db.query(...)` or `runtime.callWorker.directus.refresh(...)`).
- **High-Speed Shared Memory (SHM) Transfer**: Payloads containing `Buffer`, `ArrayBuffer`, or `TypedArray` **>= 16 KB** are automatically offloaded to `/dev/shm` (with optional `mmap` acceleration) to eliminate IPC serialization overhead.
- **Log Pipeline Rules (`logRules`)**: Strip timestamps, reclassify log severity (`info`, `warn`, `error`), or drop noisy lines per worker before they hit the monitor.
- **Linux CPU Pinning**: Pin the main process and individual workers to specific CPU cores via `taskset`.
- **Interactive TUI Monitor (`ls` / `ps`)**: Built-in zero-dependency terminal dashboard with CPU sparklines, PSS/RSS memory stats, live logs, crash stack traces, and interactive RPC invocation.

---

## 📦 Installation

```bash
npm install worker-rpc-fast
```

*(Optional)* For native `mmap` acceleration when reading large buffers from `/dev/shm` on Linux:

```bash
npm install @raygun-nickj/mmap-io
```

---

## 🚀 Quick Start (Recommended Directory Architecture)

A clean production layout separates your entry point from individual worker definitions:

```text
my-app/
├── app.js
├── workers_config/
│   ├── 01-mariadb.js
│   ├── 02-directus.js
│   └── 03-analytics.disabled.js   # Automatically ignored
└── workers/
    └── directus-api.js
```

### 1. External Daemon Config (`workers_config/01-mariadb.js`)

Use `noRPC: true` to supervise native binaries and parse their stdout/stderr via `logRules`:

```javascript
import path from "node:path";
import { defineWorkerConfig } from "worker-rpc-fast";

const dbDir = "/mnt/data/DB/mariadb-12.3.2-linux-systemd-x86_64/";

export default defineWorkerConfig({
  noRPC: true,
  name: "mariadb-12.3.2",
  file: path.join(dbDir, "bin", "mariadbd"),
  cwd: dbDir,
  env: {
    ...process.env,
    LD_PRELOAD: "/usr/lib64/libjemalloc.so.2"
  },
  args: [
    `--datadir=${path.join(dbDir, "data")}`,
    `--socket=${path.join(dbDir, "mariadb.sock")}`,
    `--pid-file=${path.join(dbDir, "mariadb.pid")}`,
    "--skip-networking=0",
    "--port=3307",
    "--bind-address=127.0.0.1"
  ],
  stopSignal: "SIGTERM",
  stopTimeout: 5000,
  logRules: [
    // Strip leading date/time prefix
    ({ msg }) => msg.replace(/^\d{2,4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+/, ""),
    // Reclassify log level based on content
    ({ msg }) => {
      if (/\[ERROR\]|Fatal|Crash|Aborted/i.test(msg)) {
        return { level: "error", msg };
      }
      if (/\[Warning\]/i.test(msg)) {
        return { level: "warn", msg };
      }
      return { level: "info", msg };
    }
  ]
});
```

### 2. Node.js RPC Worker Config (`workers_config/02-directus.js`)

```javascript
import { defineWorkerConfig } from "worker-rpc-fast";

export default defineWorkerConfig({
  name: "directus-api",
  file: "./workers/directus-api.js",
  cpu: 1, // Pin to CPU core 1 on Linux
  stopSignal: "SIGTERM",
  stopTimeout: 5000,
  logRules: [
    ({ msg }) => msg.replace(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\]\s*/, "")
  ]
});
```

### 3. Worker Implementation (`workers/directus-api.js`)

Import `WorkerRuntime` from `worker-rpc-fast/runtime`:

```javascript
import { WorkerRuntime } from "worker-rpc-fast/runtime";

const runtime = new WorkerRuntime();

// Register RPC methods callable from Main or other workers
runtime.handle("healthCheck", async () => {
  return { status: "ok", pid: process.pid };
});

runtime.handle("processAsset", async ({ buffer }) => {
  // Buffers >= 16 KB are automatically transferred via /dev/shm
  // Call another worker directly using Proxy dot-notation:
  const saved = await runtime.callWorker.storage.save({ size: buffer.length });
  // Or call a handler registered on the main process:
  await runtime.call.metrics.increment({ event: "asset_processed" });

  return saved;
});

// Lifecycle wrapper with automatic fatal error reporting to the monitor
const main = runtime.Application(async (workerData) => {
  console.log("Directus API worker started:", workerData);
});

await main();
```

### 4. Main Application Entry (`app.js`)

```javascript
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Running, InstanceManager } from "worker-rpc-fast";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_DIR = path.join(__dirname, "workers_config");

// Enable directory loading & hot-reloading ([W] key in monitor or reloadAllWorkers())
InstanceManager.workersConfigPath = CONFIG_DIR;

const initialWorkers = await InstanceManager.loadWorkersConfigFromDir(false);

Running(
  "worker-rpc-app", // IPC socket identifier
  initialWorkers,
  0,                // Pin main process to CPU core 0 (Linux)
  "MY-APP MONITOR"  // TUI header title
).catch((err) => {
  console.error("[Main] Critical error:", err);
  process.exit(1);
});
```

### 5. Running the Server & TUI Monitor

Start the main supervisor:
```bash
node app.js
```

Attach the interactive TUI monitor from another terminal session:
```bash
node app.js ls
# Aliases: node app.js ps | node app.js --monitor | node app.js -m
```

---

## 🖥️ TUI Monitor Controls

<img src="https://raw.githubusercontent.com/SeRj-ThuramS/node-worker-rpc-fast/refs/heads/master/images/image1.png" alt="">

<img src="https://raw.githubusercontent.com/SeRj-ThuramS/node-worker-rpc-fast/refs/heads/master/images/image2.png" alt="">

| Key | Action |
| :--- | :--- |
| `↑` / `↓` | Select worker process |
| `Enter` | Open fullscreen logs filtered by selected worker |
| `L` | Toggle fullscreen unified activity & RPC log |
| `C` | Interactively invoke an RPC method on the selected worker |
| `M` | List registered RPC methods for the selected worker |
| `E` | Inspect full crash report & stack trace for a failed worker |
| `R` | Start / Restart selected worker |
| `W` | Stop all workers in reverse order and reload fresh configs from `workersConfigPath` |
| `K` | Stop selected worker |
| `Space` | Force refresh metrics |
| `Q` / `Ctrl+C` | Exit monitor |

---

## ⚙️ Configuration Reference

### `defineWorkerConfig(options)`

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `name` | `string` | `""` | Unique worker identifier. |
| `file` | `string` | `""` | Path to JS script or executable binary. |
| `noRPC` | `boolean` | `false` | Spawns process without Node.js IPC/RPC channel (for binaries/daemons). |
| `cwd` | `string` | `process.cwd()` | Working directory for the child process. |
| `env` | `object` | `{}` | Environment variables passed to the process. |
| `args` | `string[]` | `[]` | CLI arguments passed to the script or binary. |
| `execArgv` | `string[]` | `process.execArgv` | Node.js V8/CLI flags. |
| `execPath` | `string` | `""` | Custom runtime executable path. |
| `cpu` | `number \| number[] \| string \| null` | `null` | CPU core(s) affinity mask on Linux (e.g., `1`, `[1, 2]`, `"0-3"`). |
| `stopTimeout` | `number` | `3000` | Graceful shutdown timeout (ms) before escalating to `SIGKILL`. |
| `stopSignal` | `string` | `"SIGTERM"` | Signal sent when stopping the worker. |
| `workerData` | `any` | `{}` | Initial configuration serialized into `runtime.workerData`. |
| `logRules` | `Function[]` | `[]` | Array of `({ level, msg }) => string \| { level, msg } \| null \| false` to transform or filter stdout/stderr lines. |

### Config Directory Loading Rules (`loadWorkersConfigFromDir`)
When `InstanceManager.workersConfigPath` is set:
- Loads `.js` files in alphabetical order (e.g., `01-mariadb.js` -> `02-directus.js`).
- Ignores files starting with `_` (e.g., `_helpers.js`) or ending with `.disabled.js`.
- Each config file can `export default` either a single `defineWorkerConfig(...)` object or an array of configs.
- During `reloadAllWorkers()`, active workers are stopped in **reverse** order (application workers first, databases last) and restarted in forward order with cache-busted ESM imports.

---

## 🧠 Shared Memory (SHM) Transfer

When passing binary data (`Buffer`, `ArrayBuffer`, `Uint8Array`, `Float64Array`, etc.) in RPC arguments or return values:
- Payloads **< 16 KB** are sent inline over Node.js IPC.
- Payloads **>= 16 KB** (`SHM_THRESHOLD_BYTES`) are written to `/dev/shm` (or `/tmp`), replaced with lightweight descriptors, reconstructed on the receiving side, and unlinked immediately after reading to prevent memory leaks.

---

## 🧪 Running Tests

```bash
npm test
```

---

## 📄 License

© [MIT](./LICENSE)
