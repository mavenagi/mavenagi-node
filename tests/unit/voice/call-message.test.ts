import { describe, expect, it } from "vitest";

import { parseCallMessage } from "../../../src/voice/call-message";

describe("parseCallMessage", () => {
    it("reads a call message", () => {
        const message = {
            type: "transcript",
            role: "agent",
            text: "Hi, how can I help?",
            timestamp: "2026-12-10T00:00:00Z",
        };
        expect(parseCallMessage(JSON.stringify(message))).toEqual(message);
    });

    it.each([
        ["a type this client does not know", '{"type":"agent_thinking","timestamp":"2026-12-10T00:00:00Z"}'],
        ["a message with no type", '{"text":"Hi"}'],
        ["a JSON value that is not an object", '"transcript"'],
        ["text that is not JSON", "transcript"],
    ])("skips %s", (_name, data) => {
        expect(parseCallMessage(data)).toBeUndefined();
    });
});
