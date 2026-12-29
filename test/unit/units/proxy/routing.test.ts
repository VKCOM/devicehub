import {describe, it, expect} from 'vitest'
import {ProxyRouting} from '../../../../lib/units/proxy/routing.ts'
import {KIND} from '../../../../lib/wire/frame.ts'

// Pure routing logic for the proxy: given an inbound multipart (sender identity
// at frame 0) and the proxy's routing state, decide the outbound sends. No ZMQ.

const f = (...parts: string[]) => parts.map(p => Buffer.from(p))
const str = (frames: Buffer[]) => frames.map(b => b.toString())

describe('ProxyRouting: device-directed (D)', () => {
    it('routes a D message to the processor owning the providerName, pushing the sender onto the reply-path', () => {
        const routing = new ProxyRouting()
        routing.route(f('processor-1', KIND.ANNOUNCE, 'provider-a'))

        // api (identity "api-1") sends: [api-1, D, provider-a, serial-1, body]
        const inbound = f('api-1', KIND.DEVICE, 'provider-a', 'serial-1', 'body')

        const sends = routing.route(inbound)

        expect(sends).toHaveLength(1)
        expect(sends[0].target.toString()).toBe('processor-1')
        // reply-path gains the sender (api-1) just before the body
        expect(str(sends[0].frames))
            .toEqual([KIND.DEVICE, 'provider-a', 'serial-1', 'api-1', 'body'])
    })

    it('prefers an exact address and retains the matched binding for failed sends', () => {
        const routing = new ProxyRouting()
        routing.route(f('old', KIND.ANNOUNCE, 'farm'))
        routing.route(f('p1', KIND.ANNOUNCE, 'farm\0a', 'n', '1'))
        routing.route(f('p2', KIND.ANNOUNCE, 'farm\0b', 's', '2'))
        const send = (key: string) => routing.route(f('api', KIND.DEVICE, 'farm', key, 'payload'))[0]
        expect(send('a').target.toString()).toBe('p1')
        expect(send('b').target.toString()).toBe('p2')
        expect(send('b').binding).toEqual({key: 'farm\0b', token: Buffer.from('2')})
        expect(send('c').target.toString()).toBe('old')
        expect(routing.route(f('api', KIND.DEVICE, 'farm', 'bad'))).toEqual([])
    })

    it('drops a D message for an unknown provider (no processor yet)', () => {
        const routing = new ProxyRouting()
        const inbound = f('api-1', KIND.DEVICE, 'ghost-provider', 'serial-1', 'body')

        const sends = routing.route(inbound)

        expect(sends).toEqual([])
    })
})

describe('ProxyRouting: reply (R)', () => {
    it('pops the top reply-path id and sends the reply there', () => {
        const routing = new ProxyRouting()
        // A processor sends back a reply. Its ROUTER-view inbound is:
        // [processorId, R, api-1, body]  (api-1 is the remaining reply-path)
        const inbound = f('processor-1', KIND.REPLY, 'api-1', 'reply-body')

        const sends = routing.route(inbound)

        expect(sends).toHaveLength(1)
        expect(sends[0].target.toString()).toBe('api-1')
        // reply-path now empty -> only [R, body] forwarded to the final recipient
        expect(str(sends[0].frames)).toEqual([KIND.REPLY, 'reply-body'])
    })
})

describe('ProxyRouting: broadcast (B)', () => {
    it('fans out only to registered broadcast receivers', () => {
        const routing = new ProxyRouting()
        routing.registerBroadcastReceiver(Buffer.from('websocket-1'))
        routing.registerBroadcastReceiver(Buffer.from('log-1'))

        // A processor emits an event: [processorId, B, selector, body]
        const inbound = f('processor-1', KIND.BROADCAST, '', 'event-body')
        const sends = routing.route(inbound)

        expect(sends.map(s => s.target.toString()).sort())
            .toEqual(['log-1', 'websocket-1'])
        // Each receiver gets the message minus the sender identity.
        for (const s of sends) {
            expect(str(s.frames)).toEqual([KIND.BROADCAST, '', 'event-body'])
        }
    })

    it('does not fan out to a unit that never registered (e.g. api)', () => {
        const routing = new ProxyRouting()
        routing.registerBroadcastReceiver(Buffer.from('websocket-1'))

        const inbound = f('processor-1', KIND.BROADCAST, '', 'event-body')
        const sends = routing.route(inbound)

        expect(sends.map(s => s.target.toString())).toEqual(['websocket-1'])
    })

    it('stops sending to a receiver after it is unregistered', () => {
        const routing = new ProxyRouting()
        const ws = Buffer.from('websocket-1')
        routing.registerBroadcastReceiver(ws)
        routing.unregisterBroadcastReceiver(ws)

        const inbound = f('processor-1', KIND.BROADCAST, '', 'event-body')
        expect(routing.route(inbound)).toEqual([])
    })
})

describe('ProxyRouting: control plane over the wire', () => {
    it('learns providerName->processor from an ANNOUNCE control frame', () => {
        const routing = new ProxyRouting()

        // processor announces it owns provider-a: [processorId, A, provider-a]
        const announce = f('processor-1', KIND.ANNOUNCE, 'provider-a')
        expect(routing.route(announce)).toEqual([]) // control: no forward

        // now a D for provider-a routes to processor-1
        const d = f('api-1', KIND.DEVICE, 'provider-a', 'serial-1', 'body')
        const sends = routing.route(d)
        expect(sends[0].target.toString()).toBe('processor-1')
    })

    it('registers a broadcast receiver from a SUBSCRIBE control frame', () => {
        const routing = new ProxyRouting()

        const sub = f('websocket-1', KIND.SUBSCRIBE_BROADCAST)
        expect(routing.route(sub)).toEqual([])

        const b = f('processor-1', KIND.BROADCAST, '', 'event-body')
        const sends = routing.route(b)
        expect(sends.map(s => s.target.toString())).toEqual(['websocket-1'])
    })
})

describe('device route control frames', () => {
    it('addresses withdrawals and invalidations to the exact binding', () => {
        const routing = new ProxyRouting()
        const key = 'farm\0serial'
        routing.route(f('a', KIND.ANNOUNCE, key, 'n', '1'))
        const [old] = routing.route(f('b', KIND.ANNOUNCE, key, 'n', '1'))
        expect(old.target.toString()).toBe('a')
        expect(str(old.frames)).toEqual([KIND.WITHDRAW, key, '1'])
        routing.route(f('a', KIND.ANNOUNCE, key, 'n', '2'))
        routing.route(f('a', ...str(old.frames)))
        const [hint] = routing.route(f('b', KIND.INVALIDATE, key))
        expect(hint.target.toString()).toBe('a')
        expect(str(hint.frames)).toEqual([KIND.INVALIDATE, key, '2'])
        routing.route(f('a', KIND.WITHDRAW, key, '2'))
        expect(routing.route(f('b', KIND.INVALIDATE, key))).toEqual([])
    })
})
