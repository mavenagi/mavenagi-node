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
    getConfiguration = () => ({});
    setConfiguration = vi.fn();
    close = vi.fn();
}

const TURN_LINK = '<turns:gw.test:443?transport=tcp>; rel="ice-server"; username="u"; credential="c"';
const RESTART_OFFER =
    "v=0\r\na=ice-ufrag:u2\r\na=ice-pwd:p2\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=mid:0\r\n" +
    "a=candidate:1 1 udp 1 192.0.2.1 3478 typ relay raddr 0.0.0.0 rport 0\r\n";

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

    describe("ICE restart over TURN", () => {
        const setState = (peer: FakePeerConnection, state: string) => {
            peer.connectionState = state;
            (peer.onconnectionstatechange as unknown as () => void)();
        };

        /** Connects a call whose answer names a TURN server, then fails its direct path so it restarts ICE. */
        const restartedCall = async (onEnded: () => void) => {
            fetch.mockImplementation(async (_url: string, init: RequestInit) =>
                init.method === "PATCH"
                    ? new Response("a=ice-ufrag:g2\r\na=ice-pwd:gp2\r\n", { status: 200 })
                    : new Response("v=0\r\n", {
                          status: 201,
                          headers: { Location: "/whip/session", Link: TURN_LINK },
                      }),
            );
            await connectVoiceCall({ target: Promise.resolve(TARGET), onEnded });
            const peer = peers[0]!;
            peer.createOffer.mockResolvedValue({ type: "offer", sdp: RESTART_OFFER });
            peer.setLocalDescription.mockImplementation(async (description: RTCSessionDescriptionInit) => {
                peer.localDescription = description;
                queueMicrotask(() => peer.dispatchEvent(Object.assign(new Event("icecandidate"), { candidate: null })));
            });
            setState(peer, "failed");
            await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalledTimes(2));
            return peer;
        };

        afterEach(() => {
            vi.useRealTimers();
        });

        it("keeps the call through a failed state while it connects over the relay", async () => {
            const onEnded = vi.fn();
            const peer = await restartedCall(onEnded);

            // What Chrome reports as the restart takes over: failed for the old path, then the relay connects.
            setState(peer, "failed");
            setState(peer, "connecting");
            setState(peer, "connected");

            expect(onEnded).not.toHaveBeenCalled();
            expect(track.stop).not.toHaveBeenCalled();
            expect(fetch).toHaveBeenCalledWith(
                "https://gw.test/whip/session",
                expect.objectContaining({ method: "PATCH" }),
            );
        });

        it("hangs up when the relay does not connect in time", async () => {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            const onEnded = vi.fn();
            const peer = await restartedCall(onEnded);
            setState(peer, "failed");

            await vi.advanceTimersByTimeAsync(8000);

            expect(onEnded).toHaveBeenCalledOnce();
            expect(track.stop).toHaveBeenCalled();
        });

        it("hangs up when the relayed call fails after it connected", async () => {
            const onEnded = vi.fn();
            const peer = await restartedCall(onEnded);
            setState(peer, "connected");

            setState(peer, "failed");

            expect(onEnded).toHaveBeenCalledOnce();
        });
    });
});
