//
// Frame protocol for the ROUTER/DEALER transport.
//
// A message is a multipart ZMQ frame array. On transit, only the header frames
// are read; the Envelope body (last frame) is never decoded.
//
// Routing kind (frame 0):
//   "D" device-directed:  ["D", providerName, serial, ...replyPath, envelope]
//   "B" broadcast-to-app: ["B", selector, envelope]
//   "R" reply:            ["R", ...replyPath, envelope]
//
// reply-path is a LIFO stack: intermediate nodes push their incoming routingId
// onto the tail when forwarding UP, and pop from the tail when forwarding a
// reply DOWN. When the path is empty on an "R" message, the current node is the
// final recipient and the remaining frame is the body.
//

// The composite routing key. Device serials are NOT globally unique (emulators
// share e.g. "emulator-5554"), but (providerName, serial) is unique
// even if workers use different processors.
//
// NUL is used as the separator because it cannot appear in a providerName or
// serial.
const KEY_SEPARATOR = '\u0000'

export const deviceKey = (providerName: string, serial: string): string =>
    providerName + KEY_SEPARATOR + serial

export const KIND = {
    DEVICE: 'D',
    BROADCAST: 'B',
    REPLY: 'R',
    // EVENT: a device-originated message headed for its processor. A device
    // only ever speaks to its processor — intros, heartbeats, status updates
    // and group events all travel up as a single "E" kind. The processor
    // decides (by message type) whether to consume it (dbapi) or forward it to
    // the app side as a broadcast. Devices know nothing about the app-side
    // broadcast/proxy topology.
    EVENT: 'E',
    // Control plane (unit <-> proxy), no Envelope body:
    // ANNOUNCE carries one device key. RESTORE is a reconnect hint and cannot
    // replace a route learned from a live worker. WITHDRAW is conditional on sender.
    RESTORE: 'T',
    WITHDRAW: 'W',
    INVALIDATE: 'V',
    LOOKUP: 'Q',
    SYNC: 'Y',
    ANNOUNCE: 'A',
    // SUBSCRIBE_BROADCAST: a unit (websocket, log) registers to receive
    // broadcast-to-app events.
    SUBSCRIBE_BROADCAST: 'S',
    // A two-frame HELLO starts a route snapshot.
    HELLO: 'H',
} as const

// Correlation ids are minted as `txn_<uuid>` by the transaction manager and
// carried in the Envelope.channel slot. This prefix is the single source of
// truth shared between the sender (transmanager) and the device wire logic.
export const CORRELATION_PREFIX = 'txn_'

// The broadcast selector meaning "all app-side receivers". Empty because the
// proxy fans a broadcast out to every registered receiver regardless.
export const BROADCAST_ALL = ''

export type Frames = Buffer[]

// Pre-allocated single-byte Buffers for each kind constant. Buffer.from()
// allocates a new object on every call; on the hot path (every heartbeat, every
// device event) that adds up to measurable GC pressure in the minor heap.
// These are module-level singletons — they are never mutated, only read by ZMQ.
const KIND_D = Buffer.from(KIND.DEVICE)
const KIND_E = Buffer.from(KIND.EVENT)
const KIND_R = Buffer.from(KIND.REPLY)
const KIND_B = Buffer.from(KIND.BROADCAST)
const KIND_A = Buffer.from(KIND.ANNOUNCE)
const KIND_H = Buffer.from(KIND.HELLO)
// Reusable empty selector buffer for the common BROADCAST_ALL case.
const SELECTOR_ALL = Buffer.from(BROADCAST_ALL)

// Built by app-side (api) when addressing a command to a device. The reply-path
// starts empty; each intermediate node (proxy, processor) pushes its incoming
// routingId as it forwards up.
export const encodeDeviceFrame = (
    providerName: string,
    serial: string,
    envelope: Buffer
): Frames => [
    KIND_D,
    Buffer.from(providerName),
    Buffer.from(serial),
    envelope,
]

// Keep the multipart D header compatible with existing workers. Only the
// wire codec knows its layout. Exact bindings take priority over the short
// address advertised by older processors in a two-frame ANNOUNCE.
export const commandAddresses = (kind: string, message: Frames): string[] | undefined => {
    if (kind !== KIND.DEVICE) return
    if (message.length < 4) return []
    const provider = message[1].toString()
    const serial = message[2].toString()
    if (!provider || !serial || provider.includes(KEY_SEPARATOR) || serial.includes(KEY_SEPARATOR)) return []
    return [deviceKey(provider, serial), provider]
}

// A device-originated event for its processor: ["E", envelope]. The device
// never addresses the app directly; the processor consumes or forwards.
export const encodeEvent = (envelope: Buffer): Frames => [
    KIND_E,
    envelope,
]

// A reply travelling back down a reply-path: ["R", ...replyPath, envelope].
export const encodeReply = (replyPath: Frames, envelope: Buffer): Frames => [
    KIND_R,
    ...replyPath,
    envelope,
]

const KIND_T = Buffer.from(KIND.RESTORE)
const KIND_W = Buffer.from(KIND.WITHDRAW)
const KIND_Y = Buffer.from(KIND.SYNC)
const SILENT = Buffer.from('s')
const NORMAL = Buffer.from('n')
const KIND_V = Buffer.from(KIND.INVALIDATE)
const KIND_Q = Buffer.from(KIND.LOOKUP)

export const encodeRoute = (key: string, silent: boolean, token: Buffer, restore = false): Frames =>
    [restore ? KIND_T : KIND_A, Buffer.from(key), silent ? SILENT : NORMAL, token]

export const encodeWithdraw = (key: string, token: Buffer): Frames => [KIND_W, Buffer.from(key), token]

export const encodeInvalidate = (key: string): Frames => [KIND_V, Buffer.from(key)]
export const encodeLookup = (key: string): Frames => [KIND_Q, Buffer.from(key)]

export const encodeSync = (): Frames => [KIND_Y]
export const encodeProcessorHello = (): Frames => [KIND_H, Buffer.from('routes')]

// Legacy control frames for older processors.
export const encodeAnnounce = (providerName: string): Frames => [
    KIND_A,
    Buffer.from(providerName),
]

// A broadcast-to-app message: ["B", selector, envelope]. The selector defaults
// to BROADCAST_ALL (fan out to every registered receiver).
export const encodeBroadcast = (
    envelope: Buffer,
    selector: string = BROADCAST_ALL
): Frames => [
    KIND_B,
    selector === BROADCAST_ALL ? SELECTOR_ALL : Buffer.from(selector),
    envelope,
]

export interface ClassifiedFrames {
    // The sender routing identity when the frames came off a ROUTER (which
    // prepends it), else null (a DEALER strips it).
    sender: Buffer | null
    // The protocol kind (frame 0 of the message).
    kind: string
    // The protocol message WITHOUT the ROUTER-added identity, i.e. starting at
    // the kind frame: [kind, ...rest, body]. This is what every route*()
    // function consumes.
    message: Frames
}

// Classify one inbound multipart. The single axis that differs between call
// sites is whether a ROUTER prepended the sender identity as frame 0. Unifying
// it here removes the off-by-one slice differences that recur across the proxy,
// processor and device routing code.
export const classifyFrames = (
    frames: Frames,
    {routerPrepended}: {routerPrepended: boolean}
): ClassifiedFrames => {
    const sender = routerPrepended ? frames[0] : null
    const message = routerPrepended ? frames.slice(1) : frames
    return {sender, kind: message[0].toString(), message}
}

// Push the caller's incoming routingId onto the tail of the reply-path stack.
// The body is always the last frame, so the new id is inserted just before it.
// This is kind-agnostic: it only touches the tail of the array.
export const pushReplyPath = (frames: Frames, routingId: Buffer): Frames => {
    const out = frames.slice()
    out.splice(out.length - 1, 0, routingId)
    return out
}

export interface PoppedReply {
    // The routingId to send the reply to next, or null when this node is the
    // final recipient (reply-path exhausted).
    routingId: Buffer | null
    // The reply frames to forward on, with the popped id removed.
    frames: Frames
    // The Envelope body (always the last frame).
    body: Buffer
    // True when the reply-path was empty: this node is the final recipient.
    final: boolean
}

// Pop the tail routingId off a reply ("R") message. Reply layout is
// ["R", ...replyPath, body]; the tail id (frame before the body) is the newest
// pushed, so it comes off first (LIFO). When only ["R", body] remains the path
// is exhausted and the current node is the final recipient.
export const popReplyPath = (frames: Frames): PoppedReply => {
    const body = frames[frames.length - 1]
    // frame 0 is the "R" kind; a reply-path frame exists only when there are
    // more than 2 frames (kind + at least one id + body).
    if (frames.length <= 2) {
        return {routingId: null, frames, body, final: true}
    }
    const routingId = frames[frames.length - 2]
    const out = frames.slice(0, -2)
    out.push(body)
    return {
        routingId,
        frames: out,
        body,
        final: false,
    }
}
