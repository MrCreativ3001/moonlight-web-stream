export const MAX_NATIVE_ALIGNMENT_PAD = 2

export type DevicePixelMeasurement = {
    width: number
    height: number
    dpr: number | null
}

export type StreamRect = DOMRect & {
    padRight?: number
    padBottom?: number
}

export type StreamRectLike = {
    left: number
    top: number
    width: number
    height: number
    padRight?: number
    padBottom?: number
}

export type ResizeObserverBoxSizeLike = {
    readonly inlineSize: number
    readonly blockSize: number
}

export type ResizeObserverEntryLike = {
    readonly devicePixelContentBoxSize?: ReadonlyArray<ResizeObserverBoxSizeLike>
    readonly contentRect?: {
        readonly width: number
        readonly height: number
    }
}

const VIEWPORT_PROBE_STYLE = [
    "position:fixed",
    "inset:0",
    "top:0",
    "left:0",
    "width:100%",
    "height:100%",
    "margin:0",
    "padding:0",
    "border:0",
    "pointer-events:none",
    "visibility:hidden",
    "contain:strict",
    "writing-mode:horizontal-tb",
    "z-index:-2147483648",
].join(";")

/**
 * Normalize window.devicePixelRatio to a positive finite number (defaulting to 1).
 */
export function normalizePixelRatio(pixelRatio: number): number {
    return Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1
}

/**
 * Build a tolerance-bounded resolution media query around the given DPR so
 * fractional DPRs (e.g. ChromeOS 2560/2327, Windows 125%/175%) reliably match
 * despite CSS dppx/dpi float rounding, while guaranteeing minDpr <= dpr <= maxDpr.
 */
export function buildDprMediaQuery(devicePixelRatio: number): string {
    const dpr = normalizePixelRatio(devicePixelRatio)
    const minDpr = Math.max(0.000001, Number((dpr - 0.001).toFixed(6)))
    const maxDpr = Math.max(minDpr, Number((dpr + 0.001).toFixed(6)))
    return `(min-resolution: ${minDpr}dppx) and (max-resolution: ${maxDpr}dppx)`
}

/**
 * Round a positive dimension down to the nearest even integer (minimum 2) so
 * 4:2:0 hardware video encoders never receive odd dimensions. Returns 0 for
 * non-positive or non-finite inputs.
 */
export function toEvenDimension(value: number): number {
    if (!Number.isFinite(value) || value <= 0) {
        return 0
    }
    return Math.max(2, Math.floor(value / 2) * 2)
}

/**
 * Extract integer physical pixel dimensions from a ResizeObserverEntry,
 * preferring devicePixelContentBoxSize when supported by the browser.
 */
export function extractDevicePixelSize(
    entry: ResizeObserverEntryLike | null | undefined,
    devicePixelRatio: number,
): { width: number, height: number } {
    if (entry?.devicePixelContentBoxSize && entry.devicePixelContentBoxSize.length > 0) {
        const box = entry.devicePixelContentBoxSize[0]
        const w = box ? box.inlineSize : 0
        const h = box ? box.blockSize : 0
        return {
            width: Number.isFinite(w) && w > 0 ? Math.round(w) : 0,
            height: Number.isFinite(h) && h > 0 ? Math.round(h) : 0,
        }
    }

    if (entry?.contentRect) {
        const dpr = normalizePixelRatio(devicePixelRatio)
        const w = entry.contentRect.width
        const h = entry.contentRect.height
        return {
            width: Number.isFinite(w) && w > 0 ? Math.round(w * dpr) : 0,
            height: Number.isFinite(h) && h > 0 ? Math.round(h * dpr) : 0,
        }
    }

    return { width: 0, height: 0 }
}

/**
 * Resolve current physical pixel dimensions, ignoring cached ResizeObserver values
 * if window.devicePixelRatio has changed since the last observation.
 */
export function resolveObservedDevicePixelSize(
    observedWidth: number,
    observedHeight: number,
    observedDpr: number | null,
    currentDpr: number,
    cssWidth: number,
    cssHeight: number,
): { width: number, height: number } {
    const dpr = normalizePixelRatio(currentDpr)
    const safeCssW = Number.isFinite(cssWidth) && cssWidth > 0 ? cssWidth : 0
    const safeCssH = Number.isFinite(cssHeight) && cssHeight > 0 ? cssHeight : 0
    const dprMatches =
        observedDpr !== null &&
        Number.isFinite(observedDpr) &&
        observedDpr > 0 &&
        Math.abs(observedDpr - dpr) < 1e-6
    const hasObservedW = dprMatches && Number.isFinite(observedWidth) && observedWidth > 0
    const hasObservedH = dprMatches && Number.isFinite(observedHeight) && observedHeight > 0
    return {
        width: hasObservedW ? Math.round(observedWidth) : Math.round(safeCssW * dpr),
        height: hasObservedH ? Math.round(observedHeight) : Math.round(safeCssH * dpr),
    }
}

/**
 * Create and mount a hidden position:fixed viewport probe element so ResizeObserver
 * and getBoundingClientRect() measure the exact layout viewport box independent of
 * documentElement height, body margins, scrollbars, overlays, or writing-mode.
 */
export function createViewportProbe(doc: Document = document): HTMLDivElement | null {
    if (typeof doc?.createElement !== "function") {
        return null
    }
    const parent = doc.body ?? doc.documentElement
    if (!parent || typeof parent.appendChild !== "function") {
        return null
    }
    const probe = doc.createElement("div")
    probe.setAttribute("aria-hidden", "true")
    probe.style.cssText = VIEWPORT_PROBE_STYLE
    parent.appendChild(probe)
    return probe
}

/**
 * Measure CSS layout viewport dimensions in fractional CSS pixels when available,
 * avoiding integer rounding errors from window.innerWidth / documentElement.clientWidth.
 */
export function getCssViewportSize(
    doc: Pick<Document, "documentElement"> = document,
    win: Pick<Window, "innerWidth" | "innerHeight" | "visualViewport"> = window,
    probe?: Pick<Element, "getBoundingClientRect"> | null,
): { width: number, height: number } {
    if (probe && typeof probe.getBoundingClientRect === "function") {
        const rect = probe.getBoundingClientRect()
        if (Number.isFinite(rect.width) && Number.isFinite(rect.height) && rect.width > 0 && rect.height > 0) {
            return { width: rect.width, height: rect.height }
        }
    }

    const vv = win.visualViewport
    if (vv && Number.isFinite(vv.width) && Number.isFinite(vv.height) && vv.width > 0 && vv.height > 0) {
        const scale = Number.isFinite(vv.scale) ? vv.scale : 1
        const innerH = Number.isFinite(win.innerHeight) ? win.innerHeight : 0
        const unzoomed = Math.abs(scale - 1) <= 1e-3
        const unoccluded = !(innerH > 0 && innerH - vv.height > 2)
        if (unzoomed && unoccluded) {
            return { width: vv.width, height: vv.height }
        }
    }

    const clientW = doc.documentElement?.clientWidth || 0
    const clientH = doc.documentElement?.clientHeight || 0
    const innerW = win.innerWidth || 0
    const innerH = win.innerHeight || 0
    return {
        width: clientW > 0 ? clientW : Math.max(0, innerW),
        height: clientH > 0 ? clientH : Math.max(0, innerH),
    }
}

/**
 * Perform a one-shot ResizeObserver measurement on a fixed viewport probe using
 * device-pixel-content-box when available, falling back to CSS * DPR after timeoutMs.
 */
export function measureViewportDevicePixels(
    doc: Document = document,
    win: Window = window,
    timeoutMs: number = 32,
): Promise<DevicePixelMeasurement> {
    return new Promise(resolve => {
        const probe = createViewportProbe(doc)
        let observer: ResizeObserver | null = null
        let settled = false

        const cleanup = () => {
            observer?.disconnect()
            observer = null
            if (probe && probe.parentNode) {
                probe.parentNode.removeChild(probe)
            }
        }

        const fallback = () => {
            const dpr = normalizePixelRatio(win.devicePixelRatio)
            const css = getCssViewportSize(doc, win, probe)
            const phys = resolveObservedDevicePixelSize(0, 0, null, dpr, css.width, css.height)
            cleanup()
            resolve({ width: phys.width, height: phys.height, dpr: null })
        }

        const observeTarget = probe ?? doc.documentElement
        const ObserverCtor = (win as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver
        if (typeof ObserverCtor !== "function" || !observeTarget) {
            fallback()
            return
        }

        const timer = win.setTimeout(() => {
            if (!settled) {
                settled = true
                fallback()
            }
        }, timeoutMs)

        observer = new ObserverCtor(entries => {
            if (settled || !Array.isArray(entries)) {
                return
            }
            const dpr = normalizePixelRatio(win.devicePixelRatio)
            for (const entry of entries) {
                const size = extractDevicePixelSize(entry as ResizeObserverEntryLike, dpr)
                if (size.width > 0 && size.height > 0) {
                    settled = true
                    win.clearTimeout(timer)
                    cleanup()
                    resolve({ width: size.width, height: size.height, dpr })
                    return
                }
            }
        })

        try {
            observer.observe(observeTarget, { box: "device-pixel-content-box" })
        } catch {
            try {
                observer.observe(observeTarget)
            } catch {
                settled = true
                win.clearTimeout(timer)
                fallback()
            }
        }
    })
}

/**
 * Resolve initial native stream target dimensions, using full screen dimensions
 * when enterFullscreenOnStreamStart is enabled and fullscreen is pending user gesture.
 */
export function resolveInitialNativeStreamTarget(params: {
    isNativeMode: boolean
    enterFullscreenOnStreamStart: boolean
    isFullscreen: boolean
    fullscreenEnabled: boolean
    physicalViewportWidth: number
    physicalViewportHeight: number
    viewportCssWidth: number
    viewportCssHeight: number
    screenCssWidth: number
    screenCssHeight: number
    devicePixelRatio: number
    userAgent?: string
}): { width: number, height: number } {
    const {
        isNativeMode,
        enterFullscreenOnStreamStart,
        isFullscreen,
        fullscreenEnabled,
        physicalViewportWidth,
        physicalViewportHeight,
        viewportCssWidth,
        viewportCssHeight,
        screenCssWidth,
        screenCssHeight,
        devicePixelRatio,
        userAgent,
    } = params

    if (
        isNativeMode &&
        enterFullscreenOnStreamStart &&
        !isFullscreen &&
        fullscreenEnabled &&
        Number.isFinite(screenCssWidth) &&
        Number.isFinite(screenCssHeight) &&
        screenCssWidth > 0 &&
        screenCssHeight > 0 &&
        screenCssWidth >= viewportCssWidth - 1 &&
        screenCssHeight >= viewportCssHeight - 1
    ) {
        const dpr = normalizePixelRatio(devicePixelRatio)
        const isFirefox = typeof userAgent === "string" && userAgent.toLowerCase().includes("firefox")
        const maxScreenOvershoot = Math.max(0, (isFirefox ? 0.5 * dpr : dpr) - 2)
        const width =
            physicalViewportWidth > 0 && Math.abs(screenCssWidth - viewportCssWidth) <= 1
                ? physicalViewportWidth
                : Math.floor(screenCssWidth * dpr - maxScreenOvershoot + 1e-6)
        const height =
            physicalViewportHeight > 0 && Math.abs(screenCssHeight - viewportCssHeight) <= 1
                ? physicalViewportHeight
                : Math.floor(screenCssHeight * dpr - maxScreenOvershoot + 1e-6)
        return { width, height }
    }

    return {
        width: physicalViewportWidth,
        height: physicalViewportHeight,
    }
}

export function resolveCrispImageRendering(userAgent: string): "crisp-edges" | "pixelated" {
    return userAgent.toLowerCase().includes("firefox") ? "crisp-edges" : "pixelated"
}

/**
 * Determine whether the stream surface should be pinned 1:1 to physical device pixels.
 */
export function isNativeOneToOneActive(params: {
    isNativeMode: boolean
    keyboardHeight: number
    isKeyboardVisible?: boolean
    visualViewportScale?: number
    viewportCssHeight?: number
    visualViewportCssHeight?: number
    visualViewportOffsetTop?: number
    visualViewportOffsetLeft?: number
    streamWidth: number
    streamHeight: number
    physicalWidth: number
    physicalHeight: number
}): boolean {
    const {
        isNativeMode,
        keyboardHeight,
        isKeyboardVisible = false,
        visualViewportScale = 1,
        viewportCssHeight = 0,
        visualViewportCssHeight = 0,
        visualViewportOffsetTop = 0,
        visualViewportOffsetLeft = 0,
        streamWidth,
        streamHeight,
        physicalWidth,
        physicalHeight,
    } = params

    if (isKeyboardVisible || keyboardHeight !== 0) {
        return false
    }
    if (!Number.isFinite(visualViewportScale) || Math.abs(visualViewportScale - 1) > 1e-3) {
        return false
    }
    if (
        Number.isFinite(viewportCssHeight) &&
        Number.isFinite(visualViewportCssHeight) &&
        viewportCssHeight > 0 &&
        visualViewportCssHeight > 0 &&
        viewportCssHeight - visualViewportCssHeight > 2
    ) {
        return false
    }
    if (
        (Number.isFinite(visualViewportOffsetTop) && Math.abs(visualViewportOffsetTop) > 1) ||
        (Number.isFinite(visualViewportOffsetLeft) && Math.abs(visualViewportOffsetLeft) > 1)
    ) {
        return false
    }
    if (
        !Number.isFinite(streamWidth) || !Number.isFinite(streamHeight) ||
        !Number.isFinite(physicalWidth) || !Number.isFinite(physicalHeight) ||
        streamWidth <= 0 || streamHeight <= 0 ||
        physicalWidth <= 0 || physicalHeight <= 0
    ) {
        return false
    }

    if (physicalWidth === streamWidth && physicalHeight === streamHeight) {
        return true
    }

    if (!isNativeMode) {
        return false
    }

    const padX = physicalWidth - streamWidth
    const padY = physicalHeight - streamHeight
    return padX >= 0 && padX <= MAX_NATIVE_ALIGNMENT_PAD &&
        padY >= 0 && padY <= MAX_NATIVE_ALIGNMENT_PAD
}

/**
 * Build the 1:1 CSS stream rect (at exact streamWidth/dpr × streamHeight/dpr)
 * along with any 1–2 physical-pixel right/bottom viewport alignment pad.
 */
export function computeNativeStreamRect(params: {
    streamWidth: number
    streamHeight: number
    devicePixelRatio: number
    viewportCssWidth: number
    viewportCssHeight: number
    physicalWidth?: number
    physicalHeight?: number
}): StreamRect {
    const dpr = normalizePixelRatio(params.devicePixelRatio)
    const width = params.streamWidth > 0 ? params.streamWidth / dpr : 0
    const height = params.streamHeight > 0 ? params.streamHeight / dpr : 0
    const maxPadCss = (MAX_NATIVE_ALIGNMENT_PAD / dpr) + 1 + 1e-6

    const effectiveViewportWidth =
        params.physicalWidth != null &&
            Number.isFinite(params.physicalWidth) &&
            params.physicalWidth >= params.streamWidth &&
            params.physicalWidth - params.streamWidth <= MAX_NATIVE_ALIGNMENT_PAD
            ? Math.max(params.viewportCssWidth, Math.ceil(params.physicalWidth / dpr))
            : Math.max(params.viewportCssWidth, Math.ceil(width))

    const effectiveViewportHeight =
        params.physicalHeight != null &&
            Number.isFinite(params.physicalHeight) &&
            params.physicalHeight >= params.streamHeight &&
            params.physicalHeight - params.streamHeight <= MAX_NATIVE_ALIGNMENT_PAD
            ? Math.max(params.viewportCssHeight, Math.ceil(params.physicalHeight / dpr))
            : Math.max(params.viewportCssHeight, Math.ceil(height))

    const padRight = effectiveViewportWidth > width && (effectiveViewportWidth - width) <= maxPadCss
        ? effectiveViewportWidth - width
        : 0
    const padBottom = effectiveViewportHeight > height && (effectiveViewportHeight - height) <= maxPadCss
        ? effectiveViewportHeight - height
        : 0

    let rect: StreamRect
    if (typeof DOMRect === "function") {
        rect = new DOMRect(0, 0, width, height) as StreamRect
    } else {
        rect = {
            x: 0,
            y: 0,
            left: 0,
            top: 0,
            width,
            height,
            right: width,
            bottom: height,
            toJSON() {
                return { x: 0, y: 0, left: 0, top: 0, width, height, right: width, bottom: height }
            },
        } as StreamRect
    }
    rect.padRight = padRight
    rect.padBottom = padBottom
    return rect
}

/**
 * Normalize pointer client coordinates into [0, 1] over the stream surface while
 * clamping clicks/moves in any 1–2px native alignment pad to the right/bottom edge.
 */
export function calcNormalizedStreamPosition(
    clientX: number,
    clientY: number,
    rect: StreamRectLike,
): [number, number] | null {
    if (
        !Number.isFinite(clientX) || !Number.isFinite(clientY) ||
        !Number.isFinite(rect.width) || !Number.isFinite(rect.height) ||
        rect.width <= 0 || rect.height <= 0
    ) {
        return null
    }

    const padRight = rect.padRight && rect.padRight > 0 ? rect.padRight : 0
    const padBottom = rect.padBottom && rect.padBottom > 0 ? rect.padBottom : 0

    const maxX = rect.left + rect.width + padRight
    const maxY = rect.top + rect.height + padBottom
    if (clientX < rect.left || clientX > maxX || clientY < rect.top || clientY > maxY) {
        return null
    }

    const x = Math.min(1.0, Math.max(0.0, (clientX - rect.left) / rect.width))
    const y = Math.min(1.0, Math.max(0.0, (clientY - rect.top) / rect.height))
    return [x, y]
}
