import { CALL_EVENTS_LABEL, type CallMessage, parseCallMessage } from "./call-message";
import { iceFragment, iceServersFromLinks, SDP_FRAGMENT_TYPE, withIceFragment } from "./whip-ice";

/** How long ICE gathering may run before the offer goes with the candidates it has. */
const ICE_GATHERING_TIMEOUT_MS = 2000;

/**
 * How long an ICE restart may wait for a TURN relay candidate. The restart starts at most `DIRECT_CONNECT_TIMEOUT_MS`
 * after the answer, and the gateway ends a call that has not connected 20 s after it, so this leaves time for the PATCH
 * and the relayed connection.
 */
const RESTART_GATHERING_TIMEOUT_MS = 8000;

/**
 * How long a call may take to connect directly before it restarts ICE with the gateway's TURN servers. The gateway ends
 * a call that has not connected 20 s after its answer.
 */
const DIRECT_CONNECT_TIMEOUT_MS = 1500;

/**
 * How long a call may take to connect over TURN once the gateway answered its ICE restart. Until then a `failed`
 * connection state does not end the call: the browser reports it for the abandoned direct path and goes on to connect
 * over the relay.
 */
const RELAYED_CONNECT_TIMEOUT_MS = 8000;

/** How long the gateway may take to answer the offer, or an ICE restart's PATCH, before it fails. */
const OFFER_TIMEOUT_MS = 10_000;

/** How long hang-up waits for the gateway to answer its DELETE before it closes the connection anyway. */
const HANG_UP_TIMEOUT_MS = 2000;

export type VoiceCall = {
    hangUp: () => void;
    /**
     * While `muted` is true, the call sends silence in place of the caller's voice. The call and the microphone stay
     * open, so unmuting needs no new permission.
     */
    setMuted: (muted: boolean) => void;
    /** The caller's microphone, for a level meter. Its tracks stop when the call ends. */
    microphone: MediaStream;
    /** The agent's voice, for a level meter: undefined until its audio arrives, and again after the call ends. */
    agentAudio: () => MediaStream | undefined;
};

/** Where a call goes: the WHIP endpoint and the bearer token for it, as `startVoiceCall` returns them. */
export type VoiceCallTarget = { token: string; connectUrl: string };

/**
 * Resolves with `promise`, or throws `signal`'s reason when it aborts first. A value that `promise` resolves with after
 * the abort goes to `release`.
 */
async function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal, release: (value: T) => void): Promise<T> {
    let onAbort!: () => void;
    const aborted = new Promise<undefined>((resolve) => {
        onAbort = () => resolve(undefined);
    });
    signal.addEventListener("abort", onAbort);
    if (signal.aborted) {
        onAbort();
    }
    try {
        const result = await Promise.race([promise.then((value) => ({ value })), aborted]);
        if (result && !signal.aborted) {
            return result.value;
        }
        if (result) {
            release(result.value);
        } else {
            promise.then(release).catch(() => undefined);
        }
        throw signal.reason;
    } finally {
        signal.removeEventListener("abort", onAbort);
    }
}

/**
 * Resolves when ICE gathering completes, or after `timeoutMs`. For an ICE restart, call it with `restart` before
 * `setLocalDescription`: the state still reads `complete` from the first gathering until the browser starts the new one,
 * so it waits for `gathering` before it takes `complete`, or for the end-of-candidates event. With `relay`, it also
 * resolves at the first relay candidate.
 */
function iceGathered(
    connection: RTCPeerConnection,
    timeoutMs: number,
    { restart = false, relay = false } = {},
): Promise<void> {
    return new Promise((resolve) => {
        let started = !restart;
        const finish = () => {
            clearTimeout(timer);
            connection.removeEventListener("icegatheringstatechange", check);
            connection.removeEventListener("icecandidate", onCandidate);
            resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        const check = () => {
            if (connection.iceGatheringState === "gathering") {
                started = true;
            } else if (connection.iceGatheringState === "complete" && started) {
                finish();
            }
        };
        const onCandidate = (event: RTCPeerConnectionIceEvent) => {
            if (!event.candidate || (relay && event.candidate.type === "relay")) {
                finish();
            }
        };
        connection.addEventListener("icegatheringstatechange", check);
        connection.addEventListener("icecandidate", onCandidate);
        check();
    });
}

/**
 * Connects a voice connection's WebRTC call over WHIP (RFC 9725): offers the microphone to the `target`'s `connectUrl`
 * with its `token`, and plays the agent's voice. `target` may still be on its way: the call asks for the microphone and
 * builds its offer while it resolves, and only the offer's `POST` waits for it. A `target` that rejects releases the
 * microphone and rejects the call with its error, even while the microphone prompt is still open. `onEnded` runs once,
 * when the call drops or `hangUp` ends it. With `onMessage`, the offer opens a data channel on which the gateway sends
 * the call's messages, such as each turn's transcript. Aborting `signal` during setup releases the microphone and
 * rejects, and so does a call that drops during setup. The call can resolve before its peer connection connects:
 * aborting `signal` until then hangs it up.
 *
 * The offer goes out before the gateway names its TURN servers (in the answer's `Link` headers). When the call does not
 * connect directly within `DIRECT_CONNECT_TIMEOUT_MS`, or fails first, it restarts ICE once with them, over a WHIP
 * `PATCH`.
 */
export async function connectVoiceCall({
    target,
    onEnded,
    onMessage,
    signal,
}: {
    target: Promise<VoiceCallTarget>;
    onEnded: () => void;
    /** Runs for each call message until the call ends. A gateway that sends none leaves the call as it is. */
    onMessage?: (message: CallMessage) => void;
    signal?: AbortSignal;
}): Promise<VoiceCall> {
    // Ends the setup when `signal` aborts or `target` rejects, whichever comes first.
    const failed = new AbortController();
    const setup = signal ? AbortSignal.any([signal, failed.signal]) : failed.signal;
    target.catch((error: unknown) => failed.abort(error));
    const microphone = await unlessAborted(navigator.mediaDevices.getUserMedia({ audio: true }), setup, (stream) =>
        stream.getTracks().forEach((track) => track.stop()),
    );
    const connection = new RTCPeerConnection();
    const speaker = new Audio();
    speaker.autoplay = true;
    let agentStream: MediaStream | undefined;
    let authorization = "";
    let sessionUrl: string | undefined;
    let hasEnded = false;
    let iceServers: RTCIceServer[] = [];
    let canRestart = false;
    // From the ICE restart's start until the call connects: a `failed` state then belongs to the restart, not the call.
    let isRestarting = false;
    let restartTimer: ReturnType<typeof setTimeout> | undefined;

    const hangUp = () => {
        if (hasEnded) {
            return;
        }
        hasEnded = true;
        setup.removeEventListener("abort", hangUp);
        clearTimeout(restartTimer);
        microphone.getTracks().forEach((track) => track.stop());
        speaker.srcObject = null;
        agentStream = undefined;
        // The DELETE ends the call on the gateway, so the connection closes only after it answers.
        const deleted = sessionUrl
            ? fetch(sessionUrl, {
                  method: "DELETE",
                  headers: { Authorization: authorization },
                  signal: AbortSignal.timeout(HANG_UP_TIMEOUT_MS),
              }).catch(() => undefined)
            : Promise.resolve();
        void deleted.finally(() => connection.close());
        // Last, so a callback that throws cannot skip the teardown.
        onEnded();
    };

    connection.ontrack = (event) => {
        agentStream = event.streams[0] ?? new MediaStream([event.track]);
        speaker.srcObject = agentStream;
    };
    const setMuted = (muted: boolean) => {
        microphone.getAudioTracks().forEach((track) => {
            track.enabled = !muted;
        });
    };
    // Restarts ICE with the gateway's TURN servers (RFC 9725 section 4.3.3), once per call.
    const restartIce = async () => {
        const remote = connection.currentRemoteDescription?.sdp;
        if (!canRestart || hasEnded || !sessionUrl || !remote) {
            return;
        }
        canRestart = false;
        isRestarting = true;
        clearTimeout(restartTimer);
        connection.setConfiguration({ ...connection.getConfiguration(), iceServers });
        const gathered = iceGathered(connection, RESTART_GATHERING_TIMEOUT_MS, { restart: true, relay: true });
        await connection.setLocalDescription(await connection.createOffer({ iceRestart: true }));
        await gathered;
        // The restart is the call's only one, and the fragment ends the candidates: without a relay it cannot help.
        if (!/^a=candidate:.* typ relay( |$)/m.test(connection.localDescription?.sdp ?? "")) {
            throw new Error("No TURN relay candidate for the ICE restart");
        }
        const response = await fetch(sessionUrl, {
            method: "PATCH",
            headers: { Authorization: authorization, "Content-Type": SDP_FRAGMENT_TYPE, "If-Match": "*" },
            body: iceFragment(connection.localDescription?.sdp ?? ""),
            signal: AbortSignal.timeout(OFFER_TIMEOUT_MS),
        });
        const fragment = await response.text();
        if (response.status !== 200) {
            throw new Error(`The voice gateway refused the ICE restart: ${response.status}`);
        }
        await connection.setRemoteDescription({ type: "answer", sdp: withIceFragment(remote, fragment) });
        restartTimer = setTimeout(() => {
            if (connection.connectionState !== "connected") {
                hangUp();
            }
        }, RELAYED_CONNECT_TIMEOUT_MS);
    };
    const restart = () => {
        void restartIce().catch((error: unknown) => {
            console.error("[voice-call]", "voice_ice_restart_failed", {
                connectionState: connection.connectionState,
                error: error instanceof Error ? error.message : String(error),
            });
            // The direct path may have connected after the timer fired: a failed restart leaves that call up.
            if (connection.connectionState !== "connected") {
                hangUp();
            }
        });
    };

    connection.onconnectionstatechange = () => {
        switch (connection.connectionState) {
            case "connected":
                isRestarting = false;
                clearTimeout(restartTimer);
                setup.removeEventListener("abort", hangUp);
                break;
            case "failed":
                if (canRestart) {
                    restart();
                } else if (!isRestarting) {
                    hangUp();
                }
                break;
            case "closed":
                hangUp();
                break;
            case "new":
            case "connecting":
            case "disconnected":
                break;
        }
    };
    for (const track of microphone.getAudioTracks()) {
        connection.addTrack(track, microphone);
    }
    if (onMessage) {
        connection.createDataChannel(CALL_EVENTS_LABEL).onmessage = (event) => {
            const message = typeof event.data === "string" ? parseCallMessage(event.data) : undefined;
            if (message && !hasEnded) {
                onMessage(message);
            }
        };
    }

    const negotiate = async () => {
        await connection.setLocalDescription(await connection.createOffer());
        await iceGathered(connection, ICE_GATHERING_TIMEOUT_MS);
        const { token, connectUrl } = await unlessAborted(target, setup, () => undefined);
        authorization = `Bearer ${token}`;
        const response = await fetch(connectUrl, {
            method: "POST",
            headers: { Authorization: authorization, "Content-Type": "application/sdp" },
            body: connection.localDescription?.sdp,
            signal: AbortSignal.any([setup, AbortSignal.timeout(OFFER_TIMEOUT_MS)]),
        });
        const answer = await response.text();
        if (response.status !== 201) {
            throw new Error(`The voice gateway refused the call: ${response.status}`);
        }
        const location = response.headers.get("Location");
        sessionUrl = location ? new URL(location, connectUrl).href : undefined;
        iceServers = iceServersFromLinks(response.headers.get("Link"));
        await connection.setRemoteDescription({ type: "answer", sdp: answer });
        canRestart = iceServers.length > 0 && sessionUrl !== undefined;
        if (canRestart && connection.connectionState !== "connected") {
            restartTimer = setTimeout(restart, DIRECT_CONNECT_TIMEOUT_MS);
        }
        // When the gateway ends the call it closes the DTLS session, which leaves the connection state alone until ICE
        // consent runs out about 30 seconds later. The DTLS transport reports the close at once.
        const dtls = connection.getSenders()[0]?.transport;
        dtls?.addEventListener("statechange", () => {
            if (dtls.state === "closed") {
                hangUp();
            }
        });
    };

    // `signal` ends the call until its peer connection connects, even after the setup resolved. The listener goes when
    // the call connects or ends.
    setup.addEventListener("abort", hangUp);
    // The setup rejects as soon as it aborts or `target` fails, without waiting for ICE gathering or the offer's answer.
    return unlessAborted(negotiate(), setup, () => undefined).then(
        () => {
            if (hasEnded) {
                throw setup.aborted ? setup.reason : new Error("The voice call ended before it connected");
            }
            return { hangUp, setMuted, microphone, agentAudio: () => agentStream };
        },
        (error: unknown) => {
            hangUp();
            throw error;
        },
    );
}
