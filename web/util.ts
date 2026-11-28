
export function globalObject(): any {
    if (typeof self !== 'undefined') {
        return self
    }

    if (typeof window !== 'undefined') {
        return window
    }

    return globalThis;
}

export function deepEqual(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) {
        return true;
    }

    if (
        a === null ||
        b === null ||
        typeof a !== "object" ||
        typeof b !== "object"
    ) {
        return false;
    }

    if (Array.isArray(a) !== Array.isArray(b)) {
        return false;
    }

    const keysA = Object.keys(a);
    const keysB = Object.keys(b);

    if (keysA.length !== keysB.length) {
        return false;
    }

    for (const key of keysA) {
        if (!Object.prototype.hasOwnProperty.call(b, key)) {
            return false;
        }

        if (
            !deepEqual(
                (a as Record<string, unknown>)[key],
                (b as Record<string, unknown>)[key]
            )
        ) {
            return false;
        }
    }

    return true;
}

export function wait(timeoutMs: number): Promise<void> {
    return new Promise(resolve => {
        globalObject().setTimeout(resolve, timeoutMs)
    })
}

export function download(data: Uint8Array<ArrayBuffer>, filename: string, mime: string = "application/octet-stream") {
    const blob = data instanceof Blob ? data : new Blob([data], { type: mime })
    const url = URL.createObjectURL(blob)

    const a = document.createElement("a")
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()

    URL.revokeObjectURL(url)
}

export function numToHex(n: number): string {
    const hex = n.toString(16)
    return hex.length === 1 ? "0" + hex : hex
}

export function uniffiNow(): bigint {
    return BigInt(Math.trunc(performance.now() * 1_000_000))
}
export function uniffiMillisUntil(until: bigint): number {
    const now = uniffiNow()
    const waitTime = until - now
    if (waitTime <= 0) {
        return 0
    } else {
        // substracting 999 will round down to the  millsecond
        return Number(waitTime) / 1_000_000
    }
}

export function isBenignResizeObserverError(message: string | null | undefined): boolean {
    return typeof message === "string" && message.includes("ResizeObserver loop")
}

export function formatErrorEventMessage(error: unknown, message?: string | null): string | null {
    const fallbackMessage = typeof message === "string" ? message.trim() : ""
    if (isBenignResizeObserverError(fallbackMessage)) {
        return null
    }

    if (error != null) {
        if (error instanceof Error) {
            if (isBenignResizeObserverError(error.message)) {
                return null
            }
            const formatted = error.message ? `${error.name || "Error"}: ${error.message}` : `${error.name || "Error"}`
            const trimmed = formatted.trim()
            if (trimmed.length > 0) {
                return trimmed
            }
        } else if (typeof error === "string") {
            if (isBenignResizeObserverError(error)) {
                return null
            }
            const trimmed = error.trim()
            if (trimmed.length > 0) {
                return trimmed
            }
        } else if (typeof error === "object") {
            const maybeMessage = "message" in error && typeof (error as { message?: unknown }).message === "string"
                ? ((error as { message: string }).message).trim()
                : ""
            if (isBenignResizeObserverError(maybeMessage)) {
                return null
            }
            if (maybeMessage.length > 0) {
                return maybeMessage
            }
            if (fallbackMessage.length > 0) {
                return fallbackMessage
            }
            try {
                const json = JSON.stringify(error)
                if (typeof json === "string" && json !== "{}" && json.trim().length > 0) {
                    return json
                }
            } catch {
                // Ignore circular or non-serializable objects
            }
            try {
                const str = String(error).trim()
                if (str.length > 0 && str !== "[object Object]") {
                    return str
                }
            } catch {
                // Ignore null-prototype objects without toString/valueOf
            }
        } else {
            const str = String(error).trim()
            if (str.length > 0) {
                return str
            }
        }
    }

    return fallbackMessage.length > 0 ? fallbackMessage : null
}
