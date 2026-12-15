import {v4 as uuidv4} from 'uuid'
import db from '../../index.js'
import * as apiutil from '../../../util/apiutil.js'
import {getAdmins, loadUser} from '../user/model.js'
import _ from 'lodash'
import {adjustGroupQuota, deleteCatalogGroup, recordAccess, recordGroup} from '../../catalog-groups.js'
import {restoreBookingDevices, currentGroupFields} from '../../device-placement.js'
import {findAvailableDevices, updateCatalogDevices} from '../../catalog-devices.js'
import {catalogTransaction} from '../../catalog-events.js'

import * as _mongo from 'mongodb'

/** @returns {Promise<Array<_mongo.WithId<_mongo.Document>> | null>} */
export const getReadyGroupsOrderByIndex = async(index) => {
    return db.groups.find({
        state: {
            $ne: apiutil.PENDING
        }
    }, {sort: [index]}).toArray()
}

/** @returns {Promise<Array<_mongo.WithId<_mongo.Document>> | null>} */
export const getGroupsByIndex = async(value, index) => {
    return db.groups.find({[index]: value}).toArray()
}


/** @returns {Promise<_mongo.WithId<_mongo.Document> | null>} */
export const getGroupByIndex = async(value, index) => {
    const groups = await getGroupsByIndex(value, index)
    return (groups || [])[0] || null
}

/** @returns {Promise<Array<_mongo.WithId<_mongo.Document>> | null>} */
export const getGroupsByUser = async(email) => {
    return db.groups.find({users: {$in: [email]}}).toArray()
}

/** @returns {Promise<_mongo.WithId<_mongo.Document> | null>} */
export const getGroup = async(id) => {
    return db.groups.findOne({id: id})
}

/** @returns {Promise<Array<_mongo.WithId<_mongo.Document>> | null>} */
export const getGroups = async(filter) => {
    return db.groups.find(filter).toArray()
}

export const addGroupUser = (id, email, sourceTeam, existingSession) => catalogTransaction(async session => {
    const group = await db.groups.findOne({id}, {session})
    const user = await db.users.findOne({email}, {session})
    if (!group) {
        return 'Group with id ' + id + " doesn't exist"
    }
    if (!user) {
        return 'User with email ' + email + " doesn't exist"
    }
    const fields = {users: email}
    const legacyDirect = sourceTeam && group.users.includes(email) && !group.directUsers?.includes(email) &&
        !await db.teams.findOne({id: {$ne: sourceTeam}, groups: id, users: email}, {session})
    if (!sourceTeam || legacyDirect) {
        fields.directUsers = email
    }
    await db.groups.updateOne({id}, {$addToSet: fields}, {session})
    const result = await db.users.updateOne({email}, {$addToSet: {'groups.subscribed': id}}, {session})
    if (!result.modifiedCount && group.users.includes(email)) {
        return 'unchanged ' + email
    }
    await recordGroup(group, session)
    await recordAccess([email], session, false)
    return 'added ' + email
}, existingSession)

export const addAdminsToGroup = async(id) => {
    const admins = await getAdmins()
    for (const {email} of admins) {
        await addGroupUser(id, email)
    }
    return {matchedCount: 1}
}

export const removeGroupUser = (id, email, sourceTeam, existingSession) => catalogTransaction(async session => {
    const group = await db.groups.findOne({id}, {session})
    if (!group) {
        return 'Group with id ' + id + " doesn't exist"
    }
    if (group.owner?.email === email) {
        return "Can't remove owner of group."
    }
    if (sourceTeam && (group.directUsers?.includes(email) || group.moderators?.includes(email))) {
        return 'unchanged ' + email
    }
    const teamFilter = {groups: id, users: email}
    if (sourceTeam) {
        teamFilter.id = {$ne: sourceTeam}
    }
    if (await db.teams.findOne(teamFilter, {session, projection: {_id: 1}})) {
        if (!sourceTeam) {
            await db.groups.updateOne({id}, {$pull: {directUsers: email}}, {session})
        }
        return 'unchanged ' + email
    }
    await db.groups.updateOne({id}, {$pull: {users: email, moderators: email, directUsers: email}}, {session})
    const result = await db.users.updateOne({email}, {$pull: {'groups.subscribed': id}}, {session})
    if (result.modifiedCount || group.users.includes(email)) {
        await recordGroup(group, session)
        await recordAccess([email], session)
    }
    return 'deleted'
}, existingSession)

/** @returns {Promise<_mongo.WithId<_mongo.Document> | null>} */
function updateOriginMembers(group, update) {
    return catalogTransaction(async session => {
        const next = await db.groups.findOneAndUpdate({id: group.id}, update, {session, returnDocument: 'after'})
        if (next) {
            await recordGroup(next, session)
        }
        return next
    })
}

export const addOriginGroupDevice = (group, serial) => updateOriginMembers(group, {$addToSet: {devices: serial}})
export const removeOriginGroupDevice = (group, serial) => updateOriginMembers(group, {$pull: {devices: serial}})

export const checkDatesOverlaps = (group, groups) => {
    const targetDates = group.dates

    for (let i = 0; i < groups.length; i++) {
        const currentDates = groups[i].dates

        for (let j = 0; j < targetDates.length; j++) {
            const {start: tStart, stop: tStop} = targetDates[j]

            for (let k = 0; k < currentDates.length; k++) {
                const {start: cStart, stop: cStop} = currentDates[k]

                if (tStart.getTime() < cStop.getTime() &&
                    cStart.getTime() < tStop.getTime()) {
                    return groups[i]
                }
            }
        }
    }

    return false
}

// Use the same overlap rule for explicit serials and for selecting available devices.
function overlappingBookings(group, session, filter = {}) {
    return db.groups.find({
        ...filter,
        id: {$ne: group.id},
        class: {$nin: [apiutil.BOOKABLE, apiutil.STANDARD]},
        $or: group.dates.map(({start, stop}) => ({dates: {$elemMatch: {start: {$lt: stop}, stop: {$gt: start}}}}))
    }, {session})
}

async function updateBookingDevices(group, devices, changed, adding, session) {
    const duration = apiutil.computeDuration(group, devices.length - group.devices.length)
    if (!await adjustGroupQuota(group.owner.email, 0, duration - group.duration, session)) {
        throw 'quota is reached'
    }
    const now = new Date()
    const window = group.dates[0]
    const inWindow = !apiutil.isOriginGroup(group.class) && group.state !== apiutil.PENDING &&
        window.start <= now && now < window.stop
    const activate = adding && inWindow && !group.isActive
    const next = await db.groups.findOneAndUpdate({id: group.id},
        {$set: {devices, duration, ...(activate ? {isActive: true} : {})}},
        {session, returnDocument: 'after'})
    if (!adding) {
        await restoreBookingDevices(changed, group.id, session)
    }
    else if (inWindow) {
        await updateCatalogDevices({serial: {$in: activate ? devices : changed}}, {$set: currentGroupFields(next)},
            {many: true, checkOwners: true, session})
    }
    await recordGroup(next, session)
    return next
}

function changeBookingDevices(id, serials, adding) {
    return catalogTransaction(async session => {
        const group = await db.groups.findOne({id}, {session})
        if (!group || !serials?.length) {
            return group
        }
        const devices = adding ? _.union(group.devices, serials) : _.difference(group.devices, serials)
        const changed = _.xor(group.devices, devices)
        if (!changed.length) {
            return group
        }
        if (adding && await overlappingBookings(group, session, {devices: {$in: changed}}).limit(1).hasNext()) {
            throw 'dates overlap'
        }
        return updateBookingDevices(group, devices, changed, adding, session)
    })
}

export const addGroupDevices = (group, serials) => changeBookingDevices(group.id, serials, true)
export const removeGroupDevices = (group, serials) => changeBookingDevices(group.id, serials, false)

export const addAvailableGroupDevices = (id, {groups, filters, amount, needAmount}) => catalogTransaction(async session => {
    const group = await db.groups.findOne({id}, {session})
    if (!group) {
        return null
    }
    const bookings = await overlappingBookings(group, session).project({_id: 0, devices: 1}).toArray()
    const excluded = _.union(group.devices, ...bookings.map(booking => booking.devices))
    const serials = await findAvailableDevices(groups, filters, excluded, amount, session)
    if (!serials.length || (needAmount && serials.length < amount)) {
        throw 'not enough free devices'
    }
    // The catalog revision write serializes reservations even for future windows.
    // A retry selects devices again from the new transaction snapshot.
    return updateBookingDevices(group, [...group.devices, ...serials], serials, true, session)
})

/** @returns {Promise<_mongo.WithId<_mongo.Document> | null>} */
export const getRootGroup = async() => {
    const group = await getGroupByIndex(apiutil.ROOT, 'privilege')
    if (!group) {
        throw new Error('Root group not found')
    }
    return group
}

/** @returns {Promise<_mongo.WithId<_mongo.Document> | null>} */
export const getUserGroup = async(email, id) => {
    const groups = await db.groups.find({
        $or: [
            {users: {$in: [email]}},
            {moderators: {$in: [email]}},
            {'owner.email': email}
        ],
        id: id
    }).toArray()

    return (groups || [])[0] || null
}

/** @returns {Promise<Array<_mongo.WithId<_mongo.Document>> | null>} */
export const getUserGroups = async(email) => {
    const pipeline = {users: {$in: [email]}}

    const admins = await getAdmins()
    const adminEmails = admins.map(admin => admin.email)

    if (!adminEmails.includes(email)) {
        pipeline.name = {$ne: 'Common'}
    }

    return await db.groups.find(pipeline).toArray()
}

/** @returns {Promise<Array<_mongo.WithId<_mongo.Document>> | null>} */
export const getOnlyUserGroups = async(email) => {
    return db.groups.find({
        users: {$in: [email]},
        'owner.email': {$ne: email}
    }).toArray()
}

/** @returns {Promise<Array<_mongo.WithId<_mongo.Document>> | null>} */
export const getTransientGroups = async() => {
    return db.groups.find({
        class: {
            $nin: [apiutil.BOOKABLE, apiutil.STANDARD]
        }
    }).toArray()
}

/** @returns {Promise<Array<_mongo.WithId<_mongo.Document>> | null>} */
export const getDeviceTransientGroups = async(serial) => {
    return db.groups.find({
        devices: serial,
        class: {$nin: [apiutil.BOOKABLE, apiutil.STANDARD]}
    }
    ).toArray()
}

/** @returns {Promise<boolean>} */
export const isRemoveGroupUserAllowed = async(email, targetGroup) => {
    if (targetGroup.class !== apiutil.BOOKABLE) {
        return true
    }

    const groups = await db.groups.aggregate([
        {
            $match: {
                'owner.email': email,
                class: {$nin: [apiutil.BOOKABLE, apiutil.STANDARD]},
                $expr: {
                    $gt: [
                        {$size: {$setIntersection: ['$devices', targetGroup.devices]}},
                        0
                    ]
                }
            }
        }
    ]).toArray()

    return groups?.length === 0
}

/** @returns {Promise<Array<_mongo.WithId<_mongo.Document>> | null>} */
export const getDeviceGroups = async(serial) => {
    return db.groups.find({
        devices: {$in: [serial]}
    }
    ).toArray()
}

/** @returns {Promise<_mongo.WithId<_mongo.Document> | false>} */
export const getGroupAsOwnerOrAdmin = async(email, id) => {
    const group = await getGroup(id)
    if (!group) {
        return false
    }

    if (email === group.owner.email) {
        return group
    }

    const user = await loadUser(email)
    if (user && user.privilege === apiutil.ADMIN) {
        return group
    }

    return false
}

export const getOwnerGroups = async(email) => {
    const group = await getRootGroup()
    if (email === group?.owner?.email) {
        return getGroups()
    }
    return getGroupsByIndex(email, 'owner')
}

/** @returns {Promise<_mongo.WithId<_mongo.Document> | null>} */
export const createGroup = (data, existingSession) => catalogTransaction(async session => {
    const users = _.union(data.users, [data.owner.email])
    const group = {...data, id: uuidv4().replace(/-/g, ''), users, directUsers: users, devices: [],
        moderators: data.moderators || [], createdAt: new Date(),
        lock: {user: false, admin: false}, ticket: null}
    await db.groups.insertOne(group, {session})
    await db.users.updateMany({email: {$in: users}}, {$addToSet: {'groups.subscribed': group.id}}, {session})
    await recordGroup(group, session)
    await recordAccess(users, session, false)
    return group
}, existingSession)

export const createUserGroup = data => catalogTransaction(async session => {
    if (!await adjustGroupQuota(data.owner.email, 1, 0, session)) {
        return false
    }
    const root = await db.groups.findOne({privilege: apiutil.ROOT}, {session})
    return createGroup({...data, users: [root.owner.email]}, session)
})

async function renameDevices(group, session) {
    const filter = {$or: [{'group.id': group.id}, {'group.origin': group.id}]}
    const name = {$literal: group.name}
    return updateCatalogDevices(filter, [{$set: {
        'group.name': {$cond: [{$eq: ['$group.id', group.id]}, name, '$group.name']},
        'group.originName': {$cond: [{$eq: ['$group.origin', group.id]}, name, '$group.originName']}
    }}], {many: true, session})
}

export const updateGroupName = (id, name) => catalogTransaction(async session => {
    const group = await db.groups.findOneAndUpdate({id}, {$set: {name}}, {session, returnDocument: 'after'})
    if (group) {
        await renameDevices(group, session)
        await recordGroup(group, session)
    }
    return group
})

export const updateUserGroup = (original, data) => catalogTransaction(async session => {
    const group = await db.groups.findOne({id: original.id}, {session})
    if (!group || !_.isEqual(group.dates, original.dates) || !_.isEqual(group.devices, original.devices)) {
        return false
    }
    if (!await adjustGroupQuota(group.owner.email, 0, data.duration - group.duration, session)) {
        return false
    }
    const next = await db.groups.findOneAndUpdate({id: group.id}, {$set: data}, {session, returnDocument: 'after'})
    if (next.isActive) {
        const filter = {serial: {$in: next.devices}}
        if (group.isActive || apiutil.isOriginGroup(next.class)) {
            filter['group.id'] = group.id
        }
        await updateCatalogDevices(filter, {$set: currentGroupFields(next)}, {many: true, checkOwners: true, session})
    }
    else if (group.isActive) {
        await restoreBookingDevices(next.devices, next.id, session)
    }
    if (group.name !== next.name) {
        await renameDevices(next, session)
    }
    await recordGroup(next, session)
    return next
})

export const deleteUserGroup = id => catalogTransaction(async session => {
    const group = await db.groups.findOne({id}, {session})
    if (!group) {
        return 'not found'
    }
    if (group.privilege === apiutil.ROOT) {
        return 'forbidden'
    }
    if (group.class === apiutil.BOOKABLE && await db.groups.findOne({devices: {$in: group.devices},
        class: {$nin: [apiutil.STANDARD, apiutil.BOOKABLE]}}, {session})) {
        return 'forbidden'
    }
    return deleteCatalogGroup(group, session)
})

/** @returns {Promise<string>} */
export const getDeviceGroupOwner = async(serial) => {
    const result = await db.devices.findOne({serial: serial})

    return result?.group?.owner
}

export const addGroupModerator = (id, email) => catalogTransaction(async session => {
    await addGroupUser(id, email, undefined, session)
    const group = await db.groups.findOneAndUpdate({id}, {$addToSet: {moderators: email}}, {session})
    if (group) {
        await recordGroup(group, session)
    }
    return {matchedCount: group ? 1 : 0, modifiedCount: group && !group.moderators?.includes(email) ? 1 : 0}
})

export const removeGroupModerator = (id, email) => catalogTransaction(async session => {
    const group = await db.groups.findOneAndUpdate({id}, {$pull: {moderators: email}}, {session})
    if (group) {
        await recordGroup(group, session)
    }
    return {matchedCount: group ? 1 : 0, modifiedCount: group?.moderators?.includes(email) ? 1 : 0}
})

/** @returns {Promise<boolean>} */
export const isGroupModerator = async(id, email) => {
    const group = await db.groups.findOne({
        id: id,
        moderators: email
    })

    return !!group
}
