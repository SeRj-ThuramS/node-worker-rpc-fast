import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

let mmapLib = null;
try {
    mmapLib = require("@raygun-nickj/mmap-io");
} catch {
    try {
        mmapLib = require("mmap-io");
    } catch {
        mmapLib = null;
    }
}

const SHM_DIR = fs.existsSync("/dev/shm") ? "/dev/shm" : "/tmp";
const SHM_PREFIX = "trpc_shm_";
const SHM_MARKER = "__THREADS_RPC_SHM__";

export const SHM_THRESHOLD_BYTES = 16 * 1024; // 16 KB

const TYPED_ARRAY_MAP = {
    Buffer: Buffer,
    Uint8Array: Uint8Array,
    Int8Array: Int8Array,
    Uint8ClampedArray: Uint8ClampedArray,
    Int16Array: Int16Array,
    Uint16Array: Uint16Array,
    Int32Array: Int32Array,
    Uint32Array: Uint32Array,
    Float32Array: Float32Array,
    Float64Array: Float64Array,
    BigInt64Array: BigInt64Array,
    BigUint64Array: BigUint64Array
};

let shmSeq = 0;

function getShmFilePath(shmId) {
    return path.join(SHM_DIR, `${SHM_PREFIX}${shmId}`);
}

function writeBufferToShm(view) {
    shmSeq = (shmSeq + 1) >>> 0;
    const shmId = `${process.pid}_${shmSeq}_${randomUUID().slice(0, 8)}`;
    const filePath = getShmFilePath(shmId);
    const rawBuf = Buffer.isBuffer(view)
        ? view
        : Buffer.from(view.buffer, view.byteOffset, view.byteLength);

    fs.writeFileSync(filePath, rawBuf, { mode: 0o600 });

    const typeName = Buffer.isBuffer(view)
        ? "Buffer"
        : (view.constructor?.name || "Uint8Array");

    return {
        [SHM_MARKER]: true,
        id: shmId,
        byteLength: rawBuf.byteLength,
        type: typeName
    };
}

function readBufferFromShm(descriptor, unlinkAfterRead = true) {
    const filePath = getShmFilePath(descriptor.id);
    let resultBuffer;

    if (mmapLib && descriptor.byteLength > 0) {
        const fd = fs.openSync(filePath, "r");
        try {
            const mapped = mmapLib.map(
                descriptor.byteLength,
                mmapLib.PROT_READ,
                mmapLib.MAP_SHARED,
                fd,
                0
            );
            resultBuffer = Buffer.from(mapped);
        } finally {
            fs.closeSync(fd);
        }
    } else {
        resultBuffer = fs.readFileSync(filePath);
    }

    if (unlinkAfterRead) {
        try {
            fs.unlinkSync(filePath);
        } catch {}
    }

    const Ctor = TYPED_ARRAY_MAP[descriptor.type] || Buffer;
    if (Ctor === Buffer) {
        return resultBuffer;
    }

    const arrayBuffer = resultBuffer.buffer.slice(
        resultBuffer.byteOffset,
        resultBuffer.byteOffset + resultBuffer.byteLength
    );
    return new Ctor(arrayBuffer);
}

export function cleanupShmIds(shmIds) {
    if (!shmIds) return;
    for (const id of shmIds) {
        try {
            fs.unlinkSync(getShmFilePath(id));
        } catch {}
    }
}

export function purgeAllOrphanShm() {
    try {
        const files = fs.readdirSync(SHM_DIR);
        for (const file of files) {
            if (file.startsWith(SHM_PREFIX)) {
                try {
                    fs.unlinkSync(path.join(SHM_DIR, file));
                } catch {}
            }
        }
    } catch {}
}

function isPlainFlatPrimitives(obj) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
    if (obj instanceof ArrayBuffer || ArrayBuffer.isView(obj)) return false;
    for (const key in obj) {
        const v = obj[key];
        if (v !== null && typeof v === "object") return false;
    }
    return true;
}

function transformOutgoing(val, shmIds, seen) {
    if (!val || typeof val !== "object") return val;

    if (val instanceof ArrayBuffer) {
        if (val.byteLength >= SHM_THRESHOLD_BYTES) {
            const desc = writeBufferToShm(new Uint8Array(val));
            desc.type = "ArrayBuffer";
            shmIds.push(desc.id);
            return desc;
        }
        return Buffer.from(val);
    }

    if (ArrayBuffer.isView(val)) {
        if (val.byteLength >= SHM_THRESHOLD_BYTES) {
            const desc = writeBufferToShm(val);
            shmIds.push(desc.id);
            return desc;
        }
        return Buffer.isBuffer(val)
            ? val
            : Buffer.from(val.buffer, val.byteOffset, val.byteLength);
    }

    if (seen.has(val)) return val;
    seen.add(val);

    if (Array.isArray(val)) {
        return val.map((item) => transformOutgoing(item, shmIds, seen));
    }

    const out = {};
    for (const key in val) {
        if (Object.prototype.hasOwnProperty.call(val, key)) {
            out[key] = transformOutgoing(val[key], shmIds, seen);
        }
    }
    return out;
}

function transformIncoming(val, unlinkAfterRead, seen) {
    if (!val || typeof val !== "object") return val;

    if (val[SHM_MARKER] === true && typeof val.id === "string") {
        const restored = readBufferFromShm(val, unlinkAfterRead);
        if (val.type === "ArrayBuffer" && restored.buffer) {
            return restored.buffer.slice(
                restored.byteOffset,
                restored.byteOffset + restored.byteLength
            );
        }
        return restored;
    }

    if (seen.has(val)) return val;
    seen.add(val);

    if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
            val[i] = transformIncoming(val[i], unlinkAfterRead, seen);
        }
        return val;
    }

    for (const key in val) {
        if (Object.prototype.hasOwnProperty.call(val, key)) {
            val[key] = transformIncoming(val[key], unlinkAfterRead, seen);
        }
    }
    return val;
}

const EMPTY_SHM = [];

export function packBuffersForIPC(obj) {
    if (!obj || typeof obj !== "object" || isPlainFlatPrimitives(obj)) {
        return { payload: obj, shmIds: EMPTY_SHM };
    }
    const shmIds = [];
    const seen = new WeakSet();
    const payload = transformOutgoing(obj, shmIds, seen);
    return { payload, shmIds };
}

export function unpackBuffersFromIPC(obj, unlinkAfterRead = true) {
    if (!obj || typeof obj !== "object" || isPlainFlatPrimitives(obj)) {
        return obj;
    }
    const seen = new WeakSet();
    return transformIncoming(obj, unlinkAfterRead, seen);
}

export function getTransferList() {
    return [];
}
