import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import {
    packBuffersForIPC,
    unpackBuffersFromIPC,
    cleanupShmIds,
    purgeAllOrphanShm,
    SHM_THRESHOLD_BYTES
} from "../src/transfer.js";

describe("SHM Transfer Layer", () => {
    after(() => {
        purgeAllOrphanShm();
    });

    it("should keep small buffers inline without creating SHM files", () => {
        const smallBuf = Buffer.from("hello world");
        const { payload, shmIds } = packBuffersForIPC({ data: smallBuf });

        assert.equal(shmIds.length, 0);
        assert.ok(Buffer.isBuffer(payload.data));
        assert.equal(payload.data.toString(), "hello world");
    });

    it("should offload buffers >= SHM_THRESHOLD_BYTES to SHM and restore them accurately", () => {
        const size = SHM_THRESHOLD_BYTES + 4096;
        const largeBuf = Buffer.alloc(size);
        for (let i = 0; i < size; i++) {
            largeBuf[i] = i % 256;
        }

        const floatArr = new Float64Array(4096);
        floatArr[0] = 3.1415926535;
        floatArr[1] = -42.5;

        const { payload, shmIds } = packBuffersForIPC({
            file: largeBuf,
            floats: floatArr,
            meta: { ok: true }
        });

        assert.equal(shmIds.length, 2);
        assert.equal(payload.file.__THREADS_RPC_SHM__, true);

        const unpacked = unpackBuffersFromIPC(payload, true);
        assert.ok(Buffer.isBuffer(unpacked.file));
        assert.equal(Buffer.compare(unpacked.file, largeBuf), 0);

        assert.ok(unpacked.floats instanceof Float64Array);
        assert.equal(unpacked.floats[0], 3.1415926535);
        assert.equal(unpacked.floats[1], -42.5);
        assert.deepEqual(unpacked.meta, { ok: true });
    });

    it("should clean up SHM files manually via cleanupShmIds", () => {
        const largeBuf = Buffer.alloc(SHM_THRESHOLD_BYTES + 100, 0xab);
        const { payload, shmIds } = packBuffersForIPC({ buf: largeBuf });

        assert.equal(shmIds.length, 1);
        cleanupShmIds(shmIds);

        assert.throws(() => {
            unpackBuffersFromIPC(payload, true);
        });
    });
});
