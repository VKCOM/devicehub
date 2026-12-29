//
// Pure routing logic for the proxy (no ZMQ I/O — testable in isolation).
//
// The proxy is a ROUTER (bind). Its ROUTER prepends the sender routing id as
// frame 0 on every inbound multipart. So an inbound message is:
//
//   [ senderId, kind, ...rest, body ]
//
// where kind (frame 1) drives the decision:
//   D  command          -> forward to the advertised destination,
//                          pushing the sender onto the reply-path;
//   R  reply            -> pop the top reply-path id and send there;
//   B  broadcast-to-app -> fan out to registered broadcast receivers.
//
// The proxy never decodes the Envelope body.
//
import {KIND, pushReplyPath, popReplyPath, classifyFrames, encodeWithdraw, commandAddresses} from '../../wire/frame.js'
import {RouteTable} from './routes.js'

export interface Send {
    target: Buffer
    frames: Buffer[]
    binding?: {key: string; token: Buffer}
}

export class ProxyRouting {
    // Explicitly-registered broadcast receivers (websocket, log), keyed by hex
    // of the routing id so lookups/removals are by value, not reference.
    private broadcastReceivers = new Map<string, Buffer>()

    constructor(private routes = new RouteTable()) {}

    registerBroadcastReceiver(routingId: Buffer) {
        this.broadcastReceivers.set(routingId.toString('hex'), routingId)
    }

    unregisterBroadcastReceiver(routingId: Buffer) {
        this.broadcastReceivers.delete(routingId.toString('hex'))
    }

    // Decide the outbound sends for one inbound multipart. Frame 0 is the
    // sender routing id (added by the ROUTER).
    route(inbound: Buffer[], onMissing?: (key: string, frames: Buffer[]) => void): Send[] {
        // The proxy is a ROUTER: frame 0 is the sender identity.
        const {sender, kind, message} = classifyFrames(inbound, {routerPrepended: true})
        const senderId = sender!

        const addresses = commandAddresses(kind, message)
        if (addresses) {
            for (const key of addresses) {
                const route = this.routes.get(key)
                if (route) return [{
                    target: route.path.id,
                    binding: {key, token: route.token},
                    frames: pushReplyPath(message, senderId),
                }]
            }
            if (addresses.length) onMissing?.(addresses[0], inbound)
            return []
        }

        switch (kind) {
            case KIND.REPLY:
                return this.routeReply(message)
            case KIND.BROADCAST:
                return this.routeBroadcast(message)
            case KIND.SYNC:
                this.routes.synchronized(senderId)
                return []
            case KIND.WITHDRAW:
                if (message.length === 3) this.routes.withdraw(senderId, message[1].toString(), message[2])
                return []
            case KIND.INVALIDATE: {
                if (message.length !== 2) return []
                const key = message[1].toString()
                const route = this.routes.get(key)
                return route ? [{target: route.path.id, frames: [...message, route.token], binding: {key, token: route.token}}] : []
            }
            case KIND.RESTORE:
            case KIND.ANNOUNCE:
                if (message.length === 4) {
                    const key = message[1].toString()
                    const previous = this.routes.announce(senderId, key, kind === KIND.RESTORE, message[3])
                    // Let the previous sender discard its superseded path.
                    return previous ? [{target: previous.path.id, frames: encodeWithdraw(key, previous.token)}] : []
                }
                // Short, unversioned announcements use the sender's identity.
                if (message.length === 2 && kind === KIND.ANNOUNCE) {
                    this.routes.announce(senderId, message[1].toString(), false, senderId)
                }
                return []
            case KIND.SUBSCRIBE_BROADCAST:
                // [S] — the sender wants broadcast-to-app events.
                this.registerBroadcastReceiver(senderId)
                // Echo a subscription nonce after installing the receiver.
                return message.length === 2 ? [{target: senderId, frames: message}] : []
            case KIND.HELLO:
                if (message[1]?.toString() === 'routes') this.routes.hello(senderId)
                return []
            default:
                return []
        }
    }

    routeBroadcast(message: Buffer[]): Send[] {
        return [...this.broadcastReceivers.values()].map(target => ({
            target,
            frames: message,
        }))
    }

    private routeReply(message: Buffer[]): Send[] {
        // message = [R, ...replyPath, body]; pop the top id and send there.
        const popped = popReplyPath(message)
        if (!popped.routingId) {
            // No reply-path left: nowhere for the proxy to forward. Drop.
            return []
        }
        return [{target: popped.routingId, frames: popped.frames}]
    }
}
