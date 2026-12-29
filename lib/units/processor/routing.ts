//
// Pure routing logic for the processor (no ZMQ I/O — testable in isolation).
//
// The processor sits between the proxy and the devices. It has TWO inputs with
// DIFFERENT framing:
//
//   - from the proxy over a DEALER: [kind, ...rest, body]
//     (the DEALER has already stripped any identity frame);
//   - from a device over its own ROUTER: [deviceKeyId, kind, ...rest, body]
//     (the ROUTER prepends the sender deviceKey as frame 0).
//
// Each entry point returns Send[] tagged with the channel to send on:
//   via 'router' -> down to a device (target = deviceKey);
//   via 'dealer' -> up to the proxy (no target; the single DEALER link is implicit).
//
// This routing layer never decodes the Envelope body. When moving a command DOWN
// to a device, it does NOT touch the reply-path — the return path to the proxy
// is carried implicitly by the single DEALER link.
//
import {KIND, deviceKey, encodeRoute, classifyFrames} from '../../wire/frame.js'

export interface Send {
    // 'router'  -> down to a device: router.send([target, ...frames]);
    // 'dealer'  -> up to the proxy:  dealer.send(frames);
    // 'consume' -> decode + dispatch locally (dbapi / forward-to-app). The
    //              raw Envelope body is in frames[0]; `sender` is the device
    //              routing identity so a reply can be addressed back to it.
    via: 'router' | 'dealer' | 'consume' | 'sync' | 'forget' | 'lookup'
    target?: Buffer
    sender?: Buffer
    frames: Buffer[]
}

export class ProcessorRouting {
    // A restore is provisional. The first subsequent heartbeat confirms the
    // route, so a replay from an old processor cannot win over a live device.
    private devices = new Map<string, {silent: boolean; confirm: boolean; dirty: boolean; token: Buffer}>()
    private sequence = 0

    learn(key: string, silent: boolean) {
        const current = this.devices.get(key)
        if (current && current.silent === silent) {
            if (!current.confirm) return
            current.confirm = false
            return current.token
        }
        const token = Buffer.from(String(++this.sequence))
        this.devices.set(key, {silent, confirm: false, dirty: !silent, token})
        return token
    }

    // Collapse any number of hints into one check on new worker activity.
    takeInvalidation(key: string) {
        const route = this.devices.get(key)
        if (!route?.dirty) return false
        route.dirty = false
        return true
    }

    has(key: string) {
        return this.devices.has(key)
    }

    forget(key: string) {
        const route = this.devices.get(key)
        if (route) this.devices.delete(key)
        return route?.token
    }

    snapshot() {
        // Capture the boundary before HELLO is queued. A newly learned path
        // already has a live announcement and needs no restore or confirmation.
        return this.restore(this.sequence)
    }

    private *restore(boundary: number) {
        for (const [key, entry] of this.devices) {
            if (Number(entry.token.toString()) > boundary) continue
            entry.confirm = true
            yield encodeRoute(key, entry.silent, entry.token, true)
        }
    }

    clear() {
        this.devices.clear()
    }

    // Route a message arriving from the proxy (over the DEALER). Framing is
    // [kind, ...] with no identity frame.
    routeFromProxy(frames: Buffer[]): Send[] {
        // From the proxy over a DEALER: no prepended identity.
        const {kind, message} = classifyFrames(frames, {routerPrepended: false})

        switch (kind) {
            case KIND.DEVICE:
                return this.routeDeviceDown(message)
            case KIND.LOOKUP:
                return message.length === 3 ? [{via: 'lookup', frames: message}] : []
            case KIND.INVALIDATE:
            case KIND.WITHDRAW: {
                if (message.length !== 3) return []
                const route = this.devices.get(message[1].toString())
                if (!route?.token.equals(message[2])) return []
                if (kind === KIND.WITHDRAW) return [{via: 'forget', frames: message}]
                if (!route.silent) route.dirty = true
                return []
            }
            case KIND.SYNC:
                return [{via: 'sync', frames: message}]
            default:
                return []
        }
    }

    // Route a message arriving from a device (over the ROUTER). Framing is
    // [deviceKeyId, kind, ...] with the sender deviceKey prepended by the ROUTER.
    //
    // A device only ever emits two kinds:
    //   R -> a reply headed for the app; forward it up to the proxy unchanged.
    //   E -> a device event; hand it to the glue to decode + dispatch locally
    //        (the processor decides, by message type, whether to consume it in
    //        dbapi or forward it to the app side).
    routeFromDevice(frames: Buffer[]): Send[] {
        // From a device over the ROUTER: frame 0 is the sender deviceKey.
        const {sender, kind, message} = classifyFrames(frames, {routerPrepended: true})

        switch (kind) {
            case KIND.REPLY:
                // [R, ...replyPath, body] — forward up to the proxy unchanged.
                return [{via: 'dealer', frames: message}]
            case KIND.EVENT:
                // [E, body] — surface the raw body for local dispatch.
                return [{via: 'consume', sender: sender!, frames: message.slice(1)}]
            default:
                return []
        }
    }

    private routeDeviceDown(frames: Buffer[]): Send[] {
        // [D, providerName, serial, ...replyPath, body]
        const providerName = frames[1].toString()
        const serial = frames[2].toString()
        return [{
            via: 'router',
            target: Buffer.from(deviceKey(providerName, serial)),
            // forward as-is: the processor does not push its own identity.
            frames,
        }]
    }
}
