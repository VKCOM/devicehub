import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from 'vitest'
import {setTimeout as sleep} from 'node:timers/promises'
import {DealerSocket} from '../../../../lib/util/zmqsocket.js'
import {DeviceTransport} from '../../../../lib/wire/device-transport.js'
import {AppTransport} from '../../../../lib/wire/app-transport.js'
import {TransactionManager} from '../../../../lib/wire/transmanager.js'
import {deviceKey} from '../../../../lib/wire/frame.js'
import {ConnectGetForwardUrlMessage, DeviceHeartbeatMessage, DeviceIntroductionMessage, DeviceAbsentMessage,
    DeviceIosIntroductionMessage, DeviceReadyMessage, DeviceStatus} from '../../../../lib/wire/wire.js'
import util from '../../../../lib/wire/util.js'
import proxy from '../../../../lib/units/proxy/index.js'

describe.skipIf(process.env.MONGODB_INTEGRATION_TESTS !== '1')('worker handoff with MongoDB and ZeroMQ', () => {
    let db: typeof import('../../../../lib/db/index.js').default
    let processor: typeof import('../../../../lib/units/processor/index.js').default
    const cleanup: Array<() => unknown> = []
    const provider = {name: 'farm', channel: 'solo'}
    const owner = {email: 'operator@example.test', sessionId: 'active'}

    beforeAll(async () => {
        process.env.MONGODB_DB_NAME = 'handoff_test_' + process.pid + '_' + Date.now()
        db = (await import('../../../../lib/db/index.js')).default
        processor = (await import('../../../../lib/units/processor/index.js')).default
        await db.connect()
        await db.devices.createIndex({serial: 1}, {unique: true})
    })
    afterEach(async () => {
        for (const close of cleanup.splice(0).reverse()) await close()
    })
    afterAll(async () => {
        await db.connection.dropDatabase()
        await db.client.close()
    })

    it('refuses to take a live serial from another provider and fences late status updates', async () => {
        const serial = 'same-emulator'
        const {registerCatalogDevice} = await import('../../../../lib/db/catalog-devices.js')
        const dbapi = (await import('../../../../lib/db/models/all/index.js')).default
        await db.groups.insertOne({id: 'root', name: 'Root', privilege: 'root', dates: [{}]})
        await db.devices.insertOne({serial, provider, owner, present: true, channel: 'solo', ready: true,
            status: DeviceStatus.ONLINE, presenceChangedAt: new Date()})
        const other = {name: 'other'}
        await expect(registerCatalogDevice(serial, {provider: other})).rejects.toMatchObject({code: 11000})
        await dbapi.setDeviceReady(serial, 'wrong', other.name)
        await dbapi.saveDeviceStatus(serial, DeviceStatus.OFFLINE, other.name)
        expect(await db.devices.findOne({serial})).toMatchObject({
            provider, owner, present: true, ready: true, channel: 'solo', status: DeviceStatus.ONLINE})
        await db.devices.deleteOne({serial})
    })

    it('keeps local expiry and unplug working through a proxy outage longer than TTL', async () => {
        const ttl = process.env.LONG_TTL_TEST === '1' ? 30000 : 1500
        const address = 'tcp://127.0.0.1:19639'
        const start = async () => {
            const gate = await proxy({endpoints: {router: address}})
            cleanup.push(() => gate.router.close())
            return gate
        }
        const gate = await start()
        const app = new AppTransport(new DealerSocket().connect(address))
        cleanup.push(() => app.close())
        const tx = new TransactionManager(app)
        let subscriptions = 0
        app.on('subscribed', () => subscriptions++)
        app.registerBroadcast(true)
        const endpoint = 'inproc://alone'
        const serials = ['live', 'expired', 'unplugged', 'orphan']
        await db.devices.insertMany(serials.map(serial => ({serial, provider, owner, present: true,
            presenceChangedAt: new Date(1), usage: 'automation', channel: 'solo'})))
        const proc = await processor({publicIp: 'localhost', heartbeatTimeout: ttl,
            endpoints: {proxy: [address], deviceRouter: endpoint}})
        cleanup.push(proc.shutdown)
        const executions = vi.fn()
        const [live, , unplugged] = serials.slice(0, 3).map(serial => {
            const dealer = new DealerSocket({routingId: deviceKey(provider.name, serial)}).connect(endpoint)
            const worker = new DeviceTransport(dealer)
            cleanup.push(() => worker.close())
            worker.on('message', channel => {
                executions(channel)
                worker.send([channel, util.reply(serial).okay('single')])
            })
            const beat = () => worker.send([util.global, util.pack(DeviceHeartbeatMessage, {serial})])
            beat()
            return {beat, unplug: () => worker.send([util.global, util.pack(DeviceAbsentMessage, {serial})])}
        })
        const row = (serial: string) => db.devices.findOne({serial})
        await vi.waitFor(async () => {
            expect(gate.routes.size).toBe(3)
            expect(subscriptions).toBeGreaterThan(0)
            expect((await row('live'))!.presenceChangedAt.getTime()).toBeGreaterThan(1)
        })
        const current = await row('live')
        const timer = setInterval(live.beat, ttl / 3)
        cleanup.push(() => clearInterval(timer))
        await gate.router.close()
        const previous = subscriptions
        unplugged.unplug()
        await vi.waitFor(async () => expect(await row('unplugged')).toMatchObject({present: false, owner: null}))
        await sleep(ttl + 300)
        expect(await row('expired')).toMatchObject({present: false, owner: null})
        expect(await row('live')).toEqual(current)
        const restored = await start()
        await vi.waitFor(async () => {
            expect(restored.routes.size).toBe(1)
            expect(subscriptions).toBeGreaterThan(previous)
            expect(await row('orphan')).toMatchObject({present: false, owner: null})
        }, {timeout: 5000})
        const reply = await tx.runTransaction(provider.name, 'live', ConnectGetForwardUrlMessage, {}, {timeout: 1200})
        expect(reply.data).toBe('single')
        expect(executions).toHaveBeenCalledOnce()
        expect(await row('live')).toEqual(current)
    }, 42000)

    it.each(['Android', 'iOS'])('preserves a %s session and rejects stale disconnects', async serial => {
        const address = 'inproc://handoff-' + serial
        const router = await proxy({endpoints: {router: address}})
        cleanup.push(() => router.router.close())
        const app = new AppTransport(new DealerSocket().connect(address))
        cleanup.push(() => app.close())
        const tx = new TransactionManager(app)
        const key = deviceKey(provider.name, serial)
        const row = () => db.devices.findOne({serial})
        const start = async (name: string) => {
            const endpoint = address + name
            const proc = await processor({name, publicIp: 'localhost', heartbeatTimeout: 1200,
                endpoints: {proxy: [address], deviceRouter: endpoint}})
            cleanup.push(proc.shutdown)
            const transport = new DeviceTransport(new DealerSocket({routingId: key}).connect(endpoint))
            cleanup.push(() => transport.close())
            transport.on('message', channel => {
                if (channel) transport.send([channel, util.reply(serial).okay(name)])
            })
            const beat = () => transport.send([util.global, util.pack(DeviceHeartbeatMessage, {serial})])
            return {proc, transport, beat}
        }
        await db.devices.insertOne({serial, provider, group: {id: 'g', origin: 'g'}, owner,
            present: true, usage: 'automation', bookedBefore: 123, channel: 'solo', presenceChangedAt: new Date(1)})
        const a = await start('first')
        const intro = {serial, provider, status: DeviceStatus.ONLINE}
        if (serial === 'iOS') await a.transport.register(DeviceIosIntroductionMessage, intro)
        else await a.transport.register(DeviceIntroductionMessage, intro)
        a.transport.send([util.global, util.pack(DeviceReadyMessage, {serial, channel: 'solo'}, a.transport.instanceId)])
        await vi.waitFor(async () => expect(await row()).toMatchObject({owner, ready: true, bookedBefore: 123}))
        a.transport.send([util.global, util.pack(DeviceReadyMessage, {serial, channel: 'stale'}, 'previous-worker')])
        const old = await row()
        const b = await start('second')
        b.beat()
        await vi.waitFor(() => expect(a.proc.routing.has(key)).toBe(false))
        await vi.waitFor(async () => expect((await row())!.presenceChangedAt.getTime()).toBeGreaterThan(old!.presenceChangedAt.getTime()))
        const dbapi = (await import('../../../../lib/db/models/all/index.js')).default
        const late = await dbapi.setDeviceAbsent(serial, Date.now(), provider.name, undefined, old)
        expect(late.matchedCount).toBe(0)
        await a.transport.close()
        expect((await tx.runTransaction(provider.name, serial, ConnectGetForwardUrlMessage, {}, {timeout: 600})).data).toBe('second')
        const stamp = (await row())!.presenceChangedAt
        for (let n = 0; n < 7; n++) {
            await sleep(200)
            b.beat()
        }
        expect(await row()).toMatchObject({owner, usage: 'automation', channel: 'solo', present: true,
            presenceChangedAt: stamp, bookedBefore: 123})
        await vi.waitFor(async () => expect(await row()).toMatchObject({present: false, owner: null,
            usage: null, bookedBefore: 123}), {timeout: 2200})
        b.beat()
        await vi.waitFor(async () => expect(await row()).toMatchObject({present: true, owner: null, usage: null}))
    }, 8000)
})
