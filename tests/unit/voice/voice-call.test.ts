import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connectVoiceCall, type VoiceCallTarget } from "../../../src/voice/voice-call";

const TARGET: VoiceCallTarget = { token: "t", connectUrl: "https://gw.test/whip" };

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((_resolve, _reject) => {
        resolve = _resolve;
        reject = _reject;
    });
    return { promise, resolve, reject };
}

/** A peer connection whose ICE gathering is already complete by default, so the offer is ready as soon as it is set. */
class FakePeerConnection extends EventTarget {
    iceGatheringState = "complete";
    connectionState = "new";
    localDescription: RTCSessionDescriptionInit | null = null;
    currentRemoteDescription: RTCSessionDescriptionInit | null = null;
    ontrack = null;
    onconnectionstatechange = null;
    addTrack = vi.fn();
    createDataChannel = vi.fn(() => ({ onmessage: null }));
    createOffer = vi.fn(async () => ({ type: "offer", sdp: "v=0\r\n" }));
    setLocalDescription = vi.fn(async (description: RTCSessionDescriptionInit) => {
        this.localDescription = description;
    });
    setRemoteDescription = vi.fn(async (description: RTCSessionDescriptionInit) => {
        this.currentRemoteDescription = description;
    });
    getSenders = () => [];
    close = vi.fn();
}

describe("connectVoiceCall", () => {
    const offerBuilt = () => vi.waitFor(() => expect(peers[0]?.localDescription?.type).toBe("offer"));
    let peers: FakePeerConnection[];
    let gatheringState: string;
    let track: { stop: ReturnType<typeof vi.fn>; enabled: boolean };
    let getUserMedia: ReturnType<typeof vi.fn>;
    let fetch: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        peers = [];
        gatheringState = "complete";
        track = { stop: vi.fn(), enabled: true };
        const microphone = { getTracks: () => [track], getAudioTracks: () => [track] };
        getUserMedia = vi.fn(async () => microphone);
        fetch = vi.fn(async () => new Response("v=0\r\n", { status: 201, headers: { Location: "/whip/session" } }));
        vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
        vi.stubGlobal(
            "RTCPeerConnection",
            class extends FakePeerConnection {
                constructor() {
                    super();
                    this.iceGatheringState = gatheringState;
                    peers.push(this);
                }
            },
        );
        vi.stubGlobal(
            "Audio",
            class {
                autoplay = false;
                srcObject = null;
            },
        );
        vi.stubGlobal("fetch", fetch);
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("asks for the microphone and builds the offer before the target arrives", async () => {
        const target = deferred<VoiceCallTarget>();

        const call = connectVoiceCall({ target: target.promise, onEnded: vi.fn() });

        await offerBuilt();
        expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
        expect(peers[0]?.addTrack).toHaveBeenCalledWith(track, expect.anything());
        expect(fetch).not.toHaveBeenCalled();

        target.resolve(TARGET);
        await expect(call).resolves.toEqual({
            hangUp: expect.any(Function),
            setMuted: expect.any(Function),
            microphone: expect.anything(),
            agentAudio: expect.any(Function),
        });
        expect(fetch).toHaveBeenCalledWith(
            TARGET.connectUrl,
            expect.objectContaining({
                method: "POST",
                headers: expect.objectContaining({ Authorization: "Bearer t" }),
            }),
        );
        expect(track.stop).not.toHaveBeenCalled();
    });

    it("releases the microphone when the target fails after the microphone opened", async () => {
        const target = deferred<VoiceCallTarget>();
        const onEnded = vi.fn();
        const call = connectVoiceCall({ target: target.promise, onEnded });
        await offerBuilt();

        const failure = new Error("startVoiceCall failed");
        target.reject(failure);

        await expect(call).rejects.toBe(failure);
        expect(track.stop).toHaveBeenCalled();
        expect(onEnded).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(peers[0]?.close).toHaveBeenCalled());
        expect(fetch).not.toHaveBeenCalled();
    });

    it("fails at once when the target fails while the microphone prompt is open, and releases the microphone later", async () => {
        const microphone = deferred<{ getTracks: () => (typeof track)[] }>();
        getUserMedia.mockReturnValue(microphone.promise);
        const failure = new Error("startVoiceCall failed");

        await expect(connectVoiceCall({ target: Promise.reject(failure), onEnded: vi.fn() })).rejects.toBe(failure);

        microphone.resolve({ getTracks: () => [track] });
        await vi.waitFor(() => expect(track.stop).toHaveBeenCalled());
        expect(peers).toHaveLength(0);
    });

    it("rejects as soon as the target fails while ICE gathering runs", async () => {
        gatheringState = "gathering";
        const target = deferred<VoiceCallTarget>();
        const call = connectVoiceCall({ target: target.promise, onEnded: vi.fn() });
        await vi.waitFor(() => expect(peers[0]?.setLocalDescription).toHaveBeenCalled());

        const failure = new Error("startVoiceCall failed");
        target.reject(failure);

        // Gathering never completes here, so a setup that waits for it would settle only at its 2 s timeout.
        const settled = await Promise.race([
            call.catch((error: unknown) => error),
            new Promise((resolve) => setTimeout(resolve, 500, "still pending")),
        ]);
        expect(settled).toBe(failure);
        expect(track.stop).toHaveBeenCalled();
    });

    it("releases the microphone when the setup is aborted before the target arrives", async () => {
        const setup = new AbortController();
        const call = connectVoiceCall({
            target: deferred<VoiceCallTarget>().promise,
            onEnded: vi.fn(),
            signal: setup.signal,
        });
        await offerBuilt();

        setup.abort();

        await expect(call).rejects.toBe(setup.signal.reason);
        expect(track.stop).toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("hangs up when the setup is aborted after the answer but before the peer connects", async () => {
        const setup = new AbortController();
        const onEnded = vi.fn();
        await connectVoiceCall({ target: Promise.resolve(TARGET), onEnded, signal: setup.signal });
        peers[0]!.connectionState = "connecting";

        setup.abort();

        expect(track.stop).toHaveBeenCalled();
        expect(onEnded).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenLastCalledWith(
            "https://gw.test/whip/session",
            expect.objectContaining({ method: "DELETE" }),
        );
        await vi.waitFor(() => expect(peers[0]?.close).toHaveBeenCalled());
    });

    it("keeps the call when the setup is aborted after the peer connected", async () => {
        const setup = new AbortController();
        const onEnded = vi.fn();
        await connectVoiceCall({ target: Promise.resolve(TARGET), onEnded, signal: setup.signal });
        const peer = peers[0]!;
        peer.connectionState = "connected";
        (peer.onconnectionstatechange as unknown as () => void)();

        setup.abort();

        expect(track.stop).not.toHaveBeenCalled();
        expect(onEnded).not.toHaveBeenCalled();
    });

    it("mutes and unmutes the microphone without ending the call", async () => {
        const onEnded = vi.fn();
        const call = await connectVoiceCall({ target: Promise.resolve(TARGET), onEnded });

        call.setMuted(true);
        expect(track.enabled).toBe(false);
        call.setMuted(false);
        expect(track.enabled).toBe(true);

        expect(track.stop).not.toHaveBeenCalled();
        expect(onEnded).not.toHaveBeenCalled();
    });

    it("gives the caller's microphone and, once it arrives, the agent's audio", async () => {
        const call = await connectVoiceCall({ target: Promise.resolve(TARGET), onEnded: vi.fn() });
        expect(call.microphone.getAudioTracks()).toEqual([track]);
        expect(call.agentAudio()).toBeUndefined();

        const agent = { id: "agent" };
        const peer = peers[0];
        (peer?.ontrack as unknown as (event: { streams: unknown[] }) => void)({ streams: [agent] });
        expect(call.agentAudio()).toBe(agent);

        call.hangUp();
        expect(call.agentAudio()).toBeUndefined();
    });

    it("tears the call down even when onEnded throws", async () => {
        const onEnded = vi.fn(() => {
            throw new Error("app callback failed");
        });
        const call = await connectVoiceCall({ target: Promise.resolve(TARGET), onEnded });

        expect(() => call.hangUp()).toThrow("app callback failed");

        expect(track.stop).toHaveBeenCalled();
        expect(fetch).toHaveBeenLastCalledWith(
            "https://gw.test/whip/session",
            expect.objectContaining({ method: "DELETE" }),
        );
        await vi.waitFor(() => expect(peers[0]?.close).toHaveBeenCalled());
    });
});
