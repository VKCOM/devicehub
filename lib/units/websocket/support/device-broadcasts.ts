import type {ClientDispatcher} from './clientDispatcher.js'

// Authorize device broadcasts once per batch on each gateway. A user may have
// several tabs. The same query supplies visibility for all of them.
export interface DeviceAudience {
    devices: Map<string, {current?: string; origin?: string; owner?: string; sessionId?: string; present?: boolean}>
    viewers: Map<string, {admin: boolean; groups: Set<string>}>
}

interface Broadcast {
    type: string
    channel: string
    message: any
    serial: string
}

export class DeviceBroadcasts {
    private pending: Broadcast[] = []
    private running = false
    private resync = false

    constructor(
        private load: (serials: string[]) => Promise<DeviceAudience>,
        private deliver: (event: Broadcast, audience: DeviceAudience) => void,
        private failed: (error: unknown) => void,
        private recover: () => void
    ) {}

    dispatch(type: string, channel: string, message: any) {
        const serial = type === 'SizeIosDevice' ? message.id : message.serial ?? message.device?.serial
        if (!serial) return
        if (this.pending.length >= 4096) {
            this.resync = true
            return
        }
        this.pending.push({type, channel, message, serial})
        if (!this.running) {
            this.running = true
            setTimeout(() => void this.flush(), 20)
        }
    }

    private async flush() {
        const batch = this.pending
        this.pending = []
        try {
            const audience = await this.load([...new Set(batch.map(event => event.serial))])
            if (this.resync) {
                this.recover()
                this.resync = false
            }
            for (const event of batch) this.deliver(event, audience)
        }
        catch (err) {
            this.resync = true
            this.failed(err)
        }
        finally {
            if (this.pending.length || this.resync) setTimeout(() => void this.flush(), this.resync ? 500 : 20)
            else this.running = false
        }
    }
}

export function canViewGroup(viewer: {admin: boolean; groups: Set<string>} | undefined, group?: string) {
    return !!viewer && (viewer.admin || (!!group && viewer.groups.has(group)))
}

export function deliverDeviceBroadcast(
    {type, channel, message, serial}: Broadcast, audience: DeviceAudience,
    hub: ClientDispatcher, socketEmails: ReadonlyMap<string, string>
) {
    const placement = audience.devices.get(serial)
    if (type === 'DeviceAbsentMessage' && (placement?.present || placement?.owner)) return
    if (type === 'DevicePresentMessage' && placement?.present === false) return
    const canSee = (id: string, group?: string) => canViewGroup(audience.viewers.get(socketEmails.get(id) ?? ''), group)
    const visible = (id: string) => !!placement && canSee(id, placement.current)
    if (type === 'CatalogPlacement') {
        hub.dispatch('DeviceAccessLost', channel, serial, id => !visible(id) && canSee(id, message.current))
        hub.dispatch('DeviceAccessUpdated', channel, serial, visible)
        hub.dispatch('DeviceSettingsRemoved', channel, serial,
            id => canSee(id, message.origin) && !(placement && canSee(id, placement.origin)))
        hub.dispatch('DeviceSettingsChanged', channel, serial, id => !!placement && canSee(id, placement.origin))
        return
    }
    if (type === 'JoinGroupMessage' && (!message.owner || placement?.owner !== message.owner.email ||
        placement?.sessionId !== message.owner.sessionId)) return
    if (type === 'LeaveGroupMessage' && placement?.owner) return
    hub.dispatch(type, channel, message, visible)
}
