/** The PATCH body type of a WHIP ICE restart (RFC 8840). */
export const SDP_FRAGMENT_TYPE = "application/trickle-ice-sdpfrag";

const ICE_ATTRIBUTES = ["a=ice-ufrag:", "a=ice-pwd:", "a=candidate:", "a=end-of-candidates"];

function sdpLines(sdp: string): string[] {
    return sdp.split(/\r?\n/).filter((line) => line !== "");
}

function attribute(lines: string[], prefix: string): string | undefined {
    return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length);
}

/** Splits SDP into its session lines and one list of lines per m-section, each starting with its `m=` line. */
function sections(sdp: string): { session: string[]; media: string[][] } {
    const session: string[] = [];
    const media: string[][] = [];
    for (const line of sdpLines(sdp)) {
        if (line.startsWith("m=")) {
            media.push([line]);
        } else {
            (media.at(-1) ?? session).push(line);
        }
    }
    return { session, media };
}

/**
 * The TURN servers a WHIP answer names in its `Link: <url>; rel="ice-server"; username="..."; credential="..."` headers
 * (RFC 9725 section 4.4). `fetch` joins several `Link` headers with commas.
 */
export function iceServersFromLinks(header: string | null): RTCIceServer[] {
    const servers: RTCIceServer[] = [];
    for (const [, url, rest] of (header ?? "").matchAll(/<([^>]*)>([^<]*)/g)) {
        const params = new Map<string, string>();
        for (const [, name, quoted, token] of rest.matchAll(/;\s*([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;,]+))/g)) {
            params.set(name.toLowerCase(), quoted === undefined ? token : quoted.replace(/\\(.)/g, "$1"));
        }
        if (params.get("rel") === "ice-server" && url) {
            servers.push({ urls: url, username: params.get("username"), credential: params.get("credential") });
        }
    }
    return servers;
}

/**
 * The ICE restart fragment for `sdp`, a complete local offer: its ICE credentials, and the first m-section's `mid` and
 * candidates.
 */
export function iceFragment(sdp: string): string {
    const { session, media } = sections(sdp);
    const first = media[0] ?? [];
    const value = (prefix: string) => attribute(first, prefix) ?? attribute(session, prefix);
    const ufrag = value("a=ice-ufrag:");
    const pwd = value("a=ice-pwd:");
    if (!ufrag || !pwd || !first[0]) {
        throw new Error("The offer has no ICE credentials");
    }
    const mid = attribute(first, "a=mid:");
    return [
        `a=ice-ufrag:${ufrag}`,
        `a=ice-pwd:${pwd}`,
        first[0],
        ...(mid === undefined ? [] : [`a=mid:${mid}`]),
        ...first.filter((line) => line.startsWith("a=candidate:")),
        "a=end-of-candidates",
        "",
    ].join("\r\n");
}

/**
 * `sdp`, a remote answer, with the ICE credentials and candidates of `fragment`, the WHIP endpoint's answer to an ICE
 * restart. The candidates go in the first m-section.
 */
export function withIceFragment(sdp: string, fragment: string): string {
    const lines = sdpLines(fragment);
    const ufrag = attribute(lines, "a=ice-ufrag:");
    const pwd = attribute(lines, "a=ice-pwd:");
    if (!ufrag || !pwd) {
        throw new Error("The ICE restart answer has no ICE credentials");
    }
    const candidates = lines.filter((line) => line.startsWith("a=candidate:"));
    const keep = (section: string[]) =>
        section.filter((line) => !ICE_ATTRIBUTES.some((prefix) => line.startsWith(prefix)));
    const { session, media } = sections(sdp);
    return [
        ...keep(session),
        ...media.flatMap((section, i) => [
            ...keep(section),
            `a=ice-ufrag:${ufrag}`,
            `a=ice-pwd:${pwd}`,
            ...(i === 0 ? [...candidates, "a=end-of-candidates"] : []),
        ]),
        "",
    ].join("\r\n");
}
