import {updateCatalogDevices} from '../../db/catalog-devices.js'
import {followCatalog} from '../../db/catalog-events.js'
/**
 * Copyright 2019 contains code contributed by Orange SA, authors: Denis Barbaron - Licensed under the Apache license 2.0
 **/

import {registerDeviceCommands, type DeviceCommands} from './support/device-command-handlers.js'
import {SilentDeviceDispatcher} from './support/silent-device-dispatcher.js'
import {registerSilentNamespace} from './support/silent-session.js'
import {randomUUID} from 'node:crypto'
import http from 'http'
import _ from 'lodash'
import {Adb} from '@u4/adbkit'
import logger from '../../util/logger.js'
import wireutil from '../../wire/util.js'
import {WireRouter} from '../../wire/router.js'
import datautil from '../../util/datautil.js'
import lifecycle from '../../util/lifecycle.js'
import srv from '../../util/srv.js'
import cookieSession from './middleware/cookieSession.js'
import ip from './middleware/remoteIp.js'
import auth from './middleware/auth.js'
import * as apiutil from '../../util/apiutil.js'
import {Server} from 'socket.io'
import db from '../../db/index.js'
import dbapi from '../../db/api.js'
import generateToken from '../api/helpers/generateToken.js'
import {DealerSocket} from '../../util/zmqsocket.js'
import {AppTransport} from '../../wire/app-transport.js'
import {TransactionManager} from '../../wire/transmanager.js'
import {DeviceBroadcasts, deliverDeviceBroadcast, type DeviceAudience} from './support/device-broadcasts.js'
import {ClientDispatcher} from './support/clientDispatcher.js'
import {DeviceOwnership} from './support/deviceOwnership.js'
import {createGroupInvite, createGroupKick} from './support/group-invite.js'
import {
    UpdateAccessTokenMessage,
    DeleteUserMessage,
    DeviceLogMessage,
    DeviceIntroductionMessage,
    DeviceReadyMessage,
    DevicePresentMessage,
    DeviceAbsentMessage,
    InstalledApplications,
    JoinGroupMessage,
    JoinGroupByAdbFingerprintMessage,
    LeaveGroupMessage,
    DeviceStatusMessage,
    DeviceIdentityMessage,
    DeviceLogcatEntryMessage,
    ShellCommandMessage,
    AirplaneModeEvent,
    BatteryEvent,
    GetServicesAvailabilityMessage,
    DeviceBrowserMessage,
    ConnectivityEvent,
    PhoneStateEvent,
    RotationEvent,
    CapabilitiesMessage,
    TemporarilyUnavailableMessage,
    UpdateRemoteConnectUrl,
    SizeIosDevice,
    GroupMessage,
    UngroupMessage,
    ScreenCaptureMessage,
    SilentDeviceEvent
} from '../../wire/wire.js'
import AllModel from '../../db/models/all/index.js'
import UserModel from '../../db/models/user/index.js'
import type {MessageType} from '@protobuf-ts/runtime'

interface Options {
    port: number
    secret: string
    ssid: string
    storageUrl: string
    endpoints: {
        proxy: string[]
    }
}

export default (async (options: Options) => {
    const log = logger.createLogger('websocket')
    const server = http.createServer()

    const io = new Server(server, {
        serveClient: false,
        transports: ['websocket'],
        pingTimeout: 60000,
        pingInterval: 30000
    })

    // One DEALER to the proxy. AppTransport wraps it; TransactionManager owns
    // request/reply correlation with optional progress streaming.
    const dealer = new DealerSocket({routingId: randomUUID(), probeRouter: true})
    try {
        await Promise.all(options.endpoints.proxy.map((endpoint) =>
            srv.resolve(endpoint).then((records) =>
                srv.attempt(records, (record) => {
                    log.info('Sending to proxy "%s"', record.url)
                    dealer.connect(record.url)
                    return Promise.resolve(true)
                })
            )
        ))
    }
    catch (err: any) {
        log.fatal('Unable to connect to proxy endpoint: %s', (err && err.message) || err)
        return lifecycle.fatal()
    }

    const transport = new AppTransport(dealer)
    const txmanager = new TransactionManager(transport)
    await db.connect()

    // Resolve provider.name from Mongo for a given serial.
    const resolveProvider = async (serial: string): Promise<string | undefined> => {
        try {
            const device = await dbapi.loadDeviceBySerial(serial)
            return device?.provider?.name
        }
        catch (err: any) {
            log.warn('Could not resolve provider for %s: %s', serial, err?.message)
            return undefined
        }
    }

    // One router decodes broadcasts; dispatchers select the relevant client handlers.
    const hub = new ClientDispatcher()
    const socketEmails = new Map<string, string>()
    const loadAudience = async(serials: string[]) => {
        const emails = [...new Set(socketEmails.values())]
        return db.client.withSession({snapshot: true}, async session => {
            const devices = serials.length ? await db.devices.find({serial: {$in: serials}},
                {session, readPreference: 'primary', projection: {serial: 1, present: 1, 'group.id': 1, 'group.origin': 1, 'owner.email': 1, 'owner.sessionId': 1}}).toArray() : []
            const users = await db.users.find({email: {$in: emails}},
                {session, readPreference: 'primary', projection: {email: 1, privilege: 1, 'groups.subscribed': 1}}).toArray()
            return {
                devices: new Map(devices.map(d => [d.serial, {current: d.group?.id, origin: d.group?.origin,
                    owner: d.owner?.email, sessionId: d.owner?.sessionId, present: d.present}])),
                viewers: new Map(users.map(u => [u.email, {admin: u.privilege === apiutil.ADMIN,
                    groups: new Set<string>(u.groups?.subscribed)}]))
            }
        })
    }
    const broadcasts = new DeviceBroadcasts(
        loadAudience,
        (event, audience) => deliverDeviceBroadcast(event, audience, hub, socketEmails),
        err => log.error('Could not resolve device broadcast recipients: %s', err),
        () => hub.dispatch('CatalogReset', '', null)
    )
    const stopCatalog = await followCatalog(async events => {
            if (!hub.size) return
            if (events.some(event => event.type === 'alert')) hub.dispatch('CatalogAlert', '', null)
            const catalogChanges = events.filter(event => event.type !== 'alert')
            if (!catalogChanges.length) return
            const changes = catalogChanges.flatMap(event => event.type === 'placement' ? event.devices : [])
            const audience = await loadAudience([...new Set(changes.map(device => device.serial))])
            const access = new Set(events.flatMap(event => event.type === 'access' ? event.emails : []))
            const owners = new Set(events.flatMap(event => event.type === 'owner' ? event.emails : []))
            if (owners.size) hub.dispatch('DeviceOwnerChanged', '', null, id => owners.has(socketEmails.get(id) ?? ''))
            const groups = events.filter(event => event.type === 'group')
            const users = events.filter(event => event.type === 'user')
            if (access.size) hub.dispatch('CatalogAccess', '', audience.viewers, id => access.has(socketEmails.get(id) ?? ''))
            const teams = events.filter(event => event.type === 'team')
            if (teams.length) hub.dispatch('CatalogTeams', '', null, id => {
                const email = socketEmails.get(id)
                return audience.viewers.get(email ?? '')?.admin || teams.some(team => team.emails.includes(email ?? ''))
            })
            if (groups.length) hub.dispatch('CatalogGroups', '', null, id => {
                const viewer = audience.viewers.get(socketEmails.get(id) ?? '')
                return !!viewer && (viewer.admin || groups.some(g => g.publicSchedule || viewer.groups.has(g.id)))
            })
            if (users.length) hub.dispatch('CatalogUsers', '', null, id => {
                const email = socketEmails.get(id)
                const viewer = audience.viewers.get(email ?? '')
                return !!viewer && (viewer.admin || users.some(u => u.email === email))
            })
            for (const device of changes) {
                deliverDeviceBroadcast({type: 'CatalogPlacement', channel: '', serial: device.serial, message: device},
                    audience, hub, socketEmails)
            }
        }, () => hub.dispatch('CatalogReset', '', null),
        err => log.error('Could not read catalog changes: %s', err))
    const dispatchDevice = (type: string, channel: string, message: any) => {
        if (hub.size) broadcasts.dispatch(type, channel, message)
    }
    const silentEvents = new SilentDeviceDispatcher(error => log.warn('Silent event handler failed: %s', error))
    const route = new WireRouter()
        .on(SilentDeviceEvent, (_ch, message) => silentEvents.dispatch(message))
        .on(UpdateAccessTokenMessage, (ch, m) => hub.dispatch('UpdateAccessTokenMessage', ch, m))
        .on(DeleteUserMessage, (ch, m) => hub.dispatch('DeleteUserMessage', ch, m))
        .on(DeviceLogMessage, (ch, m) => dispatchDevice('DeviceLogMessage', ch, m))
        .on(DeviceIntroductionMessage, (ch, m) => dispatchDevice('DeviceIntroductionMessage', ch, m))
        .on(DeviceReadyMessage, (ch, m) => dispatchDevice('DeviceReadyMessage', ch, m))
        .on(DevicePresentMessage, (ch, m) => dispatchDevice('DevicePresentMessage', ch, m))
        .on(DeviceAbsentMessage, (ch, m) => dispatchDevice('DeviceAbsentMessage', ch, m))
        .on(InstalledApplications, (ch, m) => dispatchDevice('InstalledApplications', ch, m))
        .on(JoinGroupMessage, (ch, m) => dispatchDevice('JoinGroupMessage', ch, m))
        .on(JoinGroupByAdbFingerprintMessage, (ch, m) => dispatchDevice('JoinGroupByAdbFingerprintMessage', ch, m))
        .on(LeaveGroupMessage, (ch, m) => dispatchDevice('LeaveGroupMessage', ch, m))
        .on(DeviceStatusMessage, (ch, m) => dispatchDevice('DeviceStatusMessage', ch, m))
        .on(DeviceIdentityMessage, (ch, m) => dispatchDevice('DeviceIdentityMessage', ch, m))
        .on(SizeIosDevice, (ch, m) => dispatchDevice('SizeIosDevice', ch, m))
        .on(DeviceLogcatEntryMessage, (ch, m) => dispatchDevice('DeviceLogcatEntryMessage', ch, m))
        .on(AirplaneModeEvent, (ch, m) => dispatchDevice('AirplaneModeEvent', ch, m))
        .on(BatteryEvent, (ch, m) => dispatchDevice('BatteryEvent', ch, m))
        .on(GetServicesAvailabilityMessage, (ch, m) => dispatchDevice('GetServicesAvailabilityMessage', ch, m))
        .on(DeviceBrowserMessage, (ch, m) => dispatchDevice('DeviceBrowserMessage', ch, m))
        .on(ConnectivityEvent, (ch, m) => dispatchDevice('ConnectivityEvent', ch, m))
        .on(PhoneStateEvent, (ch, m) => dispatchDevice('PhoneStateEvent', ch, m))
        .on(RotationEvent, (ch, m) => dispatchDevice('RotationEvent', ch, m))
        .on(CapabilitiesMessage, (ch, m) => dispatchDevice('CapabilitiesMessage', ch, m))
        .on(TemporarilyUnavailableMessage, (ch, m) => dispatchDevice('TemporarilyUnavailableMessage', ch, m))
        .on(UpdateRemoteConnectUrl, (ch, m) => dispatchDevice('UpdateRemoteConnectUrl', ch, m))
        .handler()

    transport.on('broadcast', (body: Buffer) => route('', body))
    // Socket.IO can stay up while the upstream subscription is gone.
    // Share the ownership read between tabs during each recovery.
    type OwnershipReads = Map<string, ReturnType<typeof dbapi.loadUserDevices>>
    transport.on('subscribed', () => hub.dispatch('DevicesResync', '', new Map()))
    transport.registerBroadcast(true)

    io.use(cookieSession({
        name: options.ssid,
        keys: [options.secret]
    }))
    io.use(ip({
        trust: () => true
    }))
    io.use(auth({secret: options.secret}))
    registerSilentNamespace(io, transport, txmanager, silentEvents, options)

    io.on('connection', (socket) => {
        const req = socket.request as any
        const user = req.user
        const ownership = new DeviceOwnership()

        user.ip = socket.handshake.query.uip || req.ip
        socket.emit('socket.ip', user.ip)

        // Seed ownership from DB so that touch/commands work immediately after
        // a page refresh (ownership is otherwise empty until the next
        // JoinGroupMessage broadcast, which the device won't re-send if it's
        // already in the group).
        let ownershipVersion = 0
        const refreshOwnership = async(reads?: OwnershipReads) => {
            const version = ++ownershipVersion
            ownership.clear()
            try {
                const read = reads?.get(user.email) ?? dbapi.loadUserDevices(user.email)
                reads?.set(user.email, read)
                const devices = await read
                if (version !== ownershipVersion || !socket.connected) return
                for (const device of devices) {
                    if (device.provider?.name) ownership.claim(device.serial, device.provider.name)
                }
            }
            catch (err) {
                log.warn('Could not load owned devices: %s', err)
            }
        }
        void refreshOwnership()

        const loadVisibleDevice = async(serial: string) => {
            const actor = await dbapi.loadUser(user.email)
            if (!actor) return null
            user.privilege = actor.privilege
            const filter = actor.privilege === apiutil.ADMIN ? {serial} :
                {serial, 'group.id': {$in: actor.groups?.subscribed ?? []}}
            return db.devices.findOne<{owner?: {email?: string; name?: string}}>(filter, {projection: {owner: 1}})
        }

        // Resolves provider.name for a serial, checking the ownership cache first.
        const providerFor = async (serial: string): Promise<string | undefined> => {
            const cached = ownership.providerOf(serial)
            if (cached) {
                return cached
            }
            const providerName = await resolveProvider(serial)
            if (providerName) {
                ownership.rememberProvider(serial, providerName)
            }
            return providerName
        }

        // Fire-and-forget command to the owned device.
        const sendOwned: DeviceCommands['send'] = async (serial, type, message) => {
            if (!ownership.isOwned(serial)) {
                return
            }
            const providerName = await providerFor(serial)
            if (!providerName || !ownership.isOwned(serial)) return
            transport.sendCommand(providerName, serial, wireutil.pack(type, message))
        }

        // Runs a device transaction and relays progress/result to the client's
        // response channel via tx.progress / tx.done events.
        const runTx = async <T extends object>(
            serial: string,
            responseChannel: string,
            messageType: MessageType<T>,
            message: T,
            {timeout, requireOwned = true}: {timeout?: number; requireOwned?: boolean} = {}
        ) => {
            if (requireOwned && !ownership.isOwned(serial)) {
                return
            }
            const providerName = await providerFor(serial)
            if (!providerName) {
                socket.emit('tx.done', responseChannel, {success: false, data: 'no_provider'})
                return
            }
            if (requireOwned && !ownership.isOwned(serial)) return
            try {
                const result = await txmanager.runTransaction(providerName, serial, messageType, message, {
                    timeout,
                    onProgress: (data, progress, seq) => {
                        if (!requireOwned || ownership.isOwned(serial)) {
                            socket.emit('tx.progress', responseChannel, {source: serial, seq, data, progress})
                        }
                    }
                })
                if (requireOwned && !ownership.isOwned(serial)) {
                    socket.emit('tx.done', responseChannel, {source: serial, success: false, data: 'not_owner'})
                    return
                }
                socket.emit('tx.done', responseChannel, {
                    source: serial,
                    success: result.success,
                    data: result.data,
                    body: result.body && Object.keys(result.body).length ? JSON.stringify(result.body) : undefined
                })
            }
            catch (err: any) {
                socket.emit('tx.done', responseChannel, {
                    source: serial,
                    success: false,
                    data: (err && err.data) || 'fail'
                })
            }
        }

        let disconnectSocket!: (value?: any) => void

        const added = new Set<string>()
        const removed = new Set<string>()
        let settingsChanged = false
        let scheduled = false
        const flushCatalog = () => {
            if (scheduled) return
            scheduled = true
            queueMicrotask(() => {
                scheduled = false
                if (removed.size) socket.emit('device.removeGroupDevices', {important: true, devices: [...removed]})
                if (added.size) socket.emit('device.addGroupDevices', {important: true, devices: [...added]})
                if (settingsChanged) socket.emit('device.settingsChanged')
                added.clear()
                removed.clear()
                settingsChanged = false
            })
        }
        // Per-connection broadcast handler map registered into the hub.
        const handlers = {
            UpdateAccessTokenMessage: () => {
                socket.emit('user.keys.accessToken.updated')
            },
            // Only disconnect the socket of the user that was actually deleted.
            DeleteUserMessage: (_ch: string, message: any) => {
                if (message.email === user.email) {
                    disconnectSocket(true)
                }
            },
            DeviceOwnerChanged: () => void refreshOwnership(),
            DevicesResync: (_ch: string, reads: OwnershipReads) => {
                void refreshOwnership(reads)
                socket.emit('device.resync')
            },
            CatalogGroups: () => socket.emit('catalog.groupsChanged'),
            CatalogTeams: () => socket.emit('catalog.teamsChanged'),
            CatalogAlert: () => socket.emit('catalog.alertChanged'),
            CatalogUsers: () => socket.emit('catalog.usersChanged'),
            CatalogAccess: (_ch: string, viewers: DeviceAudience['viewers']) => {
                const viewer = viewers.get(user.email)
                if (!viewer) return disconnectSocket(true)
                user.privilege = viewer.admin ? apiutil.ADMIN : apiutil.USER
                user.groups.subscribed = [...viewer.groups]
                void refreshOwnership()
                socket.emit('device.accessChanged')
            },
            CatalogReset: () => {
                // Reauthenticate all sockets after retention loss, including stale admin roles.
                disconnectSocket(true)
            },
            DeviceSettingsChanged: () => { settingsChanged = true; flushCatalog() },
            DeviceAccessLost: (_ch: string, serial: string) => {
                ownershipVersion++
                ownership.release(serial)
                removed.add(serial)
                flushCatalog()
            },
            DeviceAccessUpdated: (_ch: string, serial: string) => {
                added.add(serial)
                flushCatalog()
            },
            DeviceSettingsRemoved: (_ch: string, serial: string) => {
                socket.emit('user.settings.devices.deleted', {device: {serial}, action: 'deleted'})
                settingsChanged = true
                flushCatalog()
            },
            DeviceLogMessage: (_ch: string, message: any) => {
                socket.emit('logcat.log', message)
            },
            DeviceIntroductionMessage: (_ch: string, message: any) => {
                socket.emit('device.add', {
                    important: true,
                    data: {
                        serial: message.serial,
                        present: true,
                        provider: message.provider,
                        status: message.status,
                        ready: false,
                        reverseForwards: []
                    }
                })
            },
            DeviceReadyMessage: (_ch: string, message: any) => {
                socket.emit('device.change', {
                    important: true,
                    data: {
                        serial: message.serial,
                        channel: message.channel,
                        ready: true,
                        reverseForwards: [],
                    }
                })
            },
            DevicePresentMessage: (_ch: string, message: any) => {
                socket.emit('device.change', {
                    important: true,
                    data: {
                        serial: message.serial,
                        present: true
                    }
                })
            },
            DeviceAbsentMessage: (_ch: string, {serial}: DeviceAbsentMessage) => {
                ownershipVersion++
                ownership.release(serial)
                const update = {
                    important: true,
                    data: {
                        serial,
                        present: false,
                        owner: null,
                        using: false,
                        usage: null,
                        likelyLeaveReason: 'device_absent'
                    }
                }
                socket.emit('device.change', update)
                // Preserve the original disconnect event for existing socket clients.
                socket.emit('device.remove', update)
            },
            InstalledApplications: (_ch: string, message: any) => {
                socket.emit(`device.application-${message.serial}`, {applications: message.applications})
                socket.emit('device.applications', {
                    important: true,
                    data: {
                        serial: message.serial,
                        applications: message.applications
                    }
                })
            },
            DeviceLogcatEntryMessage: (_ch: string, message: any) => {
                socket.emit('logcat.entry', message)
            },
            JoinGroupMessage: (_ch: string, message: any) => {
                // Track ownership by serial (provider resolved lazily on first command).
                if (message.owner && message.owner.email === user.email) {
                    ownership.claim(message.serial, ownership.providerOf(message.serial) ?? '')
                    providerFor(message.serial).catch(() => {})
                }

                socket.emit('device.change', {
                    important: true,
                    data: datautil.applyOwner({
                        serial: message.serial, owner: {email: message.owner.email, name: message.owner.name, group: message.owner.group},
                        likelyLeaveReason: 'owner_change', usage: message.usage
                    }, user)
                })
            },
            JoinGroupByAdbFingerprintMessage: (_ch: string, message: any) => {
                socket.emit('user.keys.adb.confirm', {
                    title: message.comment,
                    fingerprint: message.fingerprint
                })
            },
            LeaveGroupMessage: (_ch: string, message: any) => {
                ownership.release(message.serial)
                void refreshOwnership()
                socket.emit('device.change', {
                    important: true,
                    data: datautil.applyOwner({
                        serial: message.serial,
                        owner: null,
                        likelyLeaveReason: message.reason
                    }, user)
                })
            },
            DeviceStatusMessage: (_ch: string, message: any) => {
                message.likelyLeaveReason = 'status_change'
                socket.emit('device.change', {important: true, data: message})
            },
            DeviceIdentityMessage: (_ch: string, message: any) => {
                datautil.applyData(message)
                socket.emit('device.change', {important: true, data: message})
            },
            SizeIosDevice: (_ch: string, message: any) => {
                socket.emit('device.change', {
                    important: true,
                    data: {
                        serial: message.id,
                        display: {
                            width: message.width,
                            height: message.height,
                            scale: message.scale,
                            url: message.url
                        }
                    }
                })
            },
            AirplaneModeEvent: (_ch: string, message: any) => {
                socket.emit('device.change', {
                    important: true,
                    data: {serial: message.serial, airplaneMode: message.enabled}
                })
            },
            BatteryEvent: (_ch: string, message: any) => {
                const {serial, ...data} = message
                socket.emit('device.change', {important: false, data: {serial, battery: data}})
            },
            GetServicesAvailabilityMessage: (_ch: string, message: any) => {
                const {serial, ...data} = message
                socket.emit('device.change', {important: true, data: {serial, service: data}})
            },
            DeviceBrowserMessage: (_ch: string, message: any) => {
                const {serial, ...data} = message
                socket.emit('device.change', {
                    important: true,
                    data: datautil.applyBrowsers({serial, browser: data})
                })
            },
            ConnectivityEvent: (_ch: string, message: any) => {
                const {serial, ...data} = message
                socket.emit('device.change', {important: false, data: {serial, network: data}})
            },
            PhoneStateEvent: (_ch: string, message: any) => {
                const {serial, ...data} = message
                socket.emit('device.change', {important: false, data: {serial, network: data}})
            },
            RotationEvent: (_ch: string, message: any) => {
                socket.emit('device.change', {
                    important: false,
                    data: {serial: message.serial, display: {rotation: message.rotation}}
                })
            },
            CapabilitiesMessage: (_ch: string, message: any) => {
                socket.emit('device.change', {
                    important: false,
                    data: {
                        serial: message.serial,
                        capabilities: {hasTouch: message.hasTouch, hasCursor: message.hasCursor}
                    }
                })
            },
            TemporarilyUnavailableMessage: (_ch: string, message: any) => {
                socket.emit('temporarily-unavailable', {
                    data: {removeConnectUrl: message.removeConnectUrl}
                })
            },
            UpdateRemoteConnectUrl: (_ch: string, message: any) => {
                socket.emit('device.change', {important: true, data: {serial: message.serial}})
            }
        }

        socketEmails.set(socket.id, user.email)
        hub.add(socket.id, handlers)

        new Promise<void>((resolve) => {
            disconnectSocket = resolve
            socket.on('disconnect', () => resolve())

            socket.on('device.note', async (data: any) => {
                const actor = await dbapi.loadUser(user.email)
                if (!actor) return
                const filter = actor.privilege === apiutil.ADMIN ? {serial: data.serial} :
                    {serial: data.serial, 'group.id': {$in: actor.groups.subscribed}}
                await updateCatalogDevices(filter, {$set: {notes: data.note}})
            })

            socket.on('user.settings.update', async (data: any) => {
                try {
                    const {alertMessage, ...settings} = data
                    if (Object.keys(settings).length) await UserModel.updateUserSettings(user.email, settings)
                    if (alertMessage && (await dbapi.loadUser(user.email))?.privilege === apiutil.ADMIN) {
                        await UserModel.updateUsersAlertMessage(alertMessage)
                    }
                }
                catch (err) {
                    log.error('Could not update user settings: %s', err)
                }
            })

            socket.on('user.settings.reset', () => {
                UserModel.resetUserSettings(user.email).catch(err => log.error('Could not reset user settings: %s', err))
            })

            socket.on('user.keys.accessToken.generate', async (data: any) => {
                try {
                    const {title, lifetime = 0} = data
                    const token = generateToken(user, options.secret, lifetime)
                    await AllModel.saveUserAccessToken(user.email, {
                        title,
                        id: token.id,
                        jwt: token.jwt,
                        expiresAt: token.expiresAt
                    })
                    socket.emit('user.keys.accessToken.generated', {title, token: token.jwt})
                }
                catch (err: any) {
                    log.error('Failed to generate access token: %s', err?.message)
                }
            })

            socket.on('user.keys.accessToken.remove', async (data: any) => {
                const isAdmin = (await dbapi.loadUser(user.email))?.privilege === apiutil.ADMIN
                const email = (isAdmin ? data.email : null) || user.email
                await AllModel.removeUserAccessToken(email, data.title)
                socket.emit('user.keys.accessToken.updated')
            })

            socket.on('user.keys.adb.add', async (data: any) => {
                try {
                    const key = await Adb.util.parsePublicKey(data.key)
                    const added = await UserModel.insertUserAdbKey(user.email, {
                        title: data.title,
                        fingerprint: key.fingerprint
                    })
                    if (!added) {
                        socket.emit('user.keys.adb.error', {message: 'Key was already added'})
                        return
                    }
                    socket.emit('user.keys.adb.added', {title: data.title, fingerprint: key.fingerprint})
                }
                catch (err: any) {
                    socket.emit('user.keys.adb.error', {message: err.message})
                }
            })

            socket.on('user.keys.adb.accept', async (data: any) => {
                const added = await UserModel.insertUserAdbKey(user.email, {
                    title: data.title,
                    fingerprint: data.fingerprint
                })
                if (added) {
                    socket.emit('user.keys.adb.added', {title: data.title, fingerprint: data.fingerprint})
                }
            })

            socket.on('user.keys.adb.remove', async (data: any) => {
                await UserModel.deleteUserAdbKey(user.email, data.fingerprint)
                socket.emit('user.keys.adb.removed', data)
            })

            socket.on('shell.settings.execute', async (data: any) => {
                if ((await dbapi.loadUser(user.email))?.privilege !== apiutil.ADMIN) return
                const {command} = data
                const devices = await AllModel.loadDevices()
                devices.forEach((device: any) => {
                    if (device.provider?.name) {
                        transport.sendCommand(device.provider.name, device.serial,
                            wireutil.pack(ShellCommandMessage, {command, timeout: 10000}))
                    }
                })
            })

            registerDeviceCommands(socket, {
                send: sendOwned,
                run: runTx,
                acquire: createGroupInvite({
                    user,
                    loadDevice: loadVisibleDevice,
                    loadAdbKeys: email => UserModel.getUserAdbKeys(email),
                    join: (serial, rc, message) => runTx(serial, rc, GroupMessage, {
                        ...message,
                        requirements: wireutil.toDeviceRequirements(message.requirements)
                    }, {requireOwned: false}),
                    fail: (serial, rc, data, body) => socket.emit('tx.done', rc, {
                        source: serial,
                        success: false,
                        data,
                        body: body && JSON.stringify(body)
                    })
                }),
                release: createGroupKick({
                    user,
                    adminPrivilege: apiutil.ADMIN,
                    loadDevice: loadVisibleDevice,
                    ungroup: (serial, rc, requirements, expected) => runTx(serial, rc, UngroupMessage, {
                        ...expected,
                        requirements: wireutil.toDeviceRequirements(requirements)
                    }, {requireOwned: false}),
                    fail: (serial, rc, data) => socket.emit('tx.done', rc, {source: serial, success: false, data})
                })
            }, req.internalJwt)

            // Legacy operations that are not part of the shared device controls.
            socket.on('storage.upload', async (serial: string, rc: string, data: any) => {
                if (!ownership.isOwned(serial)) {
                    return
                }
                try {
                    await fetch(`${options.storageUrl}api/v1/resources?channel=${rc}`, {
                        method: 'POST',
                        headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify({url: data.url})
                    })
                }
                catch (err: any) {
                    log.error('Storage upload had an error: %s', err.stack)
                    socket.emit('tx.cancel', rc, {success: false, data: 'fail_upload'})
                }
            })
            socket.on('screen.capture', (serial: string, rc: string) =>
                runTx(serial, rc, ScreenCaptureMessage, {} as any))
            socket.on('screen.captureIos', (serial: string, rc: string) =>
                runTx(serial, rc, ScreenCaptureMessage, {} as any))


            socket.on('policy.accept', () => {
                UserModel.acceptPolicy(user.email)
            })
        })
            .finally(() => {
                socketEmails.delete(socket.id)
                hub.remove(socket.id)
                socket.disconnect(true)
            })
            .catch((err: any) => {
                log.error('Client had an error, disconnecting due to probable loss of integrity: %s', err.stack)
            })
    })

    lifecycle.observe(() => {
        stopCatalog()
        silentEvents.close()
        try {
            transport.close()
        }
        catch {
            // No-op
        }
    })

    server.listen(options.port)
    log.info('Listening on port websockets %s', options.port)
})
