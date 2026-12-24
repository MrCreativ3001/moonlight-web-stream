import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import vm from "node:vm"
import ts from "typescript"

// Run the actual TypeScript modules with browser/transport dependencies isolated.
function load(file, { globals = {}, requireMocks = {} } = {}) {
    const exports = {}
    const source = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }).outputText

    const defaultRequire = id => {
        if (id in requireMocks) {
            return requireMocks[id]
        }
        return {
            ControlPacket_Tags: { ServerTermination: "ServerTermination", HdrMode: "HdrMode" },
            TerminationReason_Tags: { Long: "Long", Short: "Short" },
            VideoFormats: {},
            apiWebRTCConfiguration: async () => ({ iceServers: [] }),
            apiWebRTCOffer: async () => ({ answerSdp: "", location: "/webrtc/session" }),
            buildUrl: path => `/moonlight${path}`,
            getCurrentLanguage: () => "en",
            getTranslations: () => ({
                common: { missingModalParent: "missing parent", missingModalOverlay: "missing overlay" },
                modal: { ok: "OK", cancel: "Cancel" },
            }),
            showNotification: () => {},
            wait: () => new Promise(() => {}),
        }
    }

    vm.runInNewContext(source, {
        exports,
        require: defaultRequire,
        CustomEvent,
        Event,
        EventTarget,
        AbortController,
        AbortSignal,
        console,
        ...globals,
    }, { filename: file })
    return exports
}

function makeFakeElement(tagName = "div") {
    const listeners = new Map()
    const classes = new Set()
    return {
        tagName,
        innerText: "",
        children: [],
        classList: {
            add: name => classes.add(name),
            remove: name => classes.delete(name),
            contains: name => classes.has(name),
        },
        appendChild(child) {
            this.children.push(child)
            return child
        },
        removeChild(child) {
            const index = this.children.indexOf(child)
            if (index >= 0) {
                this.children.splice(index, 1)
            }
            return child
        },
        addEventListener(type, listener, options = {}) {
            if (options?.signal?.aborted) {
                return
            }
            const set = listeners.get(type) ?? new Set()
            const entry = { listener, once: Boolean(options?.once) }
            set.add(entry)
            listeners.set(type, set)
            options?.signal?.addEventListener("abort", () => set.delete(entry), { once: true })
        },
        dispatchEvent(event) {
            for (const entry of [...(listeners.get(event.type) ?? [])]) {
                if (entry.once) {
                    listeners.get(event.type)?.delete(entry)
                }
                entry.listener(event)
            }
            return true
        },
    }
}

function loadModalModule() {
    const modalOverlay = makeFakeElement("div")
    modalOverlay.classList.add("modal-disabled")
    const modalParent = makeFakeElement("div")
    const notifications = []

    const document = {
        getElementById(id) {
            if (id == "modal-overlay") return modalOverlay
            if (id == "modal-parent") return modalParent
            return null
        },
        createElement: tag => makeFakeElement(tag),
    }

    const mod = load("web/component/modal/index.ts", {
        globals: { document },
        requireMocks: {
            "../index": {},
            "../notification": { showNotification: msg => notifications.push(msg) },
            "../../i18n": {
                getCurrentLanguage: () => "en",
                getTranslations: () => ({
                    common: { missingModalParent: "missing parent", missingModalOverlay: "missing overlay" },
                    modal: { ok: "OK", cancel: "Cancel" },
                }),
            },
            "./form": { FormModal: class {} },
        },
    })

    return { ...mod, modalOverlay, modalParent, notifications }
}

const { Stream } = load("web/stream/index.ts")
const { WebSocketTransport } = load("web/stream/transport/web_socket.ts", {
    requireMocks: {
        "../../api": {},
        "../../api_bindings": {},
        "../../uniffi/moonlight_common_bindings": { InputBatcher: class {} },
        "../../util": { globalObject: () => globalThis },
        "../pipeline": {},
        "../pipeline/pipes": {},
        "../video": {},
        "./index": { generateControlPacketConfig: () => ({}) },
    },
})
const { WebRTCTransport } = load("web/stream/transport/webrtc.ts", {
    requireMocks: {
        "../../api": {},
        "../../api_bindings": {},
        "../../uniffi/moonlight_common_bindings": {},
        "../../util": { globalObject: () => globalThis, wait: async () => {} },
        "../buffer": { I16_MAX: 32767, U16_MAX: 65535, U8_MAX: 255 },
        "../gamepad": {},
        "../pipeline": {},
        "./index": { generateControlPacketConfig: () => ({}) },
    },
})

function makeStream(transportType = "auto") {
    const stream = Object.create(Stream.prototype)
    const events = [], logs = []
    let closes = 0, fallbacks = 0
    Object.assign(stream, {
        api: {},
        hostId: 1,
        appId: 2,
        settings: { dataTransport: transportType, videoSize: "1080p", videoCodec: "h264", fps: 60, bitrate: 10000, hdr: false, playAudioLocal: false, microphone: false },
        permissions: { allow_transport_webrtc: true, allow_transport_websockets: true },
        streamerSize: [1920, 1080],
        stopped: false,
        stopPromise: null,
        transportOverride: null,
        transport: { close: async () => { closes++ } },
        eventTarget: new EventTarget(),
        input: { onReceivePacket: () => {}, setControlStream: () => {} },
        stats: { setTransport: () => {} },
        logger: { debug: () => {} },
        debugLog: (message, additional) => logs.push({ message, additional }),
        tryWebSocketTransport: async () => { fallbacks++; return "failed" },
    })
    stream.boundReceivePacket = stream.onReceivePacket.bind(stream)
    stream.addInfoListener(event => events.push({ ...event.detail }))
    return { stream, events, logs, closes: () => closes, fallbacks: () => fallbacks }
}

const termination = (code, tag = "Long") => ({
    tag: "ServerTermination",
    inner: { reason: { tag, inner: [code] } },
})

for (const transport of ["auto", "webrtc", "websocket"]) {
    test(`${transport}: graceful host termination dispatches streamEnded once without fatal loss or fallback`, async () => {
        const state = makeStream(transport)
        const end = async () => {
            state.stream.onReceivePacket(termination(0x80030023))
            state.stream.onReceivePacket(termination(0x80030023))
            return "failed"
        }
        state.stream.tryWebRTCTransport = end
        if (transport == "websocket") {
            state.stream.tryWebSocketTransport = end
        }

        await state.stream.startConnection()
        await state.stream.stop() // beforeunload must not close the transport twice

        assert.deepEqual(state.events, [{
            type: "streamEnded",
            graceful: true,
            message: "The host ended the stream gracefully.",
        }])
        assert.equal(state.closes(), 1)
        assert.equal(state.fallbacks(), 0)
        assert.equal(state.logs.filter(x => x.additional?.type?.startsWith("fatal")).length, 0)
    })
}

test("ungraceful host termination dispatches streamEnded(graceful=false) without connection-lost fatal", async () => {
    const state = makeStream()
    state.stream.tryWebRTCTransport = async () => {
        state.stream.onReceivePacket(termination(0x800e9403))
        return "failed"
    }

    await state.stream.startConnection()

    assert.deepEqual(state.events, [{
        type: "streamEnded",
        graceful: false,
        message: "The host ended the stream (code 0x800e9403)",
    }])
    assert.equal(state.closes(), 1)
    assert.equal(state.fallbacks(), 0)
    assert.equal(state.logs.filter(x => x.additional?.type?.startsWith("fatal")).length, 0)
})

test("WAN failure keeps the viewer open and reports a lost connection", async () => {
    const state = makeStream()
    state.stream.tryWebRTCTransport = async () => "failed"

    await state.stream.startConnection()

    assert.deepEqual(state.events, [])
    assert.equal(state.fallbacks(), 0)
    assert.match(state.logs.find(x => x.additional?.type == "fatal").message, /connection was lost/)
})

test("initial WebRTC failure still falls back to WebSocket", async () => {
    const state = makeStream()
    state.stream.tryWebRTCTransport = async () => "failednoconnect"

    await state.stream.startConnection()

    assert.equal(state.fallbacks(), 1)
    assert.deepEqual(state.events, [])
})

test("manual exit during initial WebRTC negotiation suppresses fallback and fatal modal", async () => {
    const state = makeStream()
    state.stream.tryWebRTCTransport = async () => {
        await state.stream.stop()
        return "failednoconnect"
    }

    await state.stream.startConnection()

    assert.equal(state.fallbacks(), 0)
    assert.equal(state.logs.filter(x => x.additional?.type?.startsWith("fatal")).length, 0)
})

test("manual exit during WebRTC offer setup aborts before WebSocket fallback or offer request", async () => {
    let offerCalls = 0
    let fallbackCalls = 0
    const logs = []
    const { Stream: IsolatedStream } = load("web/stream/index.ts", {
        requireMocks: {
            "../api": {
                apiWebRTCConfiguration: async () => {
                    await stream.stop()
                    return { iceServers: [] }
                },
                apiWebRTCOffer: async () => {
                    offerCalls++
                    return { answerSdp: "", location: "/webrtc/1" }
                },
            },
            "../component/index": {},
            "../component/settings_menu": {},
            "../uniffi/moonlight_common_bindings": {
                ControlPacket_Tags: { ServerTermination: "ServerTermination", HdrMode: "HdrMode" },
                TerminationReason_Tags: { Long: "Long", Short: "Short" },
                VideoFormats: {},
            },
            "../util": { wait: () => new Promise(() => {}) },
            "./audio/index": {},
            "./input": { defaultStreamInputConfig: () => ({}), StreamInput: class {} },
            "./log": { Logger: class { addInfoListener() {} } },
            "./pipeline/index": {},
            "./stats": { StreamStats: class { setTransport() {} } },
            "./transport/index": {},
            "./transport/web_socket": { WebSocketTransport: class {} },
            "./transport/webrtc": { WebRTCTransport: class {} },
            "./video": { allVideoCodecs: () => ({}), andVideoCodecs: () => ({}), emptyVideoCodecs: () => ({}), hasAnyCodec: () => true },
            "./video/index": {},
            "./video/pipeline": {},
            "../api_bindings": {},
            "./audio/pipeline": {},
            "./audio/microphone_pipe": {},
            "../component/notification": { showNotification: () => {} },
        },
    })

    const stream = Object.create(IsolatedStream.prototype)
    Object.assign(stream, {
        api: {},
        settings: { dataTransport: "auto" },
        permissions: { allow_transport_webrtc: true, allow_transport_websockets: true },
        stopped: false,
        stopPromise: null,
        transportOverride: null,
        transport: null,
        eventTarget: new EventTarget(),
        debugLog: (message, additional) => logs.push({ message, additional }),
        tryWebSocketTransport: async () => { fallbackCalls++; return "failed" },
    })

    await stream.startConnection()

    assert.equal(offerCalls, 0)
    assert.equal(fallbackCalls, 0)
    assert.equal(logs.filter(x => x.additional?.type?.startsWith("fatal")).length, 0)
})

test("MessageModal resolves cleanly when aborted by another showModal and leaves new modal visible", async () => {
    const modalMod = loadModalModule()
    let resolvedFirst = false
    const firstPromise = modalMod.showMessage("The host ended the stream gracefully.").then(() => {
        resolvedFirst = true
    })

    // Simulate a second modal interrupting MessageModal before the user clicks OK.
    let finishSecond = null
    const secondModal = {
        root: makeFakeElement("div"),
        mount(parent) { parent.appendChild(this.root) },
        unmount(parent) { parent.removeChild(this.root) },
        onFinish() {
            return new Promise(resolve => { finishSecond = resolve })
        },
    }
    const secondPromise = modalMod.showModal(secondModal)

    await firstPromise
    assert.equal(resolvedFirst, true)
    assert.equal(modalMod.modalOverlay.classList.contains("modal-disabled"), false)
    assert.deepEqual(modalMod.modalParent.children, [secondModal.root])

    finishSecond()
    await secondPromise
    assert.equal(modalMod.modalOverlay.classList.contains("modal-disabled"), true)
})

test("MessageModal with external AbortSignal also resolves when superseded by showModal", async () => {
    const modalMod = loadModalModule()
    const external = new AbortController()
    let resolved = false

    const firstPromise = modalMod.showMessage("Pair pin", { signal: external.signal }).then(() => {
        resolved = true
    })

    await modalMod.showModal(null)
    await firstPromise

    assert.equal(resolved, true)
    assert.equal(modalMod.modalOverlay.classList.contains("modal-disabled"), true)
})

test("graceful ServerTermination keeps MessageModal open until OK instead of clobbering with ConnectionInfoModal", async () => {
    const modalMod = loadModalModule()
    const state = makeStream("webrtc")
    let exited = false
    let connectionInfoOpened = false

    state.stream.addInfoListener(async event => {
        const data = event.detail
        if (data.type == "streamEnded" && data.graceful) {
            await modalMod.showMessage(data.message ?? "The stream was gracefully closed!")
            exited = true
        } else if (data.type == "addDebugLine" && data.additional?.type?.startsWith("fatal")) {
            connectionInfoOpened = true
            await modalMod.showModal({
                root: makeFakeElement("div"),
                mount() {},
                unmount() {},
                onFinish: () => new Promise(() => {}),
            })
        }
    })

    let resolveClose
    const onClose = new Promise(resolve => { resolveClose = resolve })
    state.stream.transport = {
        close: async () => {
            resolveClose("failed")
        },
    }
    state.stream.tryWebRTCTransport = async () => {
        state.stream.onReceivePacket(termination(0x80030023))
        return await onClose
    }

    await state.stream.startConnection()
    // Let any microtask continuations settle before checking modal state.
    await new Promise(resolve => setTimeout(resolve, 0))

    assert.equal(connectionInfoOpened, false)
    assert.equal(exited, false)
    assert.equal(modalMod.modalOverlay.classList.contains("modal-disabled"), false)
    assert.equal(modalMod.modalParent.children[0].innerText, "The host ended the stream gracefully.")

    // Clicking OK on MessageModal exits the viewer.
    modalMod.modalParent.children[1].dispatchEvent(new Event("click"))
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(exited, true)
    assert.equal(modalMod.modalOverlay.classList.contains("modal-disabled"), true)
})

test("WebSocketTransport.close dispatches onclose only once", async () => {
    const transport = Object.create(WebSocketTransport.prototype)
    const closedReasons = []
    Object.assign(transport, {
        ws: { close() {} },
        wasConnected: true,
        dispatchedClosed: false,
        onclose: reason => closedReasons.push(reason),
    })

    await transport.close()
    await transport.close()

    assert.deepEqual(closedReasons, ["failed"])
})

test("WebRTCTransport.close dispatches onclose immediately even if peer does not emit connectionstatechange", async () => {
    const transport = Object.create(WebRTCTransport.prototype)
    const closedReasons = []
    Object.assign(transport, {
        peer: { close() {}, connectionState: "closed" },
        wasConnected: false,
        dispatchedClosed: false,
        iceCandidateSendTimer: null,
        location: null,
        onclose: reason => closedReasons.push(reason),
    })

    await transport.close()
    await transport.close()

    assert.deepEqual(closedReasons, ["failednoconnect"])
})
