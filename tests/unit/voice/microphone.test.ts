import { describe, expect, it } from "vitest";

import { MicrophoneProblem, microphoneProblem } from "../../../src/voice/microphone";

describe("microphoneProblem", () => {
    it.each([
        ["NotAllowedError", MicrophoneProblem.Denied],
        ["SecurityError", MicrophoneProblem.Denied],
        ["NotFoundError", MicrophoneProblem.Missing],
        ["OverconstrainedError", MicrophoneProblem.Missing],
        ["NotReadableError", MicrophoneProblem.Unavailable],
    ])("reads %s as %s", (name, problem) => {
        expect(microphoneProblem(new DOMException("", name))).toBe(problem);
    });

    it("ignores errors that are not microphone failures", () => {
        expect(microphoneProblem(new DOMException("", "AbortError"))).toBeUndefined();
        expect(microphoneProblem(new Error("The voice gateway refused the call: 503"))).toBeUndefined();
    });
});
