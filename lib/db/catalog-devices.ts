import type {ClientSession, Document, Filter, UpdateFilter} from 'mongodb'
import type {CatalogGroup} from './device-placement.js'
import {BOOKABLE} from '../util/apiutil.js'
import db from './index.js'
import {appendCatalogEvent, catalogTransaction} from './catalog-events.js'

export interface CatalogDevice {
    serial: string
    group?: {id?: string; origin?: string}
    owner?: {email?: string; sessionId?: string} | null
    provider?: {name?: string}
}

export interface DeviceRelease {
    serial: string
    provider: string
    email: string
    sessionId: string
    due: Date
}

export const releaseJobs = () => db.collection<DeviceRelease>('deviceReleases')

interface UpdateCatalogOptions {
    many?: boolean
    checkOwners?: boolean
    session?: ClientSession
}

const projection = {serial: 1, 'group.id': 1, 'group.origin': 1, owner: 1, 'provider.name': 1}
export const readPlacements = (filter: Filter<CatalogDevice>, session: ClientSession) =>
    db.collection<CatalogDevice>('devices').find(filter, {projection, session}).toArray()

export async function queueRelease(device: CatalogDevice, session: ClientSession) {
    if (!device.owner?.email || !device.provider?.name) return
    await releaseJobs().insertOne({serial: device.serial, provider: device.provider.name,
        email: device.owner.email, sessionId: device.owner.sessionId ?? '', due: new Date()}, {session})
}

export async function recordPlacements(devices: readonly CatalogDevice[], session: ClientSession, checkOwners = true) {
    if (!devices.length) return
    await appendCatalogEvent({type: 'placement', devices: devices.map(d => ({
        serial: d.serial, current: d.group?.id, origin: d.group?.origin
    }))}, session)
    if (checkOwners) {
        for (const device of devices) await queueRelease(device, session)
    }
}

// Only infrequent catalog edits use this transaction. Battery, heartbeat, logs
// and other live data use the existing processor broadcast.
export function updateCatalogDevices(
    filter: Filter<CatalogDevice>,
    update: UpdateFilter<CatalogDevice> | Document[],
    {many = false, checkOwners = false, session: existingSession}: UpdateCatalogOptions = {}
) {
    return catalogTransaction(async session => {
        const before = await readPlacements(filter, session)
        const devices = db.collection<CatalogDevice>('devices')
        const result = many ? await devices.updateMany(filter, update, {session}) :
            await devices.updateOne(filter, update, {session})
        if (result.modifiedCount) await recordPlacements(before, session, checkOwners)
        return result
    }, existingSession)
}

export async function findAvailableDevices(
    groups: string[],
    filters: Record<string, unknown>,
    excludedSerials: string[],
    limit: number,
    session: ClientSession
) {
    const customFilters = Object.entries(filters)
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([field, value]) => ({[field]: typeof value === 'object' && !Array.isArray(value) ? value : {$eq: value}}))
    const devices = await db.collection<CatalogDevice>('devices').aggregate<{serial: string}>([
        {$match: {$and: [{
            serial: {$nin: excludedSerials},
            'group.origin': {$in: groups},
            'group.class': BOOKABLE,
            'group.lock': false,
            present: true,
            ready: true,
            status: 3,
            owner: null
        }, ...customFilters]}},
        {$sample: {size: limit}},
        {$project: {_id: 0, serial: 1}}
    ], {session}).toArray()
    return devices.map(device => device.serial)
}

export function registerCatalogDevice(serial: string, fields: Document) {
    // Provider registration carries identity and connection data. Placement is
    // assigned on first insert and subsequently changed only by group commands.
    const data = {...fields}
    delete data.group
    return catalogTransaction(async session => {
        // Registration defaults must not destroy a live session on replay.
        // A real disconnect clears ownership through the conditional expiry.
        const update = {...data}
        delete update.bookedBefore
        const retained: Document = {}
        for (const field of ['present', 'presenceChangedAt', 'owner', 'usage', 'logs_enabled', 'channel',
            'ready', 'reverseForwards', 'remoteConnect', 'remoteConnectUrl']) {
            if (!(field in update)) continue
            retained[field] = {$cond: ['$present', '$' + field, {$literal: update[field]}]}
            delete update[field]
        }
        // Serial is unique in the catalog. Do not take over another
        // provider's live row when two emulators use the same serial.
        const filter = data.provider?.name ? {serial, $or: [
            {present: {$ne: true}}, {'provider.name': data.provider.name}, {'provider.name': {$exists: false}}
        ]} : {serial}
        const device = await db.collection<CatalogDevice>('devices').findOneAndUpdate(filter,
            [{$set: {...Object.fromEntries(Object.entries(update).map(([k, v]) => [k, {$literal: v}])), ...retained}}],
            {session, returnDocument: 'after'})
        if (device) {
            await recordPlacements([device], session, false)
            return device
        }
        const root = await db.collection<CatalogGroup>('groups').findOne({privilege: 'root'}, {session})
        if (!root) throw new Error('Root group not found')
        const created = {...data, serial, createdAt: new Date(), group: {
            id: root.id, origin: root.id, name: root.name, originName: root.name, class: root.class,
            lifeTime: root.dates[0], owner: root.owner, repetitions: root.repetitions, lock: false
        }}
        await db.devices.insertOne(created, {session})
        await db.groups.updateOne({id: root.id}, {$addToSet: {devices: serial}}, {session})
        await recordPlacements([created], session, false)
        return created
    })
}
