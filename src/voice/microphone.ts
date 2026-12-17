export enum MicrophoneProblem {
    /** The person or the browser refused microphone access. */
    Denied = "denied",
    /** The device has no microphone. */
    Missing = "missing",
    /** The microphone exists but the browser cannot open it, usually because another app holds it. */
    Unavailable = "unavailable",
}

/** Why `getUserMedia({audio: true})` rejected with `error`, or `undefined` when `error` is not a microphone failure. */
export function microphoneProblem(error: unknown): MicrophoneProblem | undefined {
    if (!(error instanceof DOMException)) {
        return undefined;
    }
    switch (error.name) {
        case "NotAllowedError":
        case "SecurityError":
            return MicrophoneProblem.Denied;
        case "NotFoundError":
        case "OverconstrainedError":
            return MicrophoneProblem.Missing;
        case "NotReadableError":
            return MicrophoneProblem.Unavailable;
        default:
            return undefined;
    }
}
