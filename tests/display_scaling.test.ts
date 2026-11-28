import test from "node:test"
import assert from "node:assert/strict"
import {
    buildDprMediaQuery,
    calcNormalizedStreamPosition,
    computeNativeStreamRect,
    createViewportProbe,
    extractDevicePixelSize,
    getCssViewportSize,
    isNativeOneToOneActive,
    MAX_NATIVE_ALIGNMENT_PAD,
    measureViewportDevicePixels,
    normalizePixelRatio,
    resolveCrispImageRendering,
    resolveInitialNativeStreamTarget,
    resolveObservedDevicePixelSize,
    toEvenDimension,
} from "../web/stream/display_scaling.ts"
import { formatErrorEventMessage, isBenignResizeObserverError } from "../web/util.ts"

test("normalizePixelRatio handles invalid and fractional DPR values", () => {
    assert.equal(normalizePixelRatio(2), 2)
    assert.equal(normalizePixelRatio(1.25), 1.25)
    assert.equal(normalizePixelRatio(0), 1)
    assert.equal(normalizePixelRatio(-1), 1)
    assert.equal(normalizePixelRatio(Number.NaN), 1)
    assert.equal(normalizePixelRatio(Number.POSITIVE_INFINITY), 1)
})

test("buildDprMediaQuery builds valid min <= dpr <= max dppx queries across all positive DPRs", () => {
    assert.equal(
        buildDprMediaQuery(2560 / 2327),
        "(min-resolution: 1.099129dppx) and (max-resolution: 1.101129dppx)",
    )
    assert.equal(
        buildDprMediaQuery(1.25),
        "(min-resolution: 1.249dppx) and (max-resolution: 1.251dppx)",
    )
    assert.equal(
        buildDprMediaQuery(0.0005),
        "(min-resolution: 0.000001dppx) and (max-resolution: 0.0015dppx)",
    )
})

test("toEvenDimension rounds odd positive values to mod-2 and returns 0 for non-positive inputs", () => {
    assert.equal(toEvenDimension(2560), 2560)
    assert.equal(toEvenDimension(1449), 1448)
    assert.equal(toEvenDimension(1080), 1080)
    assert.equal(toEvenDimension(1391), 1390)
    assert.equal(toEvenDimension(1), 2)
    assert.equal(toEvenDimension(0), 0)
    assert.equal(toEvenDimension(-10), 0)
    assert.equal(toEvenDimension(Number.NaN), 0)
})

test("extractDevicePixelSize prefers devicePixelContentBoxSize and falls back to contentRect * dpr", () => {
    assert.deepEqual(
        extractDevicePixelSize(
            {
                devicePixelContentBoxSize: [{ inlineSize: 2560, blockSize: 1449 }],
                contentRect: { width: 1391, height: 787 },
            },
            1.84,
        ),
        { width: 2560, height: 1449 },
    )

    assert.deepEqual(
        extractDevicePixelSize(
            {
                contentRect: { width: 1391.3, height: 787.5 },
            },
            1.84,
        ),
        { width: 2560, height: 1449 },
    )

    assert.deepEqual(extractDevicePixelSize(null, 2), { width: 0, height: 0 })
})

test("resolveObservedDevicePixelSize discards stale or unverified observer values when DPR changes or is null", () => {
    assert.deepEqual(
        resolveObservedDevicePixelSize(2560, 1449, 1.84, 1.8400002, 1391, 788),
        { width: 2560, height: 1449 },
    )
    assert.deepEqual(
        resolveObservedDevicePixelSize(2560, 1449, 1.84, 1.0, 1920, 1080),
        { width: 1920, height: 1080 },
    )
    // Timeout fallback (observedDpr === null) must not freeze stale dimensions when viewport resizes
    assert.deepEqual(
        resolveObservedDevicePixelSize(2560, 1440, null, 1.0, 1280, 720),
        { width: 1280, height: 720 },
    )
})

test("createViewportProbe and measureViewportDevicePixels observe a dedicated fixed probe and clean it up", async () => {
    const children: unknown[] = []
    const mockProbe = {
        style: { cssText: "" },
        parentNode: null as { removeChild: (el: unknown) => void } | null,
        setAttribute(_k: string, _v: string) { },
        getBoundingClientRect() {
            return { width: 1706.6666667, height: 960 }
        },
    }
    const mockBody = {
        appendChild(el: typeof mockProbe) {
            children.push(el)
            el.parentNode = mockBody
        },
        removeChild(el: unknown) {
            const idx = children.indexOf(el)
            if (idx >= 0) {
                children.splice(idx, 1)
            }
        },
    }
    const mockDoc = {
        body: mockBody,
        documentElement: { clientWidth: 1707, clientHeight: 16 }, // simulates collapsed moonlight.css root
        createElement(_tag: string) {
            return mockProbe
        },
    } as unknown as Document

    const created = createViewportProbe(mockDoc)
    assert.ok(created)
    assert.equal(children.length, 1)
    assert.ok(mockProbe.style.cssText.includes("position:fixed"))
    assert.ok(mockProbe.style.cssText.includes("writing-mode:horizontal-tb"))
    mockBody.removeChild(created)

    let observedTarget: unknown = null
    class MockResizeObserver {
        private cb: (entries: unknown[]) => void
        constructor(cb: (entries: unknown[]) => void) {
            this.cb = cb
        }
        observe(el: unknown, opts?: { box?: string }) {
            observedTarget = el
            assert.equal(opts?.box, "device-pixel-content-box")
            this.cb([{ devicePixelContentBoxSize: [{ inlineSize: 2560, blockSize: 1440 }] }])
        }
        disconnect() { }
    }

    const mockWin = {
        devicePixelRatio: 1.5,
        innerWidth: 1707,
        innerHeight: 960,
        ResizeObserver: MockResizeObserver,
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
    } as unknown as Window

    const measured = await measureViewportDevicePixels(mockDoc, mockWin, 20)
    assert.equal(observedTarget, mockProbe)
    assert.equal(children.length, 0) // temporary probe removed after measurement
    assert.deepEqual(measured, { width: 2560, height: 1440, dpr: 1.5 })

    // Fallback without ResizeObserver uses probe sub-pixel rect (1706.6667 * 1.5 = 2560, NOT 1707 * 1.5 = 2561!)
    const fallbackWin = {
        devicePixelRatio: 1.5,
        innerWidth: 1707,
        innerHeight: 960,
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
    } as unknown as Window
    const fallbackMeasured = await measureViewportDevicePixels(mockDoc, fallbackWin, 5)
    assert.equal(children.length, 0)
    assert.deepEqual(fallbackMeasured, { width: 2560, height: 1440, dpr: null })
})

test("getCssViewportSize prefers sub-pixel probe or unoccluded visualViewport over integer innerWidth", () => {
    // Unoccluded fractional visualViewport at 150% DPR on 2560x1440 -> 1706.6667 (not integer 1707)
    const size = getCssViewportSize(
        { documentElement: { clientWidth: 1707, clientHeight: 960 } } as unknown as Document,
        {
            innerWidth: 1707,
            innerHeight: 960,
            visualViewport: { width: 2560 / 1.5, height: 960, scale: 1 } as VisualViewport,
        } as unknown as Window,
    )
    assert.deepEqual(
        resolveObservedDevicePixelSize(0, 0, null, 1.5, size.width, size.height),
        { width: 2560, height: 1440 },
    )

    // Without probe or visualViewport, prefers clientWidth (excludes scrollbar) over innerWidth
    assert.deepEqual(
        getCssViewportSize(
            { documentElement: { clientWidth: 1375, clientHeight: 780 } } as unknown as Document,
            { innerWidth: 1390, innerHeight: 780 } as unknown as Window,
        ),
        { width: 1375, height: 780 },
    )
})

test("resolveInitialNativeStreamTarget avoids +2px Chromium screen.width ceiling overshoot across fractional DPRs", () => {
    // Maximized window on 2560x1440 @ 150% DPR: width already spans screen -> preserves exact 2560
    assert.deepEqual(
        resolveInitialNativeStreamTarget({
            isNativeMode: true,
            enterFullscreenOnStreamStart: true,
            isFullscreen: false,
            fullscreenEnabled: true,
            physicalViewportWidth: 2560,
            physicalViewportHeight: 1250,
            viewportCssWidth: 2560 / 1.5,
            viewportCssHeight: 1250 / 1.5,
            screenCssWidth: Math.ceil(2560 / 1.5), // 1707
            screenCssHeight: Math.ceil(1440 / 1.5), // 960
            devicePixelRatio: 1.5,
        }),
        { width: 2560, height: 1440 },
    )

    // Non-maximized window on 1920x1080 @ 175% DPR (Chromium ceil: 1098x618, 1098*1.75=1921.5 -> floor 1921 -> toEven 1920)
    const target175 = resolveInitialNativeStreamTarget({
        isNativeMode: true,
        enterFullscreenOnStreamStart: true,
        isFullscreen: false,
        fullscreenEnabled: true,
        physicalViewportWidth: 1400,
        physicalViewportHeight: 900,
        viewportCssWidth: 800,
        viewportCssHeight: 514,
        screenCssWidth: Math.ceil(1920 / 1.75), // 1098
        screenCssHeight: Math.ceil(1080 / 1.75), // 618
        devicePixelRatio: 1.75,
    })
    assert.deepEqual(
        [toEvenDimension(target175.width), toEvenDimension(target175.height)],
        [1920, 1080],
    )

    // Maximized Android 2400x1080 @ 2.625x DPR: preserves exact spanning axes and avoids >2x ceil overshoot
    const target2625 = resolveInitialNativeStreamTarget({
        isNativeMode: true,
        enterFullscreenOnStreamStart: true,
        isFullscreen: false,
        fullscreenEnabled: true,
        physicalViewportWidth: 2400,
        physicalViewportHeight: 960,
        viewportCssWidth: 2400 / 2.625,
        viewportCssHeight: 960 / 2.625,
        screenCssWidth: Math.ceil(2400 / 2.625), // 915
        screenCssHeight: Math.ceil(1080 / 2.625), // 412 -> 412*2.625 - 0.625 = 1080.875 -> floor 1080
        devicePixelRatio: 2.625,
    })
    assert.deepEqual(
        [toEvenDimension(target2625.width), toEvenDimension(target2625.height)],
        [2400, 1080],
    )

    // High-DPR (> 2.0x) non-spanning windows where ceil(P / dpr) * dpr >= P + 2 without overshoot guard
    for (const [panelW, panelH, dpr] of [
        [2560, 1600, 2.25],
        [2560, 1440, 2.625],
        [2560, 1440, 3.0],
        [1920, 1080, 2.75],
    ] as const) {
        const target = resolveInitialNativeStreamTarget({
            isNativeMode: true,
            enterFullscreenOnStreamStart: true,
            isFullscreen: false,
            fullscreenEnabled: true,
            physicalViewportWidth: 1200,
            physicalViewportHeight: 800,
            viewportCssWidth: 1200 / dpr,
            viewportCssHeight: 800 / dpr,
            screenCssWidth: Math.ceil(panelW / dpr),
            screenCssHeight: Math.ceil(panelH / dpr),
            devicePixelRatio: dpr,
        })
        const streamW = toEvenDimension(target.width)
        const streamH = toEvenDimension(target.height)
        assert.ok(panelW >= streamW && panelW - streamW <= MAX_NATIVE_ALIGNMENT_PAD, `${panelW}@${dpr} -> ${streamW}`)
        assert.ok(panelH >= streamH && panelH - streamH <= MAX_NATIVE_ALIGNMENT_PAD, `${panelH}@${dpr} -> ${streamH}`)
    }

    // Firefox Android 3.5x QHD+ (3120x1440 / 2560x1440) where Gecko uses Math.round(P / dpr)
    const ffUa = "Mozilla/5.0 (Android 14; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0"
    const targetFirefox35 = resolveInitialNativeStreamTarget({
        isNativeMode: true,
        enterFullscreenOnStreamStart: true,
        isFullscreen: false,
        fullscreenEnabled: true,
        physicalViewportWidth: 3120,
        physicalViewportHeight: 1200,
        viewportCssWidth: 3120 / 3.5,
        viewportCssHeight: 1200 / 3.5,
        screenCssWidth: Math.round(3120 / 3.5), // 891
        screenCssHeight: Math.round(1440 / 3.5), // 411
        devicePixelRatio: 3.5,
        userAgent: ffUa,
    })
    assert.deepEqual(
        [toEvenDimension(targetFirefox35.width), toEvenDimension(targetFirefox35.height)],
        [3120, 1438], // padY = 1440 - 1438 = 2 <= MAX_NATIVE_ALIGNMENT_PAD
    )

    assert.deepEqual(
        resolveInitialNativeStreamTarget({
            isNativeMode: true,
            enterFullscreenOnStreamStart: false,
            isFullscreen: false,
            fullscreenEnabled: true,
            physicalViewportWidth: 2560,
            physicalViewportHeight: 1250,
            viewportCssWidth: 1706.67,
            viewportCssHeight: 833.33,
            screenCssWidth: 1707,
            screenCssHeight: 960,
            devicePixelRatio: 1.5,
        }),
        { width: 2560, height: 1250 },
    )
})

test("isNativeOneToOneActive handles native pad, mismatched resumed sessions, zoom, and OS soft keyboards", () => {
    assert.equal(
        isNativeOneToOneActive({
            isNativeMode: true,
            keyboardHeight: 0,
            streamWidth: 2560,
            streamHeight: 1448,
            physicalWidth: 2560,
            physicalHeight: 1449,
        }),
        true,
    )

    // Resumed host session with mismatched resolution -> false
    assert.equal(
        isNativeOneToOneActive({
            isNativeMode: true,
            keyboardHeight: 0,
            streamWidth: 1920,
            streamHeight: 1080,
            physicalWidth: 2560,
            physicalHeight: 1449,
        }),
        false,
    )

    // Native OS soft keyboard with interactive-widgets=overlays-content (keyboardHeight === 0, visualViewport shrunk) -> false
    assert.equal(
        isNativeOneToOneActive({
            isNativeMode: true,
            keyboardHeight: 0,
            isKeyboardVisible: false,
            viewportCssHeight: 800,
            visualViewportCssHeight: 450,
            streamWidth: 2560,
            streamHeight: 1600,
            physicalWidth: 2560,
            physicalHeight: 1600,
        }),
        false,
    )

    // NativeScreenKeyboard isVisible === true before keyboard animation updates visualViewport -> false
    assert.equal(
        isNativeOneToOneActive({
            isNativeMode: true,
            keyboardHeight: 0,
            isKeyboardVisible: true,
            streamWidth: 2560,
            streamHeight: 1600,
            physicalWidth: 2560,
            physicalHeight: 1600,
        }),
        false,
    )

    // Pinch-zoomed visualViewport -> false
    assert.equal(
        isNativeOneToOneActive({
            isNativeMode: true,
            keyboardHeight: 0,
            visualViewportScale: 1.5,
            streamWidth: 2560,
            streamHeight: 1448,
            physicalWidth: 2560,
            physicalHeight: 1449,
        }),
        false,
    )

    // Exact 0-pad preset match -> active
    assert.equal(
        isNativeOneToOneActive({
            isNativeMode: false,
            keyboardHeight: 0,
            streamWidth: 2560,
            streamHeight: 1440,
            physicalWidth: 2560,
            physicalHeight: 1440,
        }),
        true,
    )

    // Non-native preset with 1px pad -> false
    assert.equal(
        isNativeOneToOneActive({
            isNativeMode: false,
            keyboardHeight: 0,
            streamWidth: 2560,
            streamHeight: 1448,
            physicalWidth: 2560 + MAX_NATIVE_ALIGNMENT_PAD - 1,
            physicalHeight: 1448,
        }),
        false,
    )
})

test("computeNativeStreamRect and calcNormalizedStreamPosition handle 1.5x fractional touch and 3x integer mouse in pad", () => {
    // 2x DPR with 1 physical px bottom pad
    const rect2x = computeNativeStreamRect({
        streamWidth: 2560,
        streamHeight: 1448,
        devicePixelRatio: 2,
        viewportCssWidth: 1280,
        viewportCssHeight: 724.5,
        physicalWidth: 2560,
        physicalHeight: 1449,
    })
    assert.deepEqual(calcNormalizedStreamPosition(640, 362, rect2x), [0.5, 0.5])
    assert.deepEqual(calcNormalizedStreamPosition(640, 724.5, rect2x), [0.5, 1.0])
    assert.equal(calcNormalizedStreamPosition(640, 726, rect2x), null)

    // 1.5x DPR where innerWidth rounded down to 1707 while physical right edge is 2561 / 1.5 = 1707.3333
    const rect15x = computeNativeStreamRect({
        streamWidth: 2560,
        streamHeight: 1440,
        devicePixelRatio: 1.5,
        viewportCssWidth: 1707,
        viewportCssHeight: 960,
        physicalWidth: 2561,
        physicalHeight: 1440,
    })
    assert.deepEqual(calcNormalizedStreamPosition(1707.2, 480, rect15x), [1.0, 0.5])

    // 3x DPR where innerWidth rounded up to 855 for physicalWidth 2564 (streamWidth 2562 -> width = 854.0)
    const rect3x = computeNativeStreamRect({
        streamWidth: 2562,
        streamHeight: 1440,
        devicePixelRatio: 3,
        viewportCssWidth: 855,
        viewportCssHeight: 480,
        physicalWidth: 2564,
        physicalHeight: 1440,
    })
    assert.deepEqual(calcNormalizedStreamPosition(855, 240, rect3x), [1.0, 0.5])

    // 1.75x DPR with 0 physical pad (2560x1440 -> CSS 1462.857x822.857) where integer MouseEvent.clientX/Y rounds to 1463 / 823
    const rect175xZeroPad = computeNativeStreamRect({
        streamWidth: 2560,
        streamHeight: 1440,
        devicePixelRatio: 1.75,
        viewportCssWidth: 2560 / 1.75,
        viewportCssHeight: 1440 / 1.75,
        physicalWidth: 2560,
        physicalHeight: 1440,
    })
    assert.deepEqual(calcNormalizedStreamPosition(1463, 823, rect175xZeroPad), [1.0, 1.0])

    // 2.25x DPR with 1px physical pad and integer innerWidth = 1139 (streamWidth = 2560 -> width = 1137.778)
    const rect225x = computeNativeStreamRect({
        streamWidth: 2560,
        streamHeight: 1440,
        devicePixelRatio: 2.25,
        viewportCssWidth: 1139,
        viewportCssHeight: 640,
        physicalWidth: 2561,
        physicalHeight: 1440,
    })
    assert.deepEqual(calcNormalizedStreamPosition(1139, 320, rect225x), [1.0, 0.5])
})

test("resolveCrispImageRendering selects crisp-edges for Firefox and pixelated otherwise", () => {
    assert.equal(
        resolveCrispImageRendering("Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0"),
        "crisp-edges",
    )
    assert.equal(
        resolveCrispImageRendering("Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"),
        "pixelated",
    )
})

test("formatErrorEventMessage handles ResizeObserver loops, null-prototype objects, plain objects, and empty strings", () => {
    assert.equal(
        isBenignResizeObserverError("ResizeObserver loop completed with undelivered notifications."),
        true,
    )
    assert.equal(
        formatErrorEventMessage(null, "ResizeObserver loop completed with undelivered notifications."),
        null,
    )
    assert.equal(
        formatErrorEventMessage(new Error("ResizeObserver loop limit exceeded")),
        null,
    )
    assert.equal(
        formatErrorEventMessage(null, "Uncaught SyntaxError: Unexpected token"),
        "Uncaught SyntaxError: Unexpected token",
    )
    assert.equal(
        formatErrorEventMessage(new Error("boom"), "Uncaught Error: boom"),
        "Error: boom",
    )
    assert.equal(formatErrorEventMessage("", ""), null)
    assert.equal(formatErrorEventMessage(undefined, ""), null)
    // Null-prototype object must not throw TypeError
    const nullProto = Object.assign(Object.create(null), { code: 42 })
    assert.equal(formatErrorEventMessage(nullProto), '{"code":42}')
    const emptyNullProto = Object.create(null)
    assert.equal(formatErrorEventMessage(emptyNullProto, "Fallback message"), "Fallback message")
})
