import type {ClientSession, Document, Filter} from 'mongodb'
import type {CatalogGroup} from './device-placement.js'
import db from './index.js'
import {appendCatalogEvent, catalogTransaction} from './catalog-events.js'
import {queueRelease, readPlacements} from './catalog-devices.js'
import {moveDeviceOrigin, restoreBookingDevices} from './device-placement.js'
import {ADMIN, isOriginGroup} from '../util/apiutil.js'
import isEqual from 'lodash/isEqual.js'

export interface CatalogUser {
    email: string
    privilege?: string
    groups?: {subscribed?: string[]}
}

export function recordGroup(group: Pick<CatalogGroup, 'id' | 'class'>, session: ClientSession) {
    return appendCatalogEvent({type: 'group', id: group.id, publicSchedule: !isOriginGroup(group.class)}, session)
}

export async function recordAccess(emails: string[], session: ClientSession, reviewOwners = true) {
    if (!emails.length) return
    await appendCatalogEvent({type: 'access', emails}, session)
    if (!reviewOwners) return
    const devices = await readPlacements({'owner.email': {$in: emails}}, session)
    for (const device of devices) await queueRelease(device, session)
}

export async function recordUserChange(
    previous: CatalogUser | null, user: CatalogUser | null, session: ClientSession
): Promise<boolean> {
    const email = user?.email ?? previous?.email
    if (!email || isEqual(previous, user)) return false
    const previousGroups = previous?.groups?.subscribed ?? []
    const groups = user?.groups?.subscribed ?? []
    if (!user || previous?.privilege !== user.privilege || !isEqual(previousGroups, groups)) {
        const lostRight = !user || (previous?.privilege === ADMIN && user.privilege !== ADMIN) ||
            previousGroups.some(id => !groups.includes(id))
        await recordAccess([email], session, lostRight)
    }
    await appendCatalogEvent({type: 'user', email}, session)
    return true
}

// Adjust only the changed portion, keeping quota and booking in one transaction.
export function adjustGroupQuota(email: string, number: number, duration: number, session?: ClientSession) {
    return catalogTransaction(async s => {
        const filter: Filter<CatalogUser> = {email}
        const fields: Document = {}
        const limits: Document[] = []
        for (const [key, delta] of Object.entries({number, duration})) {
            if (!delta) continue
            const path = 'groups.quotas.consumed.' + key
            const next = {$add: [{$ifNull: ['$' + path, 0]}, delta]}
            if (delta > 0) limits.push({$lte: [next, '$groups.quotas.allocated.' + key]})
            fields[path] = {$max: [0, next]}
        }
        if (!Object.keys(fields).length) return true
        if (limits.length) filter.$expr = {$and: limits}
        const result = await db.collection<CatalogUser>('users').updateOne(filter, [{$set: fields}], {session: s})
        if (result.modifiedCount) await appendCatalogEvent({type: 'user', email}, s)
        return !!result.matchedCount
    }, session)
}

export async function deleteCatalogGroup(group: CatalogGroup, session: ClientSession) {
    const id = group.id
    if (isOriginGroup(group.class)) {
        const root = await db.groups.findOne({privilege: 'root'}, {session})
        if (!root || root.id === id) return 'forbidden'
        for (const serial of group.devices) {
            await moveDeviceOrigin(serial, root.id, {deletedOrigin: id, session})
        }
    }
    else {
        await restoreBookingDevices(group.devices, id, session)
    }
    const users = db.collection<CatalogUser>('users')
    const emails = await users.distinct('email', {'groups.subscribed': id}, {session})
    await users.updateMany({'groups.subscribed': id}, {$pull: {'groups.subscribed': id}}, {session})
    await db.groups.deleteOne({id}, {session})
    await adjustGroupQuota(group.owner.email, -1, -group.duration, session)
    await recordGroup(group, session)
    await recordAccess(emails, session)
    return 'deleted'
}
