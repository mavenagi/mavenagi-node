import { describe, expect, it } from "vitest";

import { iceFragment, iceServersFromLinks, withIceFragment } from "../../../src/voice/whip-ice";

const ANSWER = [
    "v=0",
    "o=- 42 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=ice-lite",
    "m=audio 9 UDP/TLS/RTP/SAVPF 0",
    "c=IN IP4 0.0.0.0",
    "a=mid:0",
    "a=ice-ufrag:oldU",
    "a=ice-pwd:oldPassword",
    "a=candidate:1 1 udp 2130706431 203.0.113.5 10002 typ host",
    "a=end-of-candidates",
    "a=rtpmap:0 PCMU/8000",
    "",
].join("\r\n");

describe("iceServersFromLinks", () => {
    it("reads every ice-server link from the joined Link header", () => {
        const header =
            '<turns:gw-1.example.com:443?transport=tcp>; rel="ice-server"; username="1700000000:sid"; credential="abc+/=", ' +
            '<turn:gw-1.example.com:3478?transport=udp>; rel="ice-server"; username="1700000000:sid"; credential="abc+/=", ' +
            '<https://example.com/docs>; rel="help"';
        expect(iceServersFromLinks(header)).toEqual([
            { urls: "turns:gw-1.example.com:443?transport=tcp", username: "1700000000:sid", credential: "abc+/=" },
            { urls: "turn:gw-1.example.com:3478?transport=udp", username: "1700000000:sid", credential: "abc+/=" },
        ]);
    });

    it("returns none without a Link header", () => {
        expect(iceServersFromLinks(null)).toEqual([]);
    });
});

describe("iceFragment", () => {
    it("takes the credentials, mid and candidates of the first m-section", () => {
        expect(iceFragment(ANSWER)).toBe(
            [
                "a=ice-ufrag:oldU",
                "a=ice-pwd:oldPassword",
                "m=audio 9 UDP/TLS/RTP/SAVPF 0",
                "a=mid:0",
                "a=candidate:1 1 udp 2130706431 203.0.113.5 10002 typ host",
                "a=end-of-candidates",
                "",
            ].join("\r\n"),
        );
    });

    it("refuses an offer without credentials", () => {
        expect(() => iceFragment("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\n")).toThrow();
    });
});

describe("withIceFragment", () => {
    it("replaces the credentials and candidates and keeps everything else", () => {
        const fragment = [
            "a=ice-ufrag:newU",
            "a=ice-pwd:newPassword",
            "m=audio 9 UDP/TLS/RTP/SAVPF 0",
            "a=mid:0",
            "a=candidate:2 1 udp 2130706431 203.0.113.5 10002 typ host",
            "a=end-of-candidates",
            "",
        ].join("\r\n");
        const sdp = withIceFragment(ANSWER, fragment);
        expect(sdp).toContain("a=ice-ufrag:newU\r\na=ice-pwd:newPassword\r\na=candidate:2 1 udp");
        expect(sdp).toContain("a=ice-lite\r\nm=audio");
        expect(sdp).toContain("a=rtpmap:0 PCMU/8000");
        expect(sdp).not.toMatch(/oldU|oldPassword|candidate:1 /);
        expect(sdp.match(/a=end-of-candidates/g)).toHaveLength(1);
        expect(sdp.endsWith("\r\n")).toBe(true);
    });
});
