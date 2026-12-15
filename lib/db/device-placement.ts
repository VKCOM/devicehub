import type {ClientSession} from 'mongodb'
import type {CatalogDevice} from './catalog-devices.js'
import type {CatalogUser} from './catalog-groups.js'
import {catalogTransaction} from './catalog-events.js'
import {readPlacements, recordPlacements} from './catalog-devices.js'
import db from './index.js'
import {ADMIN, BOOKABLE, STANDARD, isOriginGroup} from '../util/apiutil.js'

export interface CatalogGroup {
    id: string
    name: string
    class: string
    owner: {email: string; name?: string}
    users: string[]
    devices: string[]
    dates: Array<{start: Date; stop: Date}>
    repetitions: number
    duration: number
    privilege?: string
    runUrl?: string
    state?: string
    isActive?: boolean
}

interface MoveOriginOptions {
    actorEmail?: string
    allowedOrigins?: readonly string[]
    deletedOrigin?: string
    expectedOrigin?: string
    session?: ClientSession
}

export type MoveOriginResult = 'moved' | 'unchanged' | 'not found' | 'booked' | 'invalid origin'

export function currentGroupFields(group: CatalogGroup) {
    return {
        'group.id': group.id,
        'group.name': group.name,
        'group.owner': group.owner,
        'group.lifeTime': group.dates[0],
        'group.class': group.class,
        'group.repetitions': group.repetitions,
        'group.runUrl': group.runUrl
    }
}

// A provider introduction and an API move use the same transaction. Reading
// the device inside the retryable callback preserves a concurrently started booking.
export function moveDeviceOrigin(
    serial: string,
    targetId: string,
    {deletedOrigin, allowedOrigins, actorEmail, expectedOrigin, session: existingSession}: MoveOriginOptions = {}
): Promise<MoveOriginResult> {
    return catalogTransaction<MoveOriginResult>(async session => {
        const options = {session}
        const device = await db.collection<CatalogDevice>('devices').findOne({serial}, options)
        if (!device) return 'not found'
        const origin = device.group?.origin
        if (allowedOrigins && (!origin || !allowedOrigins.includes(origin))) return 'not found'
        if (expectedOrigin && origin !== expectedOrigin) return 'not found'
        if (actorEmail) {
            const actor = await db.collection<CatalogUser>('users').findOne({email: actorEmail}, options)
            if (!actor || (actor.privilege !== ADMIN && (!origin || !actor.groups?.subscribed?.includes(origin) ||
                !actor.groups.subscribed.includes(targetId)))) return 'not found'
        }
        if (deletedOrigin && origin !== deletedOrigin) return 'unchanged'
        const groups = db.collection<CatalogGroup>('groups')
        const target = await groups.findOne({id: targetId}, options)
        if (!target || !isOriginGroup(target.class)) return 'invalid origin'
        if (origin === targetId) return 'unchanged'

        if (!deletedOrigin) {
            const bookings = await groups.find({devices: serial, class: {$nin: [BOOKABLE, STANDARD]}},
                {session, projection: {'owner.email': 1}}).toArray()
            if (bookings.length && (target.class === STANDARD || bookings.some(group => target.users?.includes(group.owner.email)))) {
                return 'booked'
            }
        }

        const currentGroupChanged = !device.group?.id || device.group.id === origin
        const fields = {
            'group.origin': target.id,
            'group.originName': target.name,
            ...(currentGroupChanged ? currentGroupFields(target) : {})
        }
        await db.devices.updateOne({serial}, {$set: fields}, options)
        if (origin) {
            await groups.updateOne({id: origin}, {$pull: {devices: serial}}, options)
        }
        await groups.updateOne({id: target.id}, {$addToSet: {devices: serial}}, options)
        await recordPlacements([device], session, currentGroupChanged)
        return 'moved'
    }, existingSession)
}

// Finishing an older booking must never replace a newer current group.
// Retrying after a concurrent origin change rereads both the device and its origin.
export async function finishDeviceBooking(serial: string, bookingId: string) {
    return catalogTransaction(session => restoreBookingDevices([serial], bookingId, session))
}

// Resolve each distinct origin once, using the same snapshot as the window change.
export async function restoreBookingDevices(serials: string[], bookingId: string, session: ClientSession) {
    const filter = {serial: {$in: serials}, 'group.id': bookingId}
    const devices = await readPlacements(filter, session)
    const groups = db.collection<CatalogGroup>('groups')
    const origins = new Set(devices.map(device => device.group?.origin))
    for (const id of origins) {
        const origin = (id ? await groups.findOne({id}, {session}) : null) ??
            await groups.findOne({privilege: 'root'}, {session})

        if (!origin) throw new Error('Root group not found')
        const deviceFilter = {...filter, 'group.origin': id ?? null}
        const restoredOrigin = origin.id !== id
        const fields = {
            ...currentGroupFields(origin),
            ...(restoredOrigin ? {'group.origin': origin.id, 'group.originName': origin.name} : {})
        }
        if (restoredOrigin) {
            const recovered = devices.filter(device => device.group?.origin === id).map(device => device.serial)
            await groups.updateOne({id: origin.id}, {$addToSet: {devices: {$each: recovered}}}, {session})
        }
        await db.devices.updateMany(deviceFilter, {$set: fields}, {session})
    }
    await recordPlacements(devices, session)
}
