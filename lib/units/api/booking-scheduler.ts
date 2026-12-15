import type {Filter} from 'mongodb'
import type {CatalogGroup} from '../../db/device-placement.js'
import {catalogTransaction} from '../../db/catalog-events.js'
import {readPlacements, recordPlacements} from '../../db/catalog-devices.js'
import db from '../../db/index.js'
import {currentGroupFields, restoreBookingDevices} from '../../db/device-placement.js'
import {recordGroup, adjustGroupQuota, deleteCatalogGroup} from '../../db/catalog-groups.js'
import {BOOKABLE, STANDARD, PENDING, ONE_HOUR, isOriginGroup} from '../../util/apiutil.js'
import logger from '../../util/logger.js'

const log = logger.createLogger('booking-scheduler')

function dueAt(now: Date): Filter<CatalogGroup> {
    return {state: {$ne: PENDING}, $or: [
        {'dates.0.stop': {$lte: now}},
        {isActive: {$ne: true}, class: {$nin: [BOOKABLE, STANDARD]}, 'dates.0.start': {$lte: now}}
    ]}
}

// The group write serializes competing schedulers. Device placement, expiry,
// remaining repetitions, subscriptions and quota commit together on the primary.
export async function advanceBooking(id: string, now = new Date()) {
    return catalogTransaction(async session => {
        const group = await db.collection<CatalogGroup>('groups').findOne({id, ...dueAt(now)}, {session})
        if (!group) return
        const first = group.dates[0]
        if (isOriginGroup(group.class)) {
            const dates = [{start: now, stop: new Date(+now + Math.max(first.stop.getTime() - first.start.getTime(), ONE_HOUR))}]
            await db.groups.updateOne({id}, {$set: {dates}}, {session})
            await recordGroup(group, session)
            return 'updated'
        }

        const dates = group.dates.filter(window => window.stop > now)
        if (!dates.length) return deleteCatalogGroup(group, session)
        const isActive = dates[0].start <= now
        const expired = group.dates.length - dates.length
        const repetitions = Math.max(0, group.repetitions - expired)
        const duration = expired ? group.devices.length * (dates[0].stop.getTime() - dates[0].start.getTime()) * (repetitions + 1) :
            group.duration
        const next = {...group, dates, repetitions, duration, isActive}
        await db.groups.updateOne({id}, {$set: {dates, repetitions, duration, isActive}}, {session})
        if (isActive) {
            const filter = {serial: {$in: group.devices}}
            const devices = await readPlacements(filter, session)
            await db.devices.updateMany(filter, {$set: currentGroupFields(next)}, {session})
            await recordPlacements(devices, session)
        }
        else {
            await restoreBookingDevices(group.devices, id, session)
        }
        await adjustGroupQuota(group.owner.email, 0, duration - group.duration, session)
        await recordGroup(group, session)
        return 'updated'
    })
}

export async function startBookingScheduler() {
    await Promise.all([
        db.groups.createIndex({'dates.0.stop': 1}),
        db.groups.createIndex({'dates.0.start': 1, isActive: 1})
    ])
    let stopped = false
    let timer: NodeJS.Timeout | undefined
    async function tick() {
        try {
            const now = new Date()
            for await (const group of db.collection<CatalogGroup>('groups').find<Pick<CatalogGroup, 'id'>>(dueAt(now), {projection: {id: 1}})) {
                if (stopped) break
                try {
                    await advanceBooking(group.id)
                }
                catch (err) {
                    log.error('Failed to advance booking %s: %s', group.id, err)
                }
            }
        }
        catch (err) {
            log.error('Failed to load due bookings: %s', err)
        }
        finally {
            if (!stopped) timer = setTimeout(tick, 1000)
        }
    }
    void tick()
    return () => {
        stopped = true
        clearTimeout(timer)
    }
}
