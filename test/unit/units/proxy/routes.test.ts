import {describe, it, expect, vi} from 'vitest'
import {RouteTable} from '../../../../lib/units/proxy/routes.js'

describe('opaque paths without presence state', () => {
    const id = Buffer.from('one')
    const other = Buffer.from('two')
    const key = 'alpha'

    it('ignores late withdrawals and old snapshots after handoff', () => {
        const routes = new RouteTable()
        routes.announce(id, key, false, id)
        expect(routes.announce(other, key, false, id)).toMatchObject({path: {id}, token: id})
        routes.announce(id, key, true, id)
        expect(routes.withdraw(id, key, id)).toBe(false)
        expect(routes.get(key)?.path.id).toEqual(other)
    })

    it('ignores a delayed send failure after the same path acquired a new binding', () => {
        const routes = new RouteTable()
        routes.announce(id, key, false, id)
        routes.announce(id, key, false, other)
        expect(routes.withdraw(id, key, id)).toBe(false)
        expect(routes.get(key)?.token).toEqual(other)
    })

    it('repairs a missed withdrawal only after a complete snapshot', () => {
        const routes = new RouteTable()
        routes.announce(id, key, false, id)
        routes.announce(id, 'beta', false, id)
        routes.hello(id)
        routes.announce(id, key, true, id)
        expect(routes.size).toBe(2)
        routes.synchronized(id)
        expect(routes.size).toBe(1)
        expect(routes.has(key)).toBe(true)
    })

    it('does not arm any TTL or expire routes on its own', () => {
        vi.useFakeTimers()
        try {
            const routes = new RouteTable()
            for (let i = 0; i < 10000; i++) routes.announce(id, String(i), false, id)
            expect(vi.getTimerCount()).toBe(0)
            vi.advanceTimersByTime(3600000)
            expect(routes.size).toBe(10000)
            routes.close()
            expect(routes.size).toBe(0)
        }
        finally { vi.useRealTimers() }
    })
})
