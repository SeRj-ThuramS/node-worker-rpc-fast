export function parseError(error) {
    if (!error) {
        return {name: "Error", code: 1, message: "Unknown error", stack: null, cause: null};
    }
    return {
        name: typeof error.name === "string" ? error.name : "Error",
        code: error.code ?? 1,
        message: typeof error.message === "string" ? error.message : String(error),
        stack: typeof error.stack === "string" ? error.stack : null,
        cause: error.cause ? parseError(error.cause) : null
    };
}

export function safeSerializeError(error) {
    try {
        return parseError(error);
    } catch {
        return {name: "SerializationError", code: 1, message: "Failed to serialize error data", stack: null};
    }
}

export function deserializeError(errData) {
    if (!errData || typeof errData !== "object") {
        return new Error(String(errData ?? "Unknown error"));
    }
    const error = new Error(errData.message ?? String(errData));
    error.name = errData.name ?? "Error";
    if (errData.stack) error.stack = errData.stack;
    if (errData.code !== undefined) error.code = errData.code;
    if (errData.cause) error.cause = deserializeError(errData.cause);
    return error;
}
//
// module.exports = {
//     parseError,
//     safeSerializeError,
//     deserializeError
// };
