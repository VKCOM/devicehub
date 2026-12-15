import * as apiutil from '../../../util/apiutil.js'
import groups from './groups.js'
import dbapi from '../../../db/api.js'
import logger from '../../../util/logger.js'
import * as Sentry from '@sentry/node'
import _ from 'lodash'
import {useDevice, UseDeviceError} from '../helpers/useDevice.js'
import {InstallMessage} from '../../../wire/wire.js'

const log = logger.createLogger('api:controllers:autotests')

function captureDevices(req, res) {
    const amount = req.query.amount
    const needAmount = req.query.need_amount
    const runId = req.query.run // instead of group name
    const abi = req.query.abi
    const model = req.query.model
    const type = req.query.type
    const sdk = req.query.sdk
    const version = req.query.version
    const email = req.user.email
    const privilege = req.user.privilege
    const username = req.user.name
    const runUrl = req.query.runUrl
    const timeout = Number(req.query.timeout) * 1000 // because Date use milliseconds
    const now = Date.now()
    const start = new Date(now)
    const stop = new Date(now + timeout)
    const dates = apiutil.computeGroupDates({start: start, stop: stop}, apiutil.ONCE, 0)
    const state = apiutil.READY
    if (amount > 2 && privilege === apiutil.USER) {
        apiutil.respond(res, 400, 'Non admins cant use more than 2 devices')
        return
    }
    log.info('Creating group for autotests with params')
    log.info('Devices amount - %s', amount)
    log.info('Need amount - %s', needAmount)
    log.info('Run Id - %s', runId)
    log.info('Timeout - %s', timeout)
    return groups.createGroupFunc(res, apiutil.ONCE, email, 0, runId, username, privilege, false, dates, start, stop, 0, state, runUrl)
        .then(function(group) {
            if (typeof group !== 'boolean' && group) {
                const deviceReq = { // fucking hell
                    params: {
                        id: group.id
                    },
                    query: {},
                    body: {
                        amount: amount,
                        needAmount: needAmount,
                        isInternal: true,
                        abi: abi,
                        model: model,
                        version: version,
                        sdk: sdk,
                        type: type
                    },
                    user: req.user,
                }
                return dbapi.addAdminsToGroup(group.id).then(() => {
                    return groups.addGroupDevices(deviceReq, res, true)
                }, async err => {
                    await dbapi.deleteUserGroup(group.id)
                    throw err
                })
            }
            else {
                apiutil.respond(res, 403, 'Forbidden (groups number quota is reached, autotests)')
            }
        })
        .catch(function(err) {
            apiutil.internalError(res, 'Failed to create group: ', err.stack)
        })
}

function addDevices(req, res) {
    const amount = req.query.amount
    const needAmount = req.query.need_amount
    const abi = req.query.abi
    const model = req.query.model
    const type = req.query.type
    const sdk = req.query.sdk
    const version = req.query.version
    const groupId = req.params.id

    const deviceReq = { // fucking hell
        params: {
            id: groupId
        },
        query: {},
        body: {
            amount: amount,
            needAmount: needAmount,
            isInternal: true,
            abi: abi,
            model: model,
            version: version,
            sdk: sdk,
            type: type
        },
        user: req.user,
    }
    return groups.addGroupDevices(deviceReq, res)
}

function freeDevices(req, res) {
    const groupId = req.query.group
    let request = {
        body: {
            ids: groupId
        },
        user: req.user,
        query: {
            redirected: true
        },
        options: req.options
    }
    groups.deleteGroups(request, res)
}

function installOnDevice(req, res) {
    const serial = req.params.serial
    const apkUrl = req.body.url.replace('apk', 'blob')
    let installFlags = apiutil.getBodyParameter(req.body, 'installFlags')
    if (installFlags) {
        installFlags = _.without(installFlags.toString().split(','), '')
    }
    log.info(`Install apk from url: ${apkUrl}`)
    log.info('Adb install flags: ' + installFlags)
    // log.info('Manifest captured succesfully')
    let manifest = {
        package: 'app_from_api',
        application: {launcherActivities: []}
    }
    return dbapi.loadDeviceBySerial(serial).then(async device => {
        if (device === null) {
            res.status(404).json({
                success: false,
                description: 'Could not find device by serial'
            })
            return
        }
        log.info('Sending InstallMessage to %s/%s', device.provider.name, device.serial)
        try {
            const result = await req.options.txmanager.runTransaction(
                device.provider.name,
                device.serial,
                InstallMessage,
                {
                    href: apkUrl,
                    launch: false, // <- doesn't work
                    isApi: true,
                    manifest: JSON.stringify(manifest),
                    installFlags: installFlags || [],
                    jwt: req.internalJwt
                },
                {timeout: apiutil.INSTALL_APK_WAIT}
            )
            log.info('Installation result: ' + result.data)
            return res.json({
                success: true,
                description: result.data
            })
        }
        catch (/** @type {any} */ err) {
            log.info('Installation failed: ' + (err?.data ?? err?.message ?? err))
            return res.status(400).json({
                success: false,
                description: err?.data ?? 'Installation failed'
            })
        }
    })
}

async function useAndConnectDevice(req, res) {
    const serial = req.hasOwnProperty('body') ? req.body.serial : req.query.serial
    try {
        const device = await dbapi.loadDevice(req.user.groups.subscribed, serial)
        const remoteConnectUrl = await useDevice({
            user: req.user,
            device,
            usage: 'automation',
            log,
            runTransaction: (mt, m, opts) =>
                req.options.txmanager.runTransaction(device.provider.name, device.serial, mt, m, opts),
        })

        return res.json({
            success: true,
            description: 'Device is in use and remote connection is enabled',
            remoteConnectUrl
        })
    }
    catch (/** @type {any} */err) {
        switch (err) {
        case UseDeviceError.NOT_FOUND:
            return res.status(404).json({
                success: false,
                description: 'Device not found'
            })

        case UseDeviceError.ALREADY_IN_USE:
            return res.status(403).json({
                success: false,
                description: 'Device is currently in use or not available'
            })

        case UseDeviceError.FAILED_JOIN:
            Sentry.captureMessage('504: Device is not responding (failed to join group)')
            return apiutil.respond(res, 504, 'Device is not responding (failed to join group)')

        case UseDeviceError.FAILED_CONNECT:
            Sentry.captureMessage('504: Device is not responding (failed to connect to device)')
            return apiutil.respond(res, 504, 'Device is not responding (failed to connect to device)')

        default:
            log.error('Failed to load device "%s": ', req.params.serial, err.stack)
            apiutil.respond(res, 500, 'Failed to load device', {deviceSerial: req.params.serial})
        }
    }
}
export {captureDevices}
export {freeDevices}
export {installOnDevice}
export {useAndConnectDevice}
export {addDevices}
export default {
    captureDevices: captureDevices,
    freeDevices: freeDevices,
    installOnDevice: installOnDevice,
    useAndConnectDevice: useAndConnectDevice,
    addDevices: addDevices
}
