import {describe, it, expect} from 'vitest'
import {ProcessorRouting} from '../../../../lib/units/processor/routing.ts'
import {KIND, deviceKey} from '../../../../lib/wire/frame.ts'

// Pure routing logic for the processor (no ZMQ I/O). The processor has two
// inputs with different framing:
//   proxy DEALER:   [kind, ...]           (identity already stripped)
//   device ROUTER:  [deviceKeyId, kind, ...] (identity prepended)
// Two entry points, each returning Send[] tagged with the target channel
// (via 'router' -> devices, via 'dealer' -> proxy, via 'consume' -> local).

const f = (...parts: string[]) => parts.map(p => Buffer.from(p))
const str = (frames: Buffer[]) => frames.map(b => b.toString())

describe('ProcessorRouting: device-directed down (from proxy DEALER)', () => {
    it('routes D to the device by deviceKey, forwarding the reply-path unchanged', () => {
        const routing = new ProcessorRouting()
        // from proxy DEALER (no identity frame): [D, providerName, serial, api-1, body]
        const inbound = f(KIND.DEVICE, 'provider-a', 'serial-1', 'api-1', 'body')

        const sends = routing.routeFromProxy(inbound)

        expect(sends).toHaveLength(1)
        expect(sends[0].via).toBe('router')
        expect(sends[0].target!.toString()).toBe(deviceKey('provider-a', 'serial-1'))
        // reply-path forwarded as-is (processor does not push its own identity)
        expect(str(sends[0].frames)).toEqual([KIND.DEVICE, 'provider-a', 'serial-1', 'api-1', 'body'])
    })

    it('only accepts sync requests and withdrawals from the proxy', () => {
        const routing = new ProcessorRouting()
        expect(routing.routeFromProxy(f(KIND.SYNC))[0].via).toBe('sync')
        expect(routing.routeFromProxy(f(KIND.WITHDRAW, 'p\0d'))).toEqual([])
        for (const kind of [KIND.HELLO, KIND.INVALIDATE]) expect(routing.routeFromProxy(f(kind))).toEqual([])
        for (const kind of [KIND.SYNC, KIND.WITHDRAW, KIND.INVALIDATE]) {
            expect(routing.routeFromDevice(f('p\0d', kind))).toEqual([])
        }
    })
})

describe('ProcessorRouting: device paths', () => {
    it('sends only transitions, forgets expired devices and confirms once after replay', () => {
        const routing = new ProcessorRouting()
        const key = deviceKey('p', 'a'), other = deviceKey('p', 'b')
        expect([...routing.snapshot()]).toEqual([])
        expect(routing.learn(key, false)).toEqual(Buffer.from('1'))
        for (let i = 0; i < 10000; i++) expect(routing.learn(key, false)).toBeUndefined()
        expect(routing.learn(other, true)).toEqual(Buffer.from('2'))
        expect([...routing.snapshot()].map(str)).toEqual([[KIND.RESTORE, key, 'n', '1'], [KIND.RESTORE, other, 's', '2']])
        expect(routing.learn(key, false)).toEqual(Buffer.from('1'))
        expect(routing.learn(key, false)).toBeUndefined()
        expect(routing.forget(key)).toEqual(Buffer.from('1'))
        expect(routing.forget(key)).toBeUndefined()
        expect([...routing.snapshot()].map(str)).toEqual([[KIND.RESTORE, other, 's', '2']])
        routing.clear()
        expect([...routing.snapshot()]).toEqual([])
    })
})

describe('ProcessorRouting: reply up (from device ROUTER)', () => {
    it('forwards an R reply up to the proxy, stripping the ROUTER-added device identity', () => {
        const routing = new ProcessorRouting()
        // from a device over the ROUTER: [deviceKeyId, R, api-1, body]
        const devId = deviceKey('provider-a', 'serial-1')
        const inbound = f(devId, KIND.REPLY, 'api-1', 'reply-body')

        const sends = routing.routeFromDevice(inbound)

        expect(sends).toHaveLength(1)
        expect(sends[0].via).toBe('dealer')
        expect(sends[0].target).toBeUndefined()
        // identity stripped; reply-path forwarded up unchanged
        expect(str(sends[0].frames)).toEqual([KIND.REPLY, 'api-1', 'reply-body'])
    })
})

describe('ProcessorRouting: device event (from device ROUTER)', () => {
    it('surfaces an E event for local consumption, keeping the sender identity and body', () => {
        const routing = new ProcessorRouting()
        // from a device over the ROUTER: [deviceKeyId, E, body]
        const devId = deviceKey('provider-a', 'serial-1')
        const inbound = f(devId, KIND.EVENT, 'body')

        const sends = routing.routeFromDevice(inbound)

        expect(sends).toHaveLength(1)
        // 'consume': glue decodes + dispatches locally; message type determines
        // whether to call dbapi or forward to app.
        expect(sends[0].via).toBe('consume')
        // sender identity preserved so a reply can be addressed back
        expect(sends[0].sender!.toString()).toBe(devId)
        // raw Envelope body handed over untouched
        expect(sends[0].frames).toHaveLength(1)
        expect(sends[0].frames[0].toString()).toBe('body')
    })

    it('drops an unknown device kind', () => {
        const routing = new ProcessorRouting()
        const devId = deviceKey('provider-a', 'serial-1')
        const inbound = f(devId, 'Z', 'body')

        expect(routing.routeFromDevice(inbound)).toEqual([])
    })
})

it('ignores stale control frames after a quick return and coalesces current hints', () => {
    const routing = new ProcessorRouting()
    const key = deviceKey('farm', 'serial')
    const old = routing.learn(key, false)!
    routing.forget(key)
    const current = routing.learn(key, false)!
    expect(routing.takeInvalidation(key)).toBe(true)
    expect(routing.routeFromProxy(f(KIND.WITHDRAW, key, old.toString()))).toEqual([])
    routing.routeFromProxy(f(KIND.INVALIDATE, key, old.toString()))
    expect(routing.takeInvalidation(key)).toBe(false)
    for (let i = 0; i < 100; i++) routing.routeFromProxy(f(KIND.INVALIDATE, key, current.toString()))
    expect(routing.takeInvalidation(key)).toBe(true)
    expect(routing.takeInvalidation(key)).toBe(false)
    expect(routing.routeFromProxy(f(KIND.WITHDRAW, key, current.toString()))[0].via).toBe('forget')
})
