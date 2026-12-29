/*
 * Device group updates that run as MongoDB aggregation pipelines: their
 * semantics only show on a real server. Opt-in, against a throwaway database:
 *   MONGODB_INTEGRATION_TESTS=1 npx vitest run test/unit/db/device-group.integration.test.ts
 * MONGODB_PORT_27017_TCP points to the server (default mongodb://127.0.0.1:27017).
 */
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest'

const enabled = process.env.MONGODB_INTEGRATION_TESTS === '1'

describe.skipIf(!enabled)('device group updates (real MongoDB)', () => {
    let db: any
    let dbapi: any
    const devices = () => db.connection.collection('devices')
    const group = (serial: string) => devices().findOne({serial}).then((device: any) => device.group)

    beforeAll(async() => {
        process.env.MONGODB_DB_NAME = `devicehub_test_${process.pid}_${Date.now()}`
        db = (await import('../../../lib/db/index.js')).default
        dbapi = (await import('../../../lib/db/api.js')).default
        await db.connect()
    })

    afterAll(async() => {
        await db?.connection.dropDatabase()
        await db?.connection.client.close()
    })

    beforeEach(() => devices().deleteMany({}))

    const insert = (serial: string, groupFields: Record<string, unknown>) =>
        devices().insertOne({serial, group: {id: 'g1', origin: 'g1', name: 'one', originName: 'one', ...groupFields}})

    describe('moving an origin', () => {
        const target = {id: 'B', name: 'New origin', class: 'bookable', dates: [{}], users: [], devices: []}

        beforeEach(async() => {
            await db.groups.deleteMany({})
            await db.groups.insertMany([
                {...target, id: 'A', devices: ['s1']},
                {...target},
                {...target, id: 'T', class: 'once', owner: {email: 'owner'}, devices: ['s1']}
            ])
        })

        it('preserves the current booking and returns to the new origin when it ends', async() => {
            const {moveDeviceOrigin, finishDeviceBooking} = await import('../../../lib/db/device-placement.js')
            await insert('s1', {id: 'T', origin: 'A', name: 'booking', lock: true})
            expect(await moveDeviceOrigin('s1', 'B')).toBe('moved')
            expect(await group('s1')).toMatchObject({id: 'T', origin: 'B', name: 'booking', lock: true})
            expect((await db.groups.findOne({id: 'A'})).devices).toEqual([])
            expect((await db.groups.findOne({id: 'B'})).devices).toEqual(['s1'])
            expect((await db.groups.findOne({id: 'T'})).devices).toEqual(['s1'])
            expect(await moveDeviceOrigin('s1', 'B')).toBe('unchanged')
            await finishDeviceBooking('s1', 'another-booking')
            expect((await group('s1')).id).toBe('T')
            await finishDeviceBooking('s1', 'T')
            expect(await group('s1')).toMatchObject({id: 'B', origin: 'B', name: target.name, lock: true})
        })

        it('moves the current group with the origin outside a booking window', async() => {
            const {moveDeviceOrigin} = await import('../../../lib/db/device-placement.js')
            await insert('s1', {id: 'A', origin: 'A'})
            expect(await moveDeviceOrigin('s1', 'T')).toBe('invalid origin')
            expect(await moveDeviceOrigin('s1', 'B', {allowedOrigins: []})).toBe('not found')
            expect(await moveDeviceOrigin('s1', 'B')).toBe('moved')
            expect(await group('s1')).toMatchObject({id: 'B', origin: 'B'})
        })

        it('keeps the existing booking admission rule', async() => {
            const {moveDeviceOrigin} = await import('../../../lib/db/device-placement.js')
            await insert('s1', {id: 'T', origin: 'A'})
            await db.groups.updateOne({id: 'B'}, {$set: {users: ['owner']}})
            expect(await moveDeviceOrigin('s1', 'B')).toBe('booked')
            expect(await group('s1')).toMatchObject({id: 'T', origin: 'A'})
        })
    })

    it('advances recurring windows once across two API instances and charges quota once', async() => {
        const {advanceBooking} = await import('../../../lib/units/api/booking-scheduler.js')
        const {moveDeviceOrigin} = await import('../../../lib/db/device-placement.js')
        await db.groups.deleteMany({})
        const dates = [1, 3].map(day => ({start: new Date(day * 1000), stop: new Date((day + 1) * 1000)}))
        const base = {users: [], dates, devices: [], class: 'bookable', repetitions: 0, state: 'ready'}
        await db.groups.insertMany([{...base, id: 'A', devices: ['s1']}, {...base, id: 'B'},
            {...base, id: 'T', class: 'daily', isActive: true, devices: ['s1'], repetitions: 1,
                owner: {email: 'owner'}, duration: 2000, users: ['owner']}])
        await db.users.insertOne({email: 'owner', groups: {subscribed: ['T'], quotas: {consumed: {number: 1, duration: 2000}}}})
        await insert('s1', {id: 'T', origin: 'A'})
        expect(await moveDeviceOrigin('s1', 'B')).toBe('moved')
        const advance = (time: number) => advanceBooking('T', new Date(time))
        expect((await Promise.all([advance(2000), advance(2000)])).filter(Boolean)).toEqual(['updated'])
        expect(await group('s1')).toMatchObject({id: 'B', origin: 'B'})
        expect(await db.groups.findOne({id: 'T'})).toMatchObject({isActive: false, repetitions: 0, dates: [dates[1]]})
        expect((await db.users.findOne({email: 'owner'})).groups.quotas.consumed.duration).toBe(1000)
        await advance(3000)
        expect(await group('s1')).toMatchObject({id: 'T', origin: 'B'})
        expect((await Promise.all([advance(4000), advance(4000)])).filter(Boolean)).toEqual(['deleted'])
        expect(await group('s1')).toMatchObject({id: 'B', origin: 'B'})
        expect((await db.users.findOne({email: 'owner'})).groups).toMatchObject({
            subscribed: [], quotas: {consumed: {number: 0, duration: 0}}
        })
    })

    it('prevents competing future bookings by different users from selecting the same device', async() => {
        const start = new Date(Date.now() + 60_000)
        const stop = new Date(start.getTime() + 60_000)
        const emails = ['future-owner-a', 'future-owner-b']
        await db.users.insertMany(emails.map(email => ({
            email, groups: {quotas: {allocated: {duration: 60_000}, consumed: {duration: 0}}}
        })))
        await db.groups.insertMany(emails.map(id => ({
            id, class: 'once', state: 'ready', isActive: false, owner: {email: id}, dates: [{start, stop}],
            devices: [], repetitions: 0, duration: 0, users: [id]
        })))
        await devices().insertOne({
            serial: 'available-serial', present: true, ready: true, status: 3, owner: null,
            group: {id: 'g1', origin: 'g1', class: 'bookable', lock: false}
        })
        const options = {groups: ['g1'], filters: {}, amount: 1, needAmount: true}
        const results = await Promise.allSettled(emails.map(id => dbapi.addAvailableGroupDevices(id, options)))
        expect(results.filter(result => result.status === 'fulfilled')).toEqual([
            expect.objectContaining({value: expect.objectContaining({devices: ['available-serial'], isActive: false})})
        ])
        expect(results.filter(result => result.status === 'rejected')).toEqual([
            {status: 'rejected', reason: 'not enough free devices'}
        ])
        expect(await group('available-serial')).toMatchObject({id: 'g1', origin: 'g1'})
    })

    it('retries catalog delivery independently on each gateway after commit', async() => {
        const {followCatalog, catalogTransaction, appendCatalogEvent} = await import('../../../lib/db/catalog-events.js')
        const seen: number[][] = [[], []]
        let rejected = false
        const stops = await Promise.all(seen.map(async(list, i) => followCatalog(async batch => {
            if (i === 0 && !rejected) { rejected = true; throw new Error('temporary disconnect') }
            list.push(...batch.map(row => row.revision))
        }, () => {}, () => {})))
        try {
            await expect(catalogTransaction(async session => {
                await appendCatalogEvent({type: 'group', id: 'aborted', publicSchedule: false}, session)
                throw new Error('abort')
            })).rejects.toThrow('abort')
            await catalogTransaction(session => appendCatalogEvent({type: 'group', id: 'x', publicSchedule: false}, session))
            await vi.waitFor(() => {
                expect(seen[0]).toHaveLength(1)
                expect(seen[0]).toEqual(seen[1])
            }, {timeout: 5000})
            expect(await db.collection('catalogEvents').countDocuments({type: 'group', id: 'aborted', publicSchedule: false})).toBe(0)
        }
        finally { for (const stop of stops) stop() }
    })

    it('persists alert edits and preserves the shared alert when resetting personal settings', async() => {
        const {STF_ADMIN_EMAIL} = await import('../../../lib/util/apiutil.js')
        await db.users.insertOne({email: STF_ADMIN_EMAIL, privilege: 'admin', settings: {dateFormat: 'yyyy'}})
        expect(await dbapi.updateUsersAlertMessage({activation: 'True', data: 'Maintenance'})).toMatchObject({
            matchedCount: 1, modifiedCount: 1, alertMessage: {activation: 'True', data: 'Maintenance'}
        })
        await dbapi.updateUsersAlertMessage({level: 'Warning'})
        await dbapi.resetUserSettings(STF_ADMIN_EMAIL)
        expect((await dbapi.loadUser(STF_ADMIN_EMAIL)).settings).toEqual({
            alertMessage: {activation: 'True', data: 'Maintenance', level: 'Warning'}
        })
        const events = await db.collection('catalogEvents').find({type: 'alert'}).toArray()
        expect(events).toHaveLength(2)
    })

    it('retains direct membership and access through another team after a removal', async() => {
        await db.groups.insertOne({id: 'team-group', users: [], moderators: [], owner: {email: 'boss'}})
        await db.users.insertMany(['member', 'direct'].map(email => ({email, groups: {subscribed: []}})))
        await dbapi.addGroupUser('team-group', 'direct')
        const first = await dbapi.createTeam('one', ['team-group'], ['member', 'direct'])
        const second = await dbapi.createTeam('two', ['team-group'], ['member'])
        await dbapi.removeUserFromTeam(first.id, 'member')
        expect((await dbapi.loadUser('member')).groups.subscribed).toContain('team-group')
        await dbapi.deleteTeam(first.id)
        expect((await dbapi.loadUser('direct')).groups.subscribed).toContain('team-group')
        await dbapi.deleteTeam(second.id)
        expect((await dbapi.loadUser('member')).groups.subscribed).not.toContain('team-group')
    })

    it('claims a release once across two consumers and fences a new session after a lost reply', async() => {
        const {startDeviceReleases} = await import('../../../lib/units/api/device-releases.js')
        const jobs = db.collection('deviceReleases')
        const serial = 'lease-device'
        const email = 'lease-user'
        const {insertedId} = await jobs.insertOne({serial, provider: 'p', email, sessionId: 'old', due: new Date(0)})
        await db.devices.insertOne({serial, provider: {name: 'p'}, owner: {email, sessionId: 'old'}})
        const tx = {runTransaction: vi.fn(async () => {
            // The worker applied the release, then a new session started before the acknowledgement.
            await db.devices.updateOne({serial, 'owner.sessionId': 'old'}, {$set: {'owner.sessionId': 'new'}})
            throw Error('lost acknowledgement')
        })}
        const start = () => Promise.all([startDeviceReleases(tx), startDeviceReleases(tx)])
        const stops = await start()
        try {
            await vi.waitFor(async () => expect((await db.devices.findOne({serial})).owner.sessionId).toBe('new'))
            expect(tx.runTransaction).toHaveBeenCalledOnce()
            expect((await jobs.findOne({_id: insertedId})).due.getTime()).toBeGreaterThan(Date.now())
        }
        finally { stops.forEach(stop => stop()) }
        await jobs.updateOne({_id: insertedId}, {$set: {due: new Date(0)}})
        const restarted = await start()
        try {
            await vi.waitFor(async () => expect(await jobs.findOne({_id: insertedId})).toBeNull())
            expect(tx.runTransaction).toHaveBeenCalledOnce()
            expect((await db.devices.findOne({serial})).owner).toEqual({email, sessionId: 'new'})
        }
        finally { restarted.forEach(stop => stop()) }
    })

    it('rechecks owner, session and privilege before issuing a queued release', async() => {
        const {processRelease} = await import('../../../lib/units/api/device-releases.js')
        const job = {serial: 's', provider: 'p', email: 'controller', sessionId: 'first'}
        const tx = {runTransaction: vi.fn().mockResolvedValue({success: true})}
        await db.devices.insertOne({serial: 's', provider: {name: 'p'}, group: {id: 'B'},
            owner: {email: 'controller', sessionId: 'first'}})
        await db.users.insertOne({email: 'controller', privilege: 'admin', groups: {subscribed: []}})
        await processRelease(job, tx)
        expect(tx.runTransaction).not.toHaveBeenCalled()
        await dbapi.revokeAdmin('controller')
        const queued = await db.collection('deviceReleases').findOne({email: 'controller'})
        expect(queued).toMatchObject(job)
        await processRelease(queued, tx)
        expect(tx.runTransaction.mock.calls[0][3]).toMatchObject({expectedOwner: 'controller', expectedSession: 'first'})
        await db.devices.updateOne({serial: 's'}, {$set: {'owner.sessionId': 'second'}})
        await processRelease(queued, tx)
        expect(tx.runTransaction).toHaveBeenCalledTimes(1)
    })

    describe('lockDeviceByCurrent', () => {
        it('locks a device of one of the user groups', async() => {
            await insert('s1', {lock: false})
            await dbapi.lockDeviceByCurrent(['g1'], 's1')
            expect((await group('s1')).lock).toBe(true)
        })

        // The bug let any user take any device
        it('does not lock a device of another group', async() => {
            await insert('s1', {id: 'other', lock: false})
            const stats = await dbapi.lockDeviceByCurrent(['g1'], 's1')
            expect(stats.modifiedCount).toBe(0)
            expect((await group('s1')).lock).toBe(false)
        })

        it('does not lock a device locked by someone else', async() => {
            await insert('s1', {lock: true})
            const stats = await dbapi.lockDeviceByCurrent(['g1'], 's1')
            expect(stats.modifiedCount).toBe(0)
            expect((await group('s1')).lock).toBe(true)
        })

        // The bug removed the field of every device it was asked to lock
        it('locks a device without a lock field', async() => {
            await insert('s1', {})
            await dbapi.lockDeviceByCurrent(['g1'], 's1')
            expect((await group('s1')).lock).toBe(true)
        })
    })

    describe('lockDeviceByOrigin', () => {
        it('locks a device whose origin group is one of the user groups', async() => {
            await insert('s1', {id: 'booking', lock: false})
            await dbapi.lockDeviceByOrigin(['g1'], 's1')
            expect((await group('s1')).lock).toBe(true)
        })

        it('does not lock a device of another origin group', async() => {
            await insert('s1', {origin: 'other', lock: false})
            const stats = await dbapi.lockDeviceByOrigin(['g1'], 's1')
            expect(stats.modifiedCount).toBe(0)
            expect((await group('s1')).lock).toBe(false)
        })
    })

    describe('updateDeviceGroupName', () => {
        it('renames the current group of a device sitting in its origin group', async() => {
            await insert('s1', {})
            await dbapi.updateDeviceGroupName('s1', {id: 'g1', name: 'renamed', class: 'bookable'})
            expect(await group('s1')).toMatchObject({name: 'renamed', originName: 'renamed'})
        })

        it('keeps the name of a booking when its origin group is renamed', async() => {
            await insert('s1', {id: 'booking', name: 'my booking'})
            await dbapi.updateDeviceGroupName('s1', {id: 'g1', name: 'renamed', class: 'bookable'})
            expect(await group('s1')).toMatchObject({name: 'my booking', originName: 'renamed'})
        })

        it('keeps the names when an inactive booking is renamed', async() => {
            await insert('s1', {id: 'booking', name: 'my booking'})
            await dbapi.updateDeviceGroupName('s1', {id: 'booking', name: 'renamed', class: 'once', isActive: false})
            expect(await group('s1')).toMatchObject({name: 'my booking', originName: 'one'})
        })
    })
})
