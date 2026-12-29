// @ts-nocheck
import logger from '../../../util/logger.js'
import db from '../../index.js'
import {catalogTransaction} from '../../catalog-events.js'
import {recordPlacements} from '../../catalog-devices.js'

const log = logger.createLogger('dbapi:device')

/*
===========================================================
==================== without change DB ====================
===========================================================
*/

// dbapi.loadUserDevices = function(email) {
export const loadUserDevices = function(email) {
    return db.users.findOne({email: email}).then(user => {
        if (!user) {
            return []
        }
        const allowed = user.privilege === 'admin' ? {} : {'group.id': {$in: user.groups?.subscribed ?? []}}
        return db.devices.find(
            {
                'owner.email': email,
                present: true,
                ...allowed
            }
        ).toArray()
    })
}

// dbapi.loadPresentDevices = function() {
export const loadPresentDevices = function() {
    return db.devices.find({present: true}).toArray()
}

export const loadPresence = function(serial, provider, cutoff) {
    return db.devices.findOne({
        serial, present: true, ...(provider && {'provider.name': provider}),
        ...(cutoff && {presenceChangedAt: {$lt: cutoff}})
    }, {projection: {_id: 0, presenceChangedAt: 1, 'owner.sessionId': 1, 'owner.email': 1}})
}

/** @returns {Promise<Array<{serial: string, provider?: {name?: string}}>>} */
export const loadDevicesPresentBefore = function(date) {
    return db.devices.find(
        {
            present: true,
            presenceChangedAt: {$lt: date}
        }
    ).project({serial: 1, 'provider.name': 1}).toArray()
}

export const loadDeviceBySerial = function(serial) {
    return db.devices.findOne({serial})
}

export const canAccessDevice = async(email, serial) => {
    if (!email) {
        return false
    }
    const user = await db.users.findOne({email}, {projection: {privilege: 1, 'groups.subscribed': 1}})
    if (!user) {
        return false
    }
    const filter = user.privilege === 'admin' ? {serial} : {serial, 'group.id': {$in: user.groups?.subscribed ?? []}}
    return !!await db.devices.findOne(filter, {projection: {_id: 1}})
}

export const loadAdbPort = function(providerName, serial) {
    return db.devices.findOne({serial, 'provider.name': providerName}, {projection: {_id: 0, adbPort: 1}})
}

// dbapi.loadDevicesBySerials = function(serials) {
export const loadDevicesBySerials = function(serials) {
    return db.devices.find({serial: {$in: serials}}).toArray()
}

// dbapi.getDevicesCount = function() {
export const getDevicesCount = function() {
    return db.devices.countDocuments()
}

// dbapi.getOfflineDevicesCount = function() {
export const getOfflineDevicesCount = function() {
    return db.devices.countDocuments(
        {
            present: false
        }
    )
}

// dbapi.getOfflineDevices = function() {
export const getOfflineDevices = function() {
    return db.devices.find(
        {present: false},
        // @ts-ignore
        {_id: 0, 'provider.name': 1}
    ).toArray()
}

// dbapi.getAllocatedAdbPorts = function() {
export const getAllocatedAdbPorts = function() {
    // @ts-ignore
    return db.devices.find({}, {adbPort: 1, _id: 0}).toArray().then(ports => {
        let result = []
        ports.forEach((port) => {
            if (port.adbPort) {
                let portNum
                if (typeof port.adbPort === 'string') {
                    portNum = parseInt(port.adbPort.replace(/["']/g, ''), 10)
                }
                else {
                    portNum = port.adbPort
                }
                result.push(portNum)
            }
        })
        return result.sort((a, b) => a - b)
    })
}

// dbapi.getDeviceDisplaySize = function(serial) {
export const getDeviceDisplaySize = function(serial) {
    return db.devices.findOne({serial: serial})
        .then(result => {
            return result?.display
        })
}

// dbapi.getDeviceType = function(serial) {
export const getDeviceType = function(serial) {
    return db.devices.findOne({serial: serial})
        .then(result => {
            return result?.deviceType
        })
}

export const getDeadDevice = function(time = 60_000) {
    return db.devices.find(
        {
            present: false,
            presenceChangedAt: {$lt: new Date(Date.now() - time)}
        }
    ).project({serial: 1, present: 1, presenceChangedAt: 1}).toArray()
}

// dbapi.generateIndexes = function() {
export const generateIndexes = function() {
    db.devices.createIndex({serial: -1}).then((result) => {
        log.info('Created indexes with result - ' + result)
    })
    // Backs the presence-by-age queries (getDeadDevice, loadDevicesPresentBefore),
    // which would otherwise be collection scans.
    db.devices.createIndex({present: 1, presenceChangedAt: 1}).then((result) => {
        log.info('Created presence indexes with result - ' + result)
    })
}

/*
====================================================================
==================== changing DB - use handlers ====================
====================================================================
*/


// dbapi.deleteDevice = function(serial) {
export const deleteDevice = function(serial) {
    return catalogTransaction(async session => {
        const device = await db.devices.findOneAndDelete({serial}, {session})
        if (device) {
            await recordPlacements([device], session)
        }
        return {deletedCount: device ? 1 : 0, acknowledged: true}
    })
}

/*
====================================================
==================== deprecated ====================
====================================================
*/

