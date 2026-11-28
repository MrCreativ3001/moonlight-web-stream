import { globalObject } from "../../util"
import { Logger } from "../log"
import { BaseCanvasVideoRenderer } from "../video/canvas"
import { CanvasRenderer, DataVideoRenderer, FrameVideoRenderer, TrackVideoRenderer, UseCanvasResult, VideoDecodeUnit, VideoRendererSetup } from "../video/index"
import { Pipe, PipeInfo } from "./index"
import { addPipePassthrough, DataPipe } from "./pipes"
import { WorkerPipe, WorkerReceiver } from "./worker_pipe"
import { WorkerMessage } from "./worker_types"

class WorkerReceiverPipe implements WorkerReceiver, DataPipe, FrameVideoRenderer, TrackVideoRenderer {
    static async getInfo(): Promise<PipeInfo> {
        return {
            environmentSupported: true
        }
    }

    static readonly type = "workeroutput"

    readonly implementationName: string

    private logger: Logger | null = null
    private base: Pipe

    constructor(base: Pipe, logger?: Logger) {
        this.implementationName = `worker_recv -> ${base.implementationName}`

        this.logger = logger ?? null
        this.base = base

        addPipePassthrough(this, ["setup", "cleanup", "submitFrame", "submitPacket", "setTrack", "submitDecodeUnit"])
    }

    onWorkerMessage(message: WorkerMessage): void {
        if ("call" in message && message.call == "cleanup") {
            this.cleanup()
        } else if ("videoSetup" in message) {
            this.setup(message.videoSetup)
        } else if ("videoFrame" in message) {
            this.submitFrame(message.videoFrame)
        } else if ("data" in message) {
            this.submitData(message.data)
        } else if ("track" in message) {
            this.setTrack(message.track)
        } else if ("videoData" in message) {
            this.submitDecodeUnit(message.videoData)
        }
    }

    getBase(): Pipe {
        return this.base
    }

    // -- Only definition look addPipePassthrough
    setup(_setup: VideoRendererSetup): void { }
    cleanup(): void { }
    submitFrame(_frame: VideoFrame): void { }
    submitData(_buffer: Uint8Array): void { }
    setTrack(_track: MediaStreamTrack): void { }
    submitDecodeUnit(_unit: VideoDecodeUnit): void { }
}
export class WorkerVideoFrameReceivePipe extends WorkerReceiverPipe {
    static readonly pipeName = "WorkerVideoFrameReceivePipe"
    static readonly baseType = "videoframe"
}
export class WorkerDataReceivePipe extends WorkerReceiverPipe {
    static readonly pipeName = "WorkerDataReceivePipe"
    static readonly baseType = "data"
}
export class WorkerVideoDataReceivePipe extends WorkerReceiverPipe {
    static readonly pipeName = "WorkerVideoDataReceivePipe"
    static readonly baseType = "videodata"
}
export class WorkerVideoTrackReceivePipe extends WorkerReceiverPipe {
    static readonly pipeName = "WorkerVideoTrackReceivePipe"
    static readonly baseType = "videotrack"
}

class WorkerSenderPipe implements DataPipe, FrameVideoRenderer, TrackVideoRenderer, DataVideoRenderer {
    static async getInfo(): Promise<PipeInfo> {
        return {
            environmentSupported: true
        }
    }

    static readonly baseType = "workerinput"

    readonly implementationName: string

    protected logger: Logger | null = null
    private base: WorkerPipe

    constructor(base: WorkerPipe, logger?: Logger) {
        this.implementationName = `worker_send -> ${base.implementationName}`
        this.logger = logger ?? null
        this.base = base

        addPipePassthrough(this)
    }

    getBase(): WorkerPipe {
        return this.base
    }

    setup(setup: VideoRendererSetup) {
        this.getBase().onWorkerMessage({ videoSetup: setup })
    }

    submitFrame(videoFrame: VideoFrame): void {
        this.getBase().onWorkerMessage({ videoFrame }, [videoFrame])
    }
    submitData(data: Uint8Array): void {
        // we don't know if we own this data, so we cannot transfer
        this.getBase().onWorkerMessage({ data })
    }
    setTrack(track: MediaStreamTrack): void {
        this.getBase().onWorkerMessage({ track }, [track])
    }
    submitDecodeUnit(unit: VideoDecodeUnit): void {
        this.getBase().onWorkerMessage({ videoData: unit })
    }
}

export class WorkerVideoFrameSendPipe extends WorkerSenderPipe {
    static readonly pipeName = "WorkerVideoFrameSendPipe"
    static readonly type = "videoframe"
}
export class WorkerDataSendPipe extends WorkerSenderPipe {
    static readonly pipeName = "WorkerDataSendPipe"
    static readonly type = "data"
}
export class WorkerVideoDataSendPipe extends WorkerSenderPipe {
    static readonly pipeName = "WorkerVideoDataSendPipe"
    static readonly type = "videodata"
}
export class WorkerVideoTrackSendPipe extends WorkerSenderPipe {
    static readonly pipeName = "WorkerVideoTrackSendPipe"
    static readonly type = "videotrack"
}


export class WorkerOffscreenCanvasSendPipe extends WorkerSenderPipe implements CanvasRenderer {
    static readonly pipeName = "WorkerOffscreenCanvasSendPipe"

    static async getInfo(): Promise<PipeInfo> {
        return {
            environmentSupported: "OffscreenCanvasRenderingContext2D" in globalObject()
        }
    }

    private renderer: BaseCanvasVideoRenderer
    private lastReportedWidth: number = 0
    private lastReportedHeight: number = 0

    static readonly baseType = "workerinput"
    static readonly type = "canvas"

    implementationName: string = "offscreen_canvas_send"

    constructor(base: WorkerPipe, logger?: Logger) {
        super(base, logger)

        this.renderer = new BaseCanvasVideoRenderer("offscreen_canvas", {
            drawOnSubmit: true
        })

        addPipePassthrough(this)
    }

    setContext(canvas: OffscreenCanvas) {
        // This is called from the WorkerPipe
        this.renderer.setCanvas(canvas)
    }

    useCanvasContext(type: "webgl"): UseCanvasResult<WebGLRenderingContext>;
    useCanvasContext(type: "webgl2"): UseCanvasResult<WebGL2RenderingContext>;
    useCanvasContext(type: "2d"): UseCanvasResult<(OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D)>;
    useCanvasContext(type: "webgl" | "webgl2" | "2d"): UseCanvasResult<WebGLRenderingContext> | UseCanvasResult<WebGL2RenderingContext> | UseCanvasResult<(OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D)> {
        // @ts-ignore
        return this.renderer.useCanvasContext(type)
    }

    setCanvasSize(width: number, height: number): void {
        this.renderer.setCanvasSize(width, height)
        if (width > 0 && height > 0 && (width !== this.lastReportedWidth || height !== this.lastReportedHeight)) {
            this.lastReportedWidth = width
            this.lastReportedHeight = height
            this.getBase().onWorkerMessage({ videoSize: [width, height] })
        }
    }

    commitFrame(): void {
        this.renderer.commitFrame()
    }
}
