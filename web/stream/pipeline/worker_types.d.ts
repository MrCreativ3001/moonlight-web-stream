import { LogMessageInfo } from "../log"
import { VideoDecodeUnit, VideoRendererSetup } from "../video/index"
import { PipeInfo, Pipeline } from "./index"

export type ToWorkerMessage =
    { checkSupport: Pipeline } |
    { createPipeline: Pipeline } |
    { input: WorkerMessage }

export type WorkerMessage =
    { call: "cleanup" } |
    { videoSetup: VideoRendererSetup } |
    // VideoFrame is a transferable object
    { videoFrame: VideoFrame } |
    // MediaStreamTrack is a transferable object when using the transfer parameter
    { track: MediaStreamTrack } |
    { data: Uint8Array } |
    { videoData: VideoDecodeUnit } |
    // Canvas stuff
    { canvas: OffscreenCanvas } |
    { videoSize: [number, number] }

export type ToMainMessage =
    { checkSupport: PipeInfo } |
    { log: string, info: LogMessageInfo } |
    { output: WorkerMessage }
