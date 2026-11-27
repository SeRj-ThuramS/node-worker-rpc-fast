import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseError, safeSerializeError, deserializeError } from "../src/utils.js";

describe("Error Serialization Utils", () => {
    it("should parse and deserialize standard Error with stack, code, and cause", () => {
        const cause = new TypeError("Invalid type");
        const original = new Error("Operation failed", { cause });
        original.code = "ERR_CUSTOM";

        const serialized = safeSerializeError(original);
        assert.equal(serialized.name, "Error");
        assert.equal(serialized.message, "Operation failed");
        assert.equal(serialized.code, "ERR_CUSTOM");
        assert.equal(serialized.cause.name, "TypeError");
        assert.equal(serialized.cause.message, "Invalid type");

        const restored = deserializeError(serialized);
        assert.ok(restored instanceof Error);
        assert.equal(restored.message, "Operation failed");
        assert.equal(restored.code, "ERR_CUSTOM");
        assert.ok(restored.cause instanceof Error);
        assert.equal(restored.cause.message, "Invalid type");
    });

    it("should handle null or primitive error values gracefully", () => {
        const parsedNull = parseError(null);
        assert.equal(parsedNull.message, "Unknown error");

        const restoredStr = deserializeError("Simple string error");
        assert.ok(restoredStr instanceof Error);
        assert.equal(restoredStr.message, "Simple string error");
    });
});
