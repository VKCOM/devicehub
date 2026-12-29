import {afterEach, describe, expect, it, vi} from 'vitest'
import {setTimeout as sleep} from 'node:timers/promises'
import {DealerSocket} from '../../../../lib/util/zmqsocket.js'
import {AppTransport} from '../../../../lib/wire/app-transport.js'
import {DeviceTransport} from '../../../../lib/wire/device-transport.js'
import {TransactionManager} from '../../../../lib/wire/transmanager.js'
import {deviceKey, encodeRoute, KIND} from '../../../../lib/wire/frame.js'
import type {PresenceStore} from '../../../../lib/units/processor/catalog-presence.js'
import {ConnectGetForwardUrlMessage, DeviceHeartbeatMessage, DeviceAbsentMessage} from '../../../../lib/wire/wire.js'
import wireutil from '../../../../lib/wire/util.js'
import proxy from '../../../../lib/units/proxy/index.js'
import processor from '../../../../lib/units/processor/index.js'
import lifecycle from '../../../../lib/util/lifecycle.js'

vi.mock('../../../../lib/db/index.js', () => ({default: {ensureConnectivity: (fn: unknown) => fn, connect: async () => ({})}}))
vi.mock('../../../../lib/db/models/all/index.js', () => ({default: {}}))
vi.mock('../../../../lib/db/models/device/index.js', () => ({default: {}}))
vi.mock('../../../../lib/db/models/user/index.js', () => ({default: {}}))

const closing: Array<() => unknown> = []
const ttl = 450
let sequence = 0
const waitFor = (condition: () => void) => vi.waitFor(condition, {timeout: 2000, interval: 5})

afterEach(async () => {
    for (const stop of closing.splice(0).reverse()) await stop()
})

async function boot(base = 'inproc://presence-' + ++sequence) {
    const present = new Set(['missing'])
    const changes: Array<[string, boolean]> = []
    const before = vi.fn<PresenceStore['before']>(async () =>
        [...present].map(serial => ({serial, provider: {name: 'farm'}})))
    const commit = (serial: string, provider: string, online: boolean) => {
        expect(provider).toBe('farm')
        if (present.has(serial) === online) return {matchedCount: 0}
        if (online) present.add(serial)
        else present.delete(serial)
        changes.push([serial, online])
        return {matchedCount: 1}
    }
    const set = vi.fn<PresenceStore['set']>(async (...args) => commit(args[0], args[1], args[2]))
    const p = await proxy({endpoints: {router: base}})
    closing.push(() => p.router.close())
    const app = new AppTransport(new DealerSocket().connect(base))
    closing.push(() => app.close())
    const tx = new TransactionManager(app)
    const request = async (serial: string) => (await tx.runTransaction('farm', serial,
        ConnectGetForwardUrlMessage, {}, {timeout: 1200})).data
    const endpoint = (address: string) => 'inproc://workers-' + sequence + '-' + address
    const start = async (address: string) => {
        const proc = await processor({name: 'same-log-name', heartbeatTimeout: base.startsWith('tcp:') ? 3000 : ttl, publicIp: 'localhost',
            endpoints: {proxy: [base], deviceRouter: endpoint(address)}, store: {before, set}})
        closing.push(proc.shutdown)
        return proc
    }
    const attach = (serial: string, address: string) => {
        const dealer = new DealerSocket({routingId: deviceKey('farm', serial)}).connect(endpoint(address))
        const worker = new DeviceTransport(dealer)
        closing.push(() => worker.close())
        worker.on('message', channel => worker.send([channel, wireutil.reply(serial).okay(address)]))
        const heartbeat = () => worker.send([wireutil.global, wireutil.pack(DeviceHeartbeatMessage, {serial})])
        heartbeat()
        const unplug = () => worker.send([wireutil.global, wireutil.pack(DeviceAbsentMessage, {serial})])
        return {heartbeat, unplug, close: () => worker.close()}
    }
    const target = (serial: string) => p.routes.get(deviceKey('farm', serial))?.path.id
    const updates = (serial: string) => changes.filter(([id]) => id === serial).map(call => call[1])
    return {p, before, set, start, attach, target, updates, request, base, commit}
}

describe('one proxy, real in-process ZeroMQ links, mocked catalog', () => {
    it('holds unsent commands during route replay and delivers them exactly once', async () => {
        const h = await boot()
        const proc = new DealerSocket().connect(h.base)
        closing.push(() => proc.close())
        const delivered: string[] = []
        proc.on('frames', ([kind, , serial]) => {
            if (kind.toString() === KIND.DEVICE) delivered.push(serial.toString())
        })
        const app = new DealerSocket().connect(h.base)
        closing.push(() => app.close())
        const input = vi.fn()
        h.p.router.on('frames', input)
        for (const serial of ['restored', 'new-worker']) {
            await app.send(['D', 'farm', serial, 'opaque'].map(s => Buffer.from(s)))
        }
        await waitFor(() => expect(input).toHaveBeenCalledTimes(2))
        const frames = encodeRoute(deviceKey('farm', 'restored'), false, Buffer.from('1'), true)
        await proc.send(frames)
        await proc.send(frames)
        await proc.send(encodeRoute(deviceKey('farm', 'new-worker'), false, Buffer.from('2')))
        await waitFor(() => expect(delivered).toEqual(['restored']))
        await sleep(30)
        expect(delivered).toEqual(['restored'])
    })

    it('scans at processor startup and commits a single transition for an orphan', async () => {
        const h = await boot()
        expect(h.before).not.toHaveBeenCalled()
        await h.start('a')
        await h.start('b')
        expect(h.before).toHaveBeenCalledTimes(2)
        expect(h.set).not.toHaveBeenCalled()
        await waitFor(() => expect(h.updates('missing')).toEqual([false]))
        expect(h.set).toHaveBeenCalledWith('missing', 'farm', false, expect.any(Number), expect.any(Date), expect.any(Function))
    })

    it('routes siblings independently, supports a quick return and ignores the old path beyond TTL', async () => {
        const h = await boot()
        await h.start('a')
        const a = h.attach('moving', 'a')
        const sibling = h.attach('sibling', 'a')
        await waitFor(() => expect(h.updates('sibling')).toEqual([true]))
        const original = h.target('moving')
        expect(await h.request('moving')).toBe('a')
        await h.start('b')
        const b = h.attach('moving', 'b')
        await waitFor(() => expect(h.target('moving')).not.toEqual(original))
        expect(await h.request('moving')).toBe('b')
        expect(await h.request('sibling')).toBe('a')
        a.heartbeat()
        await waitFor(() => expect(h.target('moving')).toEqual(original))
        expect(await h.request('moving')).toBe('a')
        b.heartbeat()
        await waitFor(() => expect(h.target('moving')).not.toEqual(original))
        for (let i = 0; i < 6; i++) {
            await sleep(100)
            b.heartbeat()
            sibling.heartbeat()
        }
        expect(await h.request('moving')).toBe('b')
        expect(h.updates('moving')).toEqual([true])
        expect(h.updates('sibling')).toEqual([true])
        expect(h.before).toHaveBeenCalledTimes(2)
        expect(h.set.mock.calls.filter(([id]) => id === 'sibling')).toHaveLength(1)
    })

    it('repairs a late offline commit on the next heartbeat only, then stays off the DB', async () => {
        const h = await boot()
        await h.start('a')
        await h.start('b')
        const a = h.attach('moving', 'a')
        await waitFor(() => expect(h.target('moving')).toBeDefined())
        let finish!: () => void
        const gate = new Promise<void>(resolve => { finish = resolve })
        h.set.mockImplementationOnce(async (serial, provider, present) => {
            await gate
            return h.commit(serial, provider, present)
        })
        a.unplug()
        await waitFor(() => expect(h.set).toHaveBeenCalledTimes(2))
        const b = h.attach('moving', 'b')
        await waitFor(() => expect(h.set).toHaveBeenCalledTimes(3))
        expect(await h.request('moving')).toBe('b')
        finish()
        await waitFor(() => expect(h.updates('moving')).toEqual([true, false]))
        await waitFor(() => {
            b.heartbeat()
            expect(h.updates('moving')).toEqual([true, false, true])
        })
        for (let i = 0; i < 100; i++) b.heartbeat()
        expect(await h.request('moving')).toBe('b')
        expect(h.set.mock.calls.filter(([id]) => id === 'moving')).toHaveLength(4)
    })

    it('expires the dead process even when a replacement starts with the same name', async () => {
        const h = await boot()
        const a = await h.start('a')
        h.attach('lost', 'a')
        await waitFor(() => expect(h.updates('lost')).toEqual([true]))
        a.shutdown()
        await h.start('b')
        const live = h.attach('other', 'b')
        for (let i = 0; i < 6; i++) {
            await sleep(100)
            live.heartbeat()
        }
        expect(h.target('lost')).toBeUndefined()
        expect(h.updates('lost')).toEqual([true, false])
        expect(h.updates('other')).toEqual([true])
        expect(await h.request('other')).toBe('b')
    })

    it('replays live paths on a fresh proxy without restarting the worker', async () => {
        const h = await boot('tcp://127.0.0.1:19630')
        await h.start('a')
        h.attach('survivor', 'a')
        await waitFor(() => expect(h.updates('survivor')).toEqual([true]))
        expect(await h.request('survivor')).toBe('a')
        await h.p.router.close()
        const replacement = await proxy({endpoints: {router: h.base}})
        closing.push(() => replacement.router.close())
        await waitFor(() => expect(replacement.routes.size).toBe(1))
        expect(await h.request('survivor')).toBe('a')
        expect(h.before).toHaveBeenCalledOnce()
        expect(h.updates('survivor')).not.toContain(false)
    })

    it('releases lifecycle callbacks and live routes on shutdown', async () => {
        const original = lifecycle.cleanups.length
        const h = await boot()
        const a = await h.start('a')
        h.attach('device', 'a')
        await waitFor(() => expect(h.p.routes.size).toBe(1))
        a.shutdown()
        await h.p.router.close()
        expect(h.p.routes.size).toBe(0)
        expect(lifecycle.cleanups.length).toBe(original)
    })
})
