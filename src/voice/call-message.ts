import type * as wire from "../serialization";

/** The label of the data channel on which the voice gateway sends the call's messages. */
export const CALL_EVENTS_LABEL = "events";

/**
 * A message about the call, from the voice gateway's events data channel: the messages the realtime WebSocket sends
 * its client, without the audio. The types are generated from the API definition, in their wire form. More types may
 * come: ignore a type you do not know.
 */
export type CallMessage =
    | wire.ConversationReady.Raw
    | wire.Transcript.Raw
    | wire.VadSpeechStarted.Raw
    | wire.VadSpeechStopped.Raw
    | wire.Error_.Raw;

const CALL_MESSAGE_TYPES: ReadonlySet<string> = new Set<CallMessage["type"]>([
    "conversation_ready",
    "transcript",
    "vad_speech_started",
    "vad_speech_stopped",
    "error",
]);

/** `data`, one text message from the events channel, as a call message; undefined when it is not one this client knows. */
export function parseCallMessage(data: string): CallMessage | undefined {
    let message: unknown;
    try {
        message = JSON.parse(data);
    } catch {
        return undefined;
    }
    if (typeof message !== "object" || message === null || !("type" in message)) {
        return undefined;
    }
    return typeof message.type === "string" && CALL_MESSAGE_TYPES.has(message.type)
        ? (message as CallMessage)
        : undefined;
}
