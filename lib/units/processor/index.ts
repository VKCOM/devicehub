//
// processor: the mediator between the proxy (app side) and the devices.
//
// Transport:
//   - a DEALER with a process-scoped identity, independent of the log name;
//   - a ROUTER bound for devices/providers.
//
// Framing differs per input:
//   - from the proxy over the DEALER: [kind, ...]           (identity stripped)
//   - from a device over the ROUTER:  [deviceKeyId, kind..] (identity prepended)
//
// The device DEALER sets ZMQ_ROUTING_ID = deviceKey (providerName\0serial), so
// the ROUTER-added frame 0 identifies the sending device by its deviceKey. That
// identity is the single source of truth for (providerName, serial) — device
// messages such as heartbeats only carry the bare serial.
//
// Pure routing decisions live in ProcessorRouting; presence lives in
// PresenceTracker; this unit is the ZMQ I/O glue plus the ported dbapi handlers.
//
import {randomUUID} from 'node:crypto'
import {MessageType} from '@protobuf-ts/runtime'
import logger from '../../util/logger.js'
import wire from '../../wire/index.js'
import wireutil from '../../wire/util.js'
import db from '../../db/index.js'
import dbapi from '../../db/models/all/index.js'
import lifecycle from '../../util/lifecycle.js'
import srv from '../../util/srv.js'
import UserModel from '../../db/models/user/index.js'
import DeviceModel from '../../db/models/device/index.js'
import {defaultStore as introductionStore, saveIntroducedDevice} from './device-introduction.js'
import {RouterSocket, DealerSocket} from '../../util/zmqsocket.js'
import {encodeDeviceFrame, encodeRoute, encodeBroadcast, encodeProcessorHello, encodeSync,
    encodeWithdraw, encodeLookup, encodeInvalidate, deviceKey} from '../../wire/frame.js'
import {Envelope} from '../../wire/wire.js'
import {Any} from '../../wire/google/protobuf/any.js'
import {ProcessorRouting} from './routing.js'
import {PresenceTracker} from './presence.js'
import {CatalogPresence, type PresenceStore} from './catalog-presence.js'
import {shareDeadlines} from './deadlines.js'
import {SilentDevices} from './silent-devices.js'
import {
    DeviceHeartbeatMessage,
    DeviceLogMessage,
    TransactionProgressMessage,
    TransactionDoneMessage,
    TransactionTreeMessage,
    InstallResultMessage,
    DeviceLogcatEntryMessage,
    TemporarilyUnavailableMessage,
    UpdateRemoteConnectUrl,
    InstalledApplications,
    DeviceIntroductionMessage,
    InitializeIosDeviceState,
    DevicePresentMessage,
    DeviceAbsentMessage,
    DeviceStatusMessage,
    DeviceReadyMessage,
    JoinGroupByAdbFingerprintMessage,
    JoinGroupByVncAuthResponseMessage,
    ConnectStartedMessage,
    ConnectStoppedMessage,
    JoinGroupMessage,
    LeaveGroupMessage,
    DeviceIdentityMessage,
    AirplaneModeEvent,
    BatteryEvent,
    DeviceBrowserMessage,
    ConnectivityEvent,
    PhoneStateEvent,
    RotationEvent,
    CapabilitiesMessage,

    UpdateIosDevice,
    SdkIosVersion,
    SizeIosDevice,
    DeviceTypeMessage,
    DeleteDevice,
    GetServicesAvailabilityMessage,
    DeviceRegisteredMessage,
    GetPresentDevices,
    DeviceGetIsInOrigin,
    GetDeadDevices,
    DeviceIosIntroductionMessage,
    ResolveAdbPortRequest,
    ResolveAdbPortResponse,
} from '../../wire/wire.js'

interface Options {
    name: string
    endpoints: {
        // proxy DEALER endpoint(s) to connect to (SRV-resolvable).
        proxy: string[]
        // ROUTER bind address for devices/providers.
        deviceRouter: string
        presence?: string[]
    }
    store?: PresenceStore
    heartbeatTimeout: number
    publicIp: string
}

// wireutil.pack/envelope return a Uint8Array; the ZMQ layer wants Buffer.
const buf = (u: Uint8Array): Buffer => Buffer.from(u)

const parseDeviceKey = (identity: Buffer) => {
    const key = identity.toString()
    const sep = key.indexOf('\u0000')
    return {providerName: key.slice(0, Math.max(0, sep)), serial: key.slice(sep + 1)}
}

export default db.ensureConnectivity(async(options: Options) => {
    const log = logger.createLogger('processor')
    if (options.name) {
        logger.setGlobalIdentifier(options.name)
    }

    if (options.endpoints.proxy.length !== 1) throw new Error('Expected exactly one proxy endpoint')
    if (!Number.isSafeInteger(options.heartbeatTimeout) || options.heartbeatTimeout <= 0 ||
        options.heartbeatTimeout > 2_147_483_647) throw new Error('Invalid heartbeat timeout')
    const routing = new ProcessorRouting()
    const presence = new PresenceTracker(options.heartbeatTimeout, () => performance.now())

    // ROUTER (bind) — devices and providers connect here.
    const deviceRouter = new RouterSocket()
    await deviceRouter.bind(options.endpoints.deviceRouter)
    log.info('processor device ROUTER listening on %s', options.endpoints.deviceRouter)

    // DEALER (connect) — the single link up to the proxy.
    // Reconnects retain their routes, a restarted process cannot inherit them.
    const routingId = randomUUID()
    const proxyDealer = new DealerSocket({routingId, probeRouter: true})
    try {
        const records = await srv.resolve(options.endpoints.proxy[0])
        await srv.attempt(records, record => {
            proxyDealer.connect(record.url)
            log.info('Connecting proxy dealer to "%s"', record.url)
            return true
        })
    }
    catch (err) {
        await deviceRouter.close()
        await proxyDealer.close()
        throw err
    }

    let needsSync = false
    let retrySync: NodeJS.Timeout | undefined
    const control = (frames: Buffer[]) => proxyDealer.send(frames).catch((err: Error) => {
        if (stopped || needsSync) return
        log.warn('Control message failed, will retry snapshot: %s', err.message)
        needsSync = true
        retrySync = setTimeout(synchronize, 1000)
        retrySync.unref()
    })
    const hello = encodeProcessorHello()
    let syncing = false
    let resync = false
    let stopped = false
    const synchronize = async () => {
        if (syncing) {
            resync = true
            return
        }
        syncing = true
        do {
            resync = false
            clearTimeout(retrySync)
            needsSync = false
            const snapshot = routing.snapshot()
            await control(hello)
            for (const frames of snapshot) {
                if (stopped || resync || needsSync) break
                await control(frames)
            }
            if (!stopped && !resync && !needsSync) await control(encodeSync())
        } while (!stopped && resync)
        syncing = false
    }
    const announce = (key: string, silent: boolean) => {
        const token = routing.learn(key, silent)
        if (!token) return
        if (!silent) silentDevices.forget(key)
        control(encodeRoute(key, silent, token))
    }
    const withdraw = (key: string) => {
        const token = routing.forget(key)
        if (token) control(encodeWithdraw(key, token))
        return token
    }

    // Send a protocol message DOWN to a device by its routing identity.
    //
    // Both processor-originated messages (registration, probe, auto-group, reply
    // to a device request) and proxy-forwarded app commands use [D, providerName,
    // serial, ...replyPath, envelope]. Processor-originated messages carry an
    // EMPTY reply-path (there is no app node waiting for a reply). The
    // (providerName, serial) are derived from the routing identity (deviceKey).
    const sendToDevice = (identity: Buffer, envelope: Uint8Array) => {
        const {providerName, serial} = parseDeviceKey(identity)
        const frames = encodeDeviceFrame(providerName, serial, buf(envelope))
        deviceRouter.send([identity, ...frames]).catch((err: any) =>
            log.warn('Undeliverable to device %s: %s', identity.toString(), err?.message))
    }

    // Forward an event to the app side, wrapped as a broadcast (B). The proxy
    // fans it out to the registered broadcast receivers (websocket, log, ...).
    const sendToApp = (envelope: Uint8Array) => {
        proxyDealer.send(encodeBroadcast(buf(envelope)))
            .catch((err: any) => log.warn('Broadcast to app failed: %s', err?.message))
    }

    // Only recovery candidates use a route lookup. The catalog concurrency
    // limit also bounds outstanding probes, including during a proxy outage.
    const probes = new Map<string, (found?: boolean) => void>()
    const lookup = (key: string) => new Promise<boolean | undefined>(resolve => {
        const timer = setTimeout(() => finish(), 1000)
        timer.unref()
        const finish = (found?: boolean) => {
            clearTimeout(timer)
            probes.delete(key)
            resolve(found)
        }
        probes.set(key, finish)
        void control(encodeLookup(key))
    })
    const store: PresenceStore = options.store ?? {
        before: cutoff => DeviceModel.loadDevicesPresentBefore(cutoff),
        async set(serial, provider, present, time, cutoff, current) {
            if (present) {
                // Fence an old expiry even on a live-to-live handoff. Advance
                // the existing CAS field without touching owner or booking.
                const previous = await db.devices.findOneAndUpdate(
                    {serial, 'provider.name': provider, $or: [
                        {presenceChangedAt: {$lte: new Date(time)}}, {presenceChangedAt: {$exists: false}}
                    ]},
                    {$set: {present: true, presenceChangedAt: new Date(time)}},
                    {projection: {_id: 0, present: 1}, returnDocument: 'before'})
                return {matchedCount: previous && !previous.present ? 1 : 0}
            }
            const expected = await DeviceModel.loadPresence(serial, provider, cutoff)
            if (!expected || !current()) return {matchedCount: 0}
            return dbapi.setDeviceAbsent(serial, time, provider, cutoff, expected)
        }
    }
    const catalog = new CatalogPresence(store, key => routing.has(key), sendToApp,
        err => log.error('Presence update failed: %s', err),
        key => void control(encodeInvalidate(key)), lookup, key => copies?.remove(key))
    const copies = options.endpoints.presence && options.endpoints.presence.length > 1 ?
        await shareDeadlines(options.endpoints.presence, options.heartbeatTimeout, {
            observed: key => {
                if (!presence.has(key)) catalog.cancel(key)
            },
            expired(key, seen) {
                if (routing.has(key)) return
                catalog.offline(key, Date.now(), new Date(seen + 1), true)
            }
        }) : undefined
    void catalog.start(options.heartbeatTimeout)

    const silentDevices = new SilentDevices(options.heartbeatTimeout, sendToApp, undefined, (providerName, serial) => {
        presence.forget(providerName, serial)
        const key = deviceKey(providerName, serial)
        copies?.remove(key)
        catalog.cancel(key)
        announce(key, true)
    }, key => withdraw(key), key => announce(key, true))

    // Per-request reply helper. wireutil.reply() packs a TransactionDoneMessage
    // without a channel; we re-inject the request's correlationId so the
    // requester's TransactionManager can match it. Minted fresh per message to
    // avoid interleaving seq counters across concurrent requests.
    const makeReply = (correlationId?: string): ReturnType<typeof wireutil.reply> => {
        const inner = wireutil.reply(correlationId ?? wireutil.global)
        const withChannel = (packed: Uint8Array): Uint8Array => {
            if (!correlationId) {
                return packed
            }
            const decoded = Envelope.fromBinary(buf(packed))
            return Envelope.toBinary({...decoded, channel: correlationId})
        }
        return {
            okay: (data, body) => withChannel(inner.okay(data, body)),
            fail: (data, body) => withChannel(inner.fail(data, body)),
            progress: (data, progress) => withChannel(inner.progress(data, progress)),
        }
    }

    // Route replay and heartbeat renewal are independent of catalog transitions.
    presence.on('present', event => {
        const {providerName, serial} = event
        const key = deviceKey(providerName, serial)
        announce(key, false)
        const now = event.seen = Date.now()
        copies?.observe(key, now)
        if (routing.takeInvalidation(key)) catalog.online(key, now)
    })
    const offline = (key: string, seen?: number) => {
        if (!withdraw(key)) return
        catalog.offline(key, Date.now(), seen === undefined ? undefined : new Date(seen + 1))
    }
    presence.on('absent', ({providerName, serial, seen}) => offline(deviceKey(providerName, serial), seen))

    // The dbapi handlers dispatch table.
    //
    // Handlers are async (they await Mongo) and a single processor serves many
    // devices concurrently, so each handler receives an immutable per-message
    // context `ctx` instead of reading shared mutable state:
    //   ctx.sendToDevice(envelope) — reply to THIS message's sender;
    //   ctx.data                   — the raw inbound Envelope, for verbatim
    //                                forwarding to the app side.
    // The dispatch table is built once; ctx is the only per-message value.
    interface DeviceContext {
        channel?: string
        providerName: string
        serial: string
        sendToDevice: (envelope: Uint8Array) => void
        data: Buffer
        // A reply sequencer scoped to THIS request, bound to the request's own
        // correlationId (Envelope.channel) so the requester's TransactionManager
        // can match it, and to the request's serial as the source. Never share a
        // sequencer across messages — concurrent device requests would interleave
        // their seq counters and mis-address one another.
        reply: ReturnType<typeof wireutil.reply>
    }
    type DeviceHandler<T extends object> = (ctx: DeviceContext, message: T) => void | PromiseLike<void>

    // Handlers that only forward the inbound Envelope verbatim to the app side.
    const forwardToApp: DeviceHandler<any> = (ctx) => sendToApp(ctx.data)

    // Register a handler keyed by its protobuf type url, plus its MessageType so
    // we can decode the payload once per message.
    const handlers = new Map<string, {type: MessageType<any>; handle: DeviceHandler<any>}>()
    const on = <T extends object>(type: MessageType<T>, handle: DeviceHandler<T>) => {
        handlers.set(Any.typeNameToUrl(type.typeName), {type, handle})
    }

    on(DeviceLogMessage, forwardToApp)
    on(TransactionProgressMessage, forwardToApp)
    on(TransactionDoneMessage, forwardToApp)
    on(TransactionTreeMessage, forwardToApp)
    on(InstallResultMessage, forwardToApp)
    on(DeviceLogcatEntryMessage, forwardToApp)
    on(TemporarilyUnavailableMessage, forwardToApp)
    on(UpdateRemoteConnectUrl, forwardToApp)
    on(InstalledApplications, forwardToApp)
    on(ResolveAdbPortRequest, async (ctx, message) => {
        try {
            const device = await DeviceModel.loadAdbPort(ctx.providerName, ctx.serial)
            const port = Number(device?.adbPort)
            ctx.sendToDevice(wireutil.pack(ResolveAdbPortResponse, {
                requestId: message.requestId,
                adbPort: Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined
            }))
        }
        catch {
            ctx.sendToDevice(wireutil.pack(ResolveAdbPortResponse, {
                requestId: message.requestId, error: 'Unable to resolve remote ADB port'
            }))
        }
    })
    // Discard late completions if a worker disappeared or a newer introduction
    // overtook its Mongo write. Entries exist only while the write is in flight.
    const introducing = new Map<string, DeviceContext>()
    const introduce = async (ctx: DeviceContext, save: () => Promise<unknown>, forward: boolean) => {
        const key = deviceKey(ctx.providerName, ctx.serial)
        introducing.set(key, ctx)
        try {
            await save()
            if (introducing.get(key) !== ctx) return
            // A new registration can reuse an existing ROUTER identity.
            // Retire its token, including a provisional pre-registration beat.
            routing.forget(key)
            presence.introduce(ctx.providerName, ctx.serial, performance.now(), ctx.channel)
            if (forward) sendToApp(ctx.data)
            ctx.sendToDevice(wireutil.pack(DeviceRegisteredMessage, {serial: ctx.serial}, ctx.channel))
        }
        finally {
            if (introducing.get(key) === ctx) introducing.delete(key)
        }
    }
    on(DeviceIntroductionMessage, async (ctx, message) => {
        if (message.serial !== ctx.serial || message.provider?.name !== ctx.providerName) return
        if (message.silent) ctx.sendToDevice(wireutil.pack(DeviceRegisteredMessage, {serial: ctx.serial}, ctx.channel))
        else await introduce(ctx, () => saveIntroducedDevice(introductionStore, log, message), true)
    })
    on(DeviceIosIntroductionMessage, (ctx, message) => {
        if (message.serial !== ctx.serial || message.provider?.name !== ctx.providerName) return
        return introduce(ctx, () => dbapi.saveIosDeviceInitialState(options.publicIp, message), false)
    })
    on(InitializeIosDeviceState, async (ctx, message) => {
        const key = deviceKey(ctx.providerName, ctx.serial)
        if (message.serial !== ctx.serial || !presence.has(key) || !presence.accepts(key, ctx.channel)) return
        await dbapi.initializeIosDeviceState(options.publicIp, message, ctx.providerName)
    })
    on(DevicePresentMessage, ctx => {
        if (presence.accepts(deviceKey(ctx.providerName, ctx.serial), ctx.channel)) {
            presence.introduce(ctx.providerName, ctx.serial, performance.now(), ctx.channel)
        }
    })
    on(DeviceAbsentMessage, ctx => {
        const key = deviceKey(ctx.providerName, ctx.serial)
        if (silentDevices.has(ctx.providerName, ctx.serial)) return
        if (!presence.accepts(key, ctx.channel) || (introducing.has(key) && introducing.get(key)?.channel !== ctx.channel)) return
        introducing.delete(key)
        const seen = presence.forget(ctx.providerName, ctx.serial)
        offline(key, seen)
    })
    on(DeviceStatusMessage, async (ctx, message) => {
        if (message.serial !== ctx.serial) return
        const result = await dbapi.saveDeviceStatus(ctx.serial, message.status, ctx.providerName)
        if (result.matchedCount) sendToApp(ctx.data)
    })
    on(DeviceReadyMessage, async (ctx, message) => {
        const key = deviceKey(ctx.providerName, ctx.serial)
        if (message.serial !== ctx.serial || !presence.has(key) || !presence.accepts(key, ctx.channel)) return
        const result = await dbapi.setDeviceReady(ctx.serial, message.channel, ctx.providerName)
        if (!result.matchedCount || !presence.has(key) || !presence.accepts(key, ctx.channel)) return
        ctx.sendToDevice(wireutil.envelope(new wire.ProbeMessage()))
        sendToApp(ctx.data)
    })
    on(JoinGroupByAdbFingerprintMessage, async (ctx, message) => {
        try {
            const user = await UserModel.lookupUserByAdbFingerprint(message.fingerprint)
            if (user) {
                if (!await DeviceModel.canAccessDevice(user.email, message.serial)) return
                ctx.sendToDevice(wireutil.envelope(
                    new wire.AutoGroupMessage(
                        new wire.OwnerMessage(user.email, user.name, user.group),
                        message.fingerprint)))
                return
            }
            sendToApp(wireutil.pack(JoinGroupByAdbFingerprintMessage, message))
        } catch (err: any) {
            log.error('Unable to lookup user by ADB fingerprint "%s": %s', message.fingerprint, err?.message)
        }
    })
    on(JoinGroupByVncAuthResponseMessage, async (ctx, message) => {
        try {
            const user = await dbapi.lookupUserByVncAuthResponse(message.response, message.serial)
            if (user) {
                if (!await DeviceModel.canAccessDevice(user.email, message.serial)) return
                ctx.sendToDevice(wireutil.envelope(
                    new wire.AutoGroupMessage(
                        new wire.OwnerMessage(user.email, user.name, user.group),
                        message.response)))
                return
            }
            sendToApp(wireutil.pack(JoinGroupByVncAuthResponseMessage, message))
        } catch (err: any) {
            log.error('Unable to lookup user by VNC auth response "%s": %s', message.response, err?.message)
        }
    })
    on(ConnectStartedMessage, async (ctx, message) => {
        await dbapi.setDeviceConnectUrl(message.serial, message.url)
        sendToApp(ctx.data)
    })
    on(ConnectStoppedMessage, async (ctx, message) => {
        await dbapi.unsetDeviceConnectUrl(message.serial)
        sendToApp(ctx.data)
    })
    on(JoinGroupMessage, async (ctx, message) => {
        await Promise.all([ // @ts-ignore
            dbapi.setDeviceState(message.serial, message),
            dbapi.sendEvent(`device_${message.usage || 'use'}`
                , {}
                , {deviceSerial: message.serial, userEmail: message.owner!.email, groupId: message.owner!.group}
                , Date.now()
            )
        ])
        sendToApp(ctx.data)
    })
    on(LeaveGroupMessage, async (ctx, message) => {
        await Promise.all([
            dbapi.setDeviceState(message.serial, {owner: null, usage: null, timeout: 0}, message.owner),
            dbapi.sendEvent('device_leave'
                , {}
                , {deviceSerial: message.serial, userEmail: message.owner!.email, groupId: message.owner!.group}
                , Date.now()
            )
        ])
        sendToApp(ctx.data)
    })
    on(DeviceGetIsInOrigin, async (ctx, message) => {
        const device = await DeviceModel.loadDeviceBySerial(message.serial)
        const isInOrigin = device ? device.group.id === device.group.origin : false
        ctx.sendToDevice(ctx.reply.okay('success', {isInOrigin}))
    })
    on(DeviceIdentityMessage, async (ctx, message) => {
        await dbapi.saveDeviceIdentity(message.serial, message)
        sendToApp(ctx.data)
    })
    on(AirplaneModeEvent, (ctx, message) => {
        dbapi.setDeviceAirplaneMode(message.serial, message.enabled)
        sendToApp(ctx.data)
    })
    on(BatteryEvent, (ctx, message) => {
        dbapi.setDeviceBattery(message.serial, message)
        sendToApp(ctx.data)
    })
    on(DeviceBrowserMessage, (ctx, message) => {
        dbapi.setDeviceBrowser(message.serial, message)
        sendToApp(ctx.data)
    })
    on(ConnectivityEvent, (ctx, message) => {
        dbapi.setDeviceConnectivity(message.serial, message)
        sendToApp(ctx.data)
    })
    on(PhoneStateEvent, (ctx, message) => {
        dbapi.setDevicePhoneState(message.serial, message)
        sendToApp(ctx.data)
    })
    on(RotationEvent, (ctx, message) => {
        dbapi.setDeviceRotation(message)
        sendToApp(ctx.data)
    })
    on(CapabilitiesMessage, (ctx, message) => {
        dbapi.setDeviceCapabilities(message)
        sendToApp(ctx.data)
    })
    on(UpdateIosDevice, (ctx, message) => {
        dbapi.updateIosDevice(message)
    })
    on(SdkIosVersion, (ctx, message) => {
        dbapi.setDeviceIosVersion(message)
    })
    on(SizeIosDevice, (ctx, message) => {
        dbapi.sizeIosDevice(message.id, message.height, message.width, message.scale, message.url)
        sendToApp(ctx.data)
    })
    on(DeviceTypeMessage, (ctx, message) => {
        dbapi.setDeviceType(message.serial, message.type)
    })
    on(GetServicesAvailabilityMessage, (ctx, message) => {
        dbapi.setDeviceServicesAvailability(message.serial, message)
        sendToApp(ctx.data)
    })
    on(GetPresentDevices, async (ctx) => {
        const devices = await DeviceModel.loadPresentDevices()
            .then(devices => devices.map(d => d.serial))
        ctx.sendToDevice(ctx.reply.okay('success', {devices}))
    })
    on(GetDeadDevices, async (ctx, message) => {
        const deadDevices = await DeviceModel.getDeadDevice(message.time)
        ctx.sendToDevice(ctx.reply.okay('success', {deadDevices}))
    })
    on(DeleteDevice, async (ctx, message) => {
        await DeviceModel.deleteDevice(message.serial)
    })

    // Dispatch one already-decoded device Envelope to the matching handler with
    // a context bound to the sending device. Types nobody consumes are
    // forwarded to the app side verbatim.
    const dispatchDeviceMessage = (senderId: Buffer, envelope: Buffer, decoded: Envelope) => {
        const typeUrl = decoded.message?.typeUrl
        if (!typeUrl) {
            return
        }
        // reply is a lazy getter: most handlers never call it, so allocation is
        // deferred to first access. defineProperty caches the result inline.
        const ctx: DeviceContext = {
            channel: decoded.channel,
            ...parseDeviceKey(senderId),
            sendToDevice: (out) => sendToDevice(senderId, out),
            data: envelope,
            get reply() {
                const r = makeReply(decoded.channel)
                Object.defineProperty(this, 'reply', {value: r, writable: false})
                return r
            },
        }
        const entry = handlers.get(typeUrl)
        if (!entry) {
            // Unknown/unconsumed type: forward to the app side as-is.
            sendToApp(envelope)
            return
        }
        const message = Any.unpack(decoded.message!, entry.type)
        Promise.resolve(entry.handle(ctx, message)).catch((err: any) =>
            log.error('Handler for %s failed: %s', entry.type.typeName, err?.message || err))
    }

    const HEARTBEAT_URL = Any.typeNameToUrl(DeviceHeartbeatMessage.typeName)

    // Inbound from devices (ROUTER): routing decisions in ProcessorRouting.
    //   via 'dealer'  -> reply headed up to the proxy, forward as-is;
    //   via 'consume' -> device event, decode + dispatch locally.
    deviceRouter.on('frames', (frames: Buffer[]) => {
        try {
            for (const send of routing.routeFromDevice(frames)) {
                if (send.via === 'dealer') {
                    proxyDealer.send(send.frames).catch((err: any) =>
                        log.warn('Reply to app failed: %s', err?.message))
                }
                else if (send.via === 'consume' && send.sender) {
                    consumeDeviceEvent(send.sender, send.frames[0])
                }
            }
        }
        catch (err: any) {
            log.error('Device routing error: %s', err?.message || err)
        }
    })

    // Handle a device event ([E] body): bump presence from the routing
    // identity, then dispatch by message type.
    const consumeDeviceEvent = (senderId: Buffer, envelope: Buffer) => {
        // The processor consumes some types (dbapi) and forwards the rest to
        // the app side. Decode once and reuse for the presence peek and the
        // dispatch below.
        const decoded = Envelope.fromBinary(envelope)
        const typeUrl = decoded.message?.typeUrl

        if (decoded.silentEvent) {
            const {providerName, serial} = parseDeviceKey(senderId)
            silentDevices.consume(providerName, serial, decoded, bytes => sendToDevice(senderId, bytes))
            return
        }

        if (typeUrl === HEARTBEAT_URL) {
            const key = senderId.toString()
            const now = Date.now()
            if (!presence.heartbeat(key, performance.now(), now)) return
            copies?.observe(key, now)
            announce(key, false)
            if (routing.takeInvalidation(key)) catalog.online(key, now)
            return
        }

        // Dispatch with a context bound to THIS sender so concurrent devices
        // never cross-address each other's replies.
        dispatchDeviceMessage(senderId, envelope, decoded)
    }

    // Inbound from the proxy (DEALER): [kind, ...] — device-directed commands.
    proxyDealer.on('frames', (frames: Buffer[]) => {
        try {
            for (const send of routing.routeFromProxy(frames)) {
                if (send.via === 'router' && send.target) {
                    deviceRouter.send([send.target, ...send.frames]).catch((err: any) =>
                        log.warn('Undeliverable to %s: %s', send.target!.toString(), err?.message))
                }
                else if (send.via === 'sync') void synchronize()
                else if (send.via === 'lookup') {
                    probes.get(send.frames[1].toString())?.(send.frames[2].toString() === '1')
                }
                else if (send.via === 'forget') {
                    const key = send.frames[1].toString()
                    const {providerName, serial} = parseDeviceKey(send.frames[1])
                    introducing.delete(key)
                    presence.forget(providerName, serial)
                    silentDevices.forget(key)
                    catalog.cancel(key)
                    copies?.remove(key)
                    routing.forget(key)
                }
            }
        }
        catch (err: any) {
            log.error('Proxy routing error: %s', err?.message || err)
        }
    })

    void synchronize()
    proxyDealer.on('reconnect', synchronize)
    proxyDealer.watchReconnect({includeInitial: true})

    const shutdown = () => {
        if (stopped) return
        stopped = true
        unobserve?.()
        clearTimeout(retrySync)
        copies?.close()
        catalog.close()
        for (const finish of probes.values()) finish()
        silentDevices.close()
        presence.stop()
        routing.clear()
        introducing.clear()
        ;[deviceRouter, proxyDealer].forEach((sock) => {
            try {
                sock.close()
            }
            catch (err: any) {
                log.error('Error while closing socket "%s"', err?.message)
            }
        })
    }

    const unobserve = lifecycle.observe(shutdown)

    // Returned so callers/tests can drive teardown explicitly (mirrors the proxy
    // unit). Leaking a processor leaks its presence TTL timers, which keep firing
    // absent reaps long after the caller is done with it.
    return {deviceRouter, proxyDealer, presence, routing, shutdown}
})
