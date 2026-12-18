import test from "node:test"
import assert from "node:assert/strict"
import {
    APOLLO_APP_TERMINATED_STATUS_CODE,
    DEFAULT_APP_TERMINATED_MESSAGE,
    formatHostStatusError,
    parseHostStatusError,
    resolveHostStatusAction,
} from "../web/stream/host_status.ts"

test("parseHostStatusError parses valid HostStatusError JSON and rejects invalid payloads", () => {
    assert.deepEqual(
        parseHostStatusError(JSON.stringify({ code: 410, reason: "App terminated." })),
        { code: 410, reason: "App terminated." },
    )
    assert.deepEqual(
        parseHostStatusError(JSON.stringify({ code: 400, reason: "An app is already running on this host" })),
        { code: 400, reason: "An app is already running on this host" },
    )

    assert.equal(parseHostStatusError(""), null)
    assert.equal(parseHostStatusError("host not found"), null)
    assert.equal(parseHostStatusError("<html>502 Bad Gateway</html>"), null)
    assert.equal(parseHostStatusError(JSON.stringify({ code: "410", reason: "App terminated." })), null)
    assert.equal(parseHostStatusError(JSON.stringify({ code: 4.5, reason: "Bad code" })), null)
    assert.equal(parseHostStatusError(JSON.stringify({ code: 400 })), null)
    assert.equal(parseHostStatusError("null"), null)
})

test("formatHostStatusError formats non-empty and empty host reasons", () => {
    assert.equal(
        formatHostStatusError({ code: 400, reason: "An app is already running on this host" }),
        "An app is already running on this host (status code 400)",
    )
    assert.equal(
        formatHostStatusError({ code: 503, reason: "  " }),
        "Host returned status code 503",
    )
    assert.equal(
        formatHostStatusError({ code: 403, reason: "" }),
        "Host returned status code 403",
    )
})

test("resolveHostStatusAction treats Apollo 410 as graceful end and other codes as fatal", () => {
    assert.deepEqual(
        resolveHostStatusAction({
            code: APOLLO_APP_TERMINATED_STATUS_CODE,
            reason: "App terminated.",
        }),
        {
            type: "gracefulEnd",
            message: "App terminated.",
        },
    )

    assert.deepEqual(
        resolveHostStatusAction({
            code: APOLLO_APP_TERMINATED_STATUS_CODE,
            reason: "   ",
        }),
        {
            type: "gracefulEnd",
            message: DEFAULT_APP_TERMINATED_MESSAGE,
        },
    )

    assert.deepEqual(
        resolveHostStatusAction({
            code: 400,
            reason: "An app is already running on this host",
        }),
        {
            type: "fatal",
            message: "An app is already running on this host (status code 400)",
        },
    )

    assert.deepEqual(
        resolveHostStatusAction({
            code: 503,
            reason: "Failed to initialize video capture/encoding",
        }),
        {
            type: "fatal",
            message: "Failed to initialize video capture/encoding (status code 503)",
        },
    )
})
