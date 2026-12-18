import type { HostStatusError } from "../api_bindings"

export const APOLLO_APP_TERMINATED_STATUS_CODE = 410
export const DEFAULT_APP_TERMINATED_MESSAGE = "App terminated."

export type HostStatusAction =
    | { type: "gracefulEnd", message: string }
    | { type: "fatal", message: string }

export function parseHostStatusError(text: string): HostStatusError | null {
    if (!text) {
        return null
    }

    try {
        const parsed: unknown = JSON.parse(text)
        if (
            parsed != null &&
            typeof parsed == "object" &&
            "code" in parsed &&
            "reason" in parsed &&
            typeof parsed.code == "number" &&
            Number.isInteger(parsed.code) &&
            typeof parsed.reason == "string"
        ) {
            return {
                code: parsed.code,
                reason: parsed.reason,
            }
        }
    } catch {
        // Ignore non-JSON error payloads
    }

    return null
}

export function formatHostStatusError(error: HostStatusError): string {
    const reason = error.reason.trim()
    if (reason) {
        return `${reason} (status code ${error.code})`
    }
    return `Host returned status code ${error.code}`
}

export function resolveHostStatusAction(error: HostStatusError): HostStatusAction {
    const reason = error.reason.trim()
    if (error.code == APOLLO_APP_TERMINATED_STATUS_CODE) {
        return {
            type: "gracefulEnd",
            message: reason || DEFAULT_APP_TERMINATED_MESSAGE,
        }
    }

    return {
        type: "fatal",
        message: formatHostStatusError(error),
    }
}
