import { Pipe } from "./index"

export interface DataPipe extends Pipe {
    submitData(buffer: Uint8Array<ArrayBuffer>): void
}

export function addPipePassthrough(pipe: Pipe, overwrite?: Array<string>) {
    const pipeAny = pipe as any
    const passthrough = (name: string, force: boolean) => {
        if (name in pipeAny && !force) {
            return
        }
        pipeAny[name] = function () {
            const base = pipe.getBase() as any
            if (base && typeof base[name] === "function") {
                return base[name].apply(base, arguments)
            }
        }
    }

    passthrough("setup", false)
    passthrough("cleanup", false)
    passthrough("pollRequestIdr", false)
    passthrough("getStreamRect", false)
    passthrough("getStreamSize", false)
    passthrough("onUserInteraction", false)
    passthrough("mount", false)
    passthrough("unmount", false)
    passthrough("reportStats", false)

    if (overwrite) {
        for (const overwriteFn of overwrite) {
            passthrough(overwriteFn, true)
        }
    }
}
