import db from '../../index.js'
import * as apiutil from '../../../util/apiutil.js'

import {addGroupUser, getRootGroup} from '../group/model.js'
import wireutil from '../../../wire/util.js'
import {adjustGroupQuota, recordUserChange} from '../../catalog-groups.js'
import {appendCatalogEvent, catalogTransaction} from '../../catalog-events.js'

/*
===========================================================
==================== without change DB ====================
===========================================================
*/

// dbapi.getUsers = function() {
export const getUsers = function() {
    return db.users.find().toArray()
}

// dbapi.loadUser = function(email) {
export const loadUser = function(email) {
    return db.users.findOne({email: email})
}

// dbapi.lookupUserByAdbFingerprint = function(fingerprint) {
export const lookupUserByAdbFingerprint = function(fingerprint) {
    return db.users.find(
        {adbKeys: {$elemMatch: {fingerprint: fingerprint}}}
        // @ts-ignore
        , {email: 1, name: 1, group: 1, _id: 0}
    ).toArray()
        .then(function(users) {
            switch (users.length) {
            case 1:
                return users[0]
            case 0:
                return null
            default:
                throw new Error('Found multiple users for same ADB fingerprint')
            }
        })
}

// dbapi.getEmails = function() {
export const getEmails = function() {
    return db.users
        .find({
            privilege: {
                $ne: apiutil.ADMIN
            }
        })
        .project({email: 1, _id: 0})
        .toArray()
}

// dbapi.getAdmins = function() {
export const getAdmins = function() {
    return db.users
        .find({
            privilege: apiutil.ADMIN
        })
        .project({email: 1, _id: 0})
        .toArray()
}

/*
====================================================================
==================== changing DB - use handlers ====================
====================================================================
*/

// dbapi.createUser = function(email, name, ip) {
export const createUser = async(email, name, ip, privilege) => {
    const rootGroup = await getRootGroup()
    const adminUser = await loadUser(rootGroup?.owner.email)
    let userObj = {
        email: email,
        name: name,
        ip: ip,
        group: wireutil.makePrivateChannel(),
        lastLoggedInAt: new Date(),
        createdAt: new Date(),
        forwards: [],
        settings: {},
        acceptedPolicy: false,
        privilege: privilege || (adminUser ? apiutil.USER : apiutil.ADMIN),
        groups: {
            subscribed: [],
            lock: false,
            quotas: {
                allocated: {
                    number: adminUser ? adminUser.groups.quotas.defaultGroupsNumber : rootGroup?.envUserGroupsNumber,
                    duration: adminUser ? adminUser.groups.quotas.defaultGroupsDuration : rootGroup?.envUserGroupsDuration
                },
                consumed: {
                    number: 0,
                    duration: 0
                },
                defaultGroupsNumber: adminUser ? 0 : rootGroup?.envUserGroupsNumber,
                defaultGroupsDuration: adminUser ? 0 : rootGroup?.envUserGroupsDuration,
                defaultGroupsRepetitions: adminUser ? 0 : rootGroup?.envUserGroupsRepetitions,
                repetitions: adminUser ? adminUser.groups.quotas.defaultGroupsRepetitions : rootGroup?.envUserGroupsRepetitions
            }
        }
    }
    return catalogTransaction(async session => {
        const stats = await db.users.insertOne({...userObj}, {session})
        await addGroupUser(rootGroup.id, email, undefined, session)
        const user = await db.users.findOne({email}, {session})
        await recordUserChange(null, user, session)
        return {...stats, changes: [{new_val: user}]}
    })
}


// dbapi.saveUserAfterLogin = function(user) {
export const saveUserAfterLogin = async function(user) {
    const updateData = {
        name: user?.name,
        ip: user?.ip,
        lastLoggedInAt: new Date()
    }

    if (user?.privilege) {
        updateData.privilege = user?.privilege
    }

    const stats = await catalogTransaction(async session => {
        const previous = await db.users.findOne({email: user.email}, {session})
        if (!previous) {
            return null
        }
        const result = await db.users.updateOne({email: user.email}, {$set: updateData}, {session})
        if (updateData.privilege && previous.privilege !== updateData.privilege) {
            await recordUserChange(previous, {...previous, ...updateData}, session)
        }
        return result
    })
    return stats ?? createUser(user.email, user.name, user.ip, user.privilege)
}

export const updateUsersAlertMessage = alertMessage => catalogTransaction(async session => {
    const email = apiutil.STF_ADMIN_EMAIL
    const {activation, data, level} = alertMessage
    const fields = {
        ...(activation === 'True' || activation === 'False' ? {'settings.alertMessage.activation': activation} : {}),
        ...(typeof data === 'string' ? {'settings.alertMessage.data': data} : {}),
        ...(['Critical', 'Information', 'Warning'].includes(level) ? {'settings.alertMessage.level': level} : {})
    }

    const result = await db.users.updateOne({email}, {$set: fields}, {session})
    if (result.modifiedCount) {
        await appendCatalogEvent({type: 'alert'}, session)
    }

    const user = await db.users.findOne({email}, {session, projection: {'settings.alertMessage': 1}})
    return {...result, alertMessage: user?.settings?.alertMessage}
})

// dbapi.updateUserSettings = function(email, changes) {
export const updateUserSettings = (email, changes) => catalogTransaction(async session => {
    const oldUser = await db.users.findOne({email: email}, {session})
    const newUser = await db.users.findOneAndUpdate(
        {
            email: email
        }
        , {
            $set: {
                settings: {...oldUser?.settings, ...changes}
            }
        },
        {session, returnDocument: 'after'}
    )
    await recordUserChange(oldUser, newUser, session)
})

// dbapi.insertUserAdbKey = function(email, key) {
/**
 * One atomic update, so concurrent additions do not overwrite each other.
 * @returns {Promise<boolean>} false if the user already has a key with this fingerprint
 */
export const insertUserAdbKey = async function(email, key) {
    const result = await db.users.updateOne(
        {email: email, 'adbKeys.fingerprint': {$ne: key.fingerprint}}
        , {$push: {adbKeys: {title: key.title, fingerprint: key.fingerprint}}}
    )
    return result.modifiedCount > 0
}

async function setPrivilege(email, privilege) {
    return catalogTransaction(async session => {
        const previous = await db.users.findOneAndUpdate({email}, {$set: {privilege}}, {session})
        if (!previous) {
            return null
        }
        const user = {...previous, privilege}
        await recordUserChange(previous, user, session)
        return user
    })
}

export const grantAdmin = email => setPrivilege(email, apiutil.ADMIN)
export const revokeAdmin = email => setPrivilege(email, apiutil.USER)

// dbapi.acceptPolicy = function(email) {
export const acceptPolicy = function(email) {
    return db.users.updateOne({email: email}, {
        $set: {
            acceptedPolicy: true
        }
    })
}

export const reserveUserGroupInstance = async(email) => ({
    modifiedCount: Number(await adjustGroupQuota(email, 1, 0))
})

export const updateUserGroupsQuotas = (email, duration, number, repetitions) => catalogTransaction(async session => {
    const oldUser = await db.users.findOne({email: email}, {session})

    const consumed = oldUser?.groups.quotas.consumed.duration
    const allocated = oldUser?.groups.quotas.allocated.duration
    const consumedNumber = oldUser?.groups.quotas.consumed.number
    const allocatedNumber = oldUser?.groups.quotas.allocated.number

    const newUser = await db.users.findOneAndUpdate(
        {email: email}
        , {
            $set: {
                'groups.quotas.allocated.duration': duration && consumed <= duration &&
                (!number || consumedNumber <= number) ? duration : allocated,
                'groups.quotas.allocated.number': number && consumedNumber <= number &&
                (!duration || consumed <= duration) ? number : allocatedNumber,
                'groups.quotas.repetitions': repetitions || oldUser?.groups.quotas.repetitions
            }
        },
        {session, returnDocument: 'after'}
    )

    var userModifided = false
    if (newUser) {
        userModifided = await recordUserChange(oldUser, newUser, session)
    }

    return {modifiedCount: userModifided ? 1 : 0, newUser: newUser}
})

export const updateDefaultUserGroupsQuotas = (email, duration, number, repetitions) => catalogTransaction(async session => {
    const oldUser = await db.users.findOne({email: email}, {session})
    const newUser = await db.users.findOneAndUpdate(
        {email: email}
        , [{
            $set: {
                'groups.quotas.defaultGroupsDuration': {
                    $cond: [
                        {
                            $ne: [duration, null]
                        },
                        duration,
                        '$groups.quotas.defaultGroupsDuration'
                    ]
                },
                'groups.quotas.defaultGroupsNumber': {
                    $cond: [
                        {
                            $ne: [number, null]
                        },
                        number,
                        '$groups.quotas.defaultGroupsNumber'
                    ]
                },
                'groups.quotas.defaultGroupsRepetitions': {
                    $cond: [
                        {
                            $ne: [repetitions, null]
                        },
                        repetitions,
                        '$groups.quotas.defaultGroupsRepetitions'
                    ]
                }
            }
        }],
        {session, returnDocument: 'after'}
    )
    var userModifided = false
    if (newUser) {
        userModifided = await recordUserChange(oldUser, newUser, session)
    }
    return {modifiedCount: userModifided ? 1 : 0, newUser: newUser}
})

// dbapi.deleteUserAdbKey = function(email, fingerprint) {
export const deleteUserAdbKey = function(email, fingerprint) {
    return db.users.findOne({email: email}).then(user => {
        return db.users.updateOne(
            {email: email}
            , {
                $set: {
                    adbKeys: user?.adbKeys ? user?.adbKeys.filter(key => {
                        return key.fingerprint !== fingerprint
                    }) : []
                }
            }
        )
    })
}

// dbapi.resetUserSettings = function(email) {
export const resetUserSettings = email => catalogTransaction(async session => {
    const filter = {email}
    const previous = await db.users.findOneAndUpdate(filter, [{
        $replaceWith: {$mergeObjects: ['$$ROOT', {settings: {alertMessage: '$settings.alertMessage'}}]}
    }], {session})
    if (previous) {
        await recordUserChange(previous, await db.users.findOne(filter, {session}), session)
    }
})

export const deleteUser = async function(email) {
    return catalogTransaction(async session => {
        const user = await db.users.findOneAndDelete({email}, {session})
        if (user) {
            await recordUserChange(user, null, session)
        }
        return {deletedCount: user ? 1 : 0}
    })
}


/*
====================================================
==================== deprecated ====================
====================================================
*/

/**
 * @deprecated Do not use locks in database.
 */
export const setLockOnUser = function(email, state) {
    return db.users.findOne({email: email}).then(oldDoc => {
        if (!oldDoc || !oldDoc.groups) {
            throw new Error(`User with email ${email} not found or groups field is missing.`)
        }
        return db.users.updateOne(
            {email: email},
            {
                $set: {
                    'groups.lock': oldDoc.groups.lock !== state ? state : oldDoc.groups.lock
                }
            }
        )
            .then(updateStats => {
                return db.users.findOne({email: email}).then(newDoc => {
                    // @ts-ignore
                    updateStats.changes = [
                        {new_val: {...newDoc}, old_val: {...oldDoc}}
                    ]
                    return updateStats
                })
            })
    })
}

export const getUserAdbKeys = function(email) {
    return db.users.findOne({email: email})
        .then(user => user?.adbKeys || [])
}
