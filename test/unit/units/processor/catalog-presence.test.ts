import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {CatalogPresence, type PresenceStore} from '../../../../lib/units/processor/catalog-presence.js'
import {deviceKey} from '../../../../lib/wire/frame.js'
import {DeviceAbsentMessage, Envelope} from '../../../../lib/wire/wire.js'
import {Any} from '../../../../lib/wire/google/protobuf/any.js'

const key = deviceKey('farm', 'a')
const rows = [{serial: 'a', provider: {name: 'farm'}}]
const teardown: Array<() => void> = []

function setup() {
    const before = vi.fn<PresenceStore['before']>(async () => rows)
    const set = vi.fn<PresenceStore['set']>(async () => ({matchedCount: 1}))
    const publish = vi.fn()
    const error = vi.fn()
    const routes = new Set<string>()
    const catalog = new CatalogPresence({before, set}, k => routes.has(k), publish, error)
    const online = () => {
        routes.add(key)
        catalog.online(key)
    }
    const offline = () => {
        routes.delete(key)
        catalog.offline(key)
    }
    const close = () => { routes.clear(); catalog.close() }
    teardown.push(close)
    return {routes, online, offline, catalog, set, before, publish, error, close}
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
    for (const stop of teardown.splice(0)) stop()
    vi.useRealTimers()
})

describe('catalog presence', () => {
    it('publishes accepted transitions and stops the local timer on close', async () => {
        const h = setup()
        h.online()
        await vi.advanceTimersByTimeAsync(1)
        expect(h.publish).toHaveBeenCalledOnce()
        h.offline()
        await vi.advanceTimersByTimeAsync(1)
        expect(h.set).toHaveBeenCalledTimes(2)
        expect(Any.contains(Envelope.fromBinary(h.publish.mock.calls[1][0]).message!, DeviceAbsentMessage)).toBe(true)
    })

    it('publishes no false absent when the atomic cutoff predicate no longer matches', async () => {
        const h = setup()
        h.set.mockResolvedValueOnce({matchedCount: 0})
        await h.catalog.start(300)
        await vi.advanceTimersByTimeAsync(299)
        expect(h.set).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(h.set).toHaveBeenCalledWith('a', 'farm', false, Date.now(), h.before.mock.calls[0][0], expect.any(Function))
        expect(h.publish).not.toHaveBeenCalled()
    })

    it('ignores a silent device announced and removed during a delayed startup read', async () => {
        const h = setup()
        const read = h.catalog.start(300)
        h.catalog.cancel(key)
        await read
        await vi.advanceTimersByTimeAsync(500)
        expect(h.set).not.toHaveBeenCalled()
        expect(h.publish).not.toHaveBeenCalled()
    })

    it('retries a failed read, then spares an adopted device', async () => {
        const h = setup()
        h.before.mockRejectedValueOnce(new Error('temporary'))
        await h.catalog.start(300)
        await vi.advanceTimersByTimeAsync(1000)
        h.online()
        await vi.advanceTimersByTimeAsync(350)
        expect(h.before).toHaveBeenCalledTimes(2)
        expect(h.set).toHaveBeenCalledOnce()
        expect(h.set.mock.calls[0][2]).toBe(true)
    })

    it('supersedes a failed write and retries only the latest state', async () => {
        const h = setup()
        h.set.mockRejectedValueOnce(new Error('temporary'))
        h.online()
        await vi.advanceTimersByTimeAsync(1)
        h.offline()
        await vi.advanceTimersByTimeAsync(1000)
        expect(h.set.mock.calls.map(call => call[2])).toEqual([true, false])
        expect(h.publish).toHaveBeenCalledOnce()
        expect(h.error).toHaveBeenCalledOnce()
    })

    it('serializes slow writes and suppresses stale notifications', async () => {
        const h = setup()
        let resume!: () => void
        h.set.mockImplementationOnce(() => new Promise(resolve => { resume = () => resolve({matchedCount: 1}) }))
        h.online()
        h.offline()
        h.online()
        expect(h.set).toHaveBeenCalledOnce()
        resume()
        await vi.advanceTimersByTimeAsync(1)
        expect(h.set.mock.calls.map(call => call[2])).toEqual([true, true])
        expect(h.publish).toHaveBeenCalledOnce()
    })

    it('bounds concurrent writes during recovery and closes without late events', async () => {
        const h = setup()
        h.before.mockResolvedValueOnce(Array.from({length: 2000}, (_, i) => ({serial: String(i)})))
        let unblock!: () => void
        const gate = new Promise<void>(resolve => { unblock = resolve })
        h.set.mockImplementation(async () => { await gate; return {matchedCount: 1} })
        await h.catalog.start(100)
        await vi.advanceTimersByTimeAsync(100)
        expect(h.set).toHaveBeenCalledTimes(16)
        h.close()
        unblock()
        await vi.advanceTimersByTimeAsync(100)
        expect(h.publish).not.toHaveBeenCalled()
        expect(h.set).toHaveBeenCalledTimes(16)
        expect(vi.getTimerCount()).toBe(0)
    })

    it('defers an inconclusive lookup without delaying local TTL or explicit disconnect', async () => {
        const set = vi.fn(async () => ({matchedCount: 1}))
        const lookup = vi.fn(async () => undefined)
        const catalog = new CatalogPresence({before: async () => rows, set}, () => false, vi.fn(), vi.fn(), undefined, lookup)
        await catalog.start(100)
        await vi.advanceTimersByTimeAsync(3500)
        expect(set).not.toHaveBeenCalled()
        catalog.cancel(key)
        await vi.advanceTimersByTimeAsync(1000)
        expect(set).not.toHaveBeenCalled()
        catalog.offline(key)
        expect(set).toHaveBeenCalledOnce()
        catalog.close()
        expect(vi.getTimerCount()).toBe(0)
    })

    it('keeps same-serial changes independent and signals even a cancelled commit', async () => {
        const invalidate = vi.fn(), publish = vi.fn()
        let finish!: () => void
        const gate = new Promise<void>(resolve => { finish = resolve })
        const set = vi.fn<PresenceStore['set']>(async (_, provider) => {
            if (provider === 'farm') await gate
            return {matchedCount: 1}
        })
        const catalog = new CatalogPresence({before: async () => [], set}, () => false, publish, vi.fn(), invalidate)
        catalog.offline(key)
        catalog.offline(deviceKey('other', 'a'))
        expect(set).toHaveBeenCalledTimes(2)
        catalog.cancel(key)
        finish()
        await vi.advanceTimersByTimeAsync(1)
        expect(invalidate).toHaveBeenCalledWith(key)
        expect(invalidate).toHaveBeenCalledWith(deviceKey('other', 'a'))
        expect(publish).toHaveBeenCalledOnce()
        catalog.close()
    })
})
