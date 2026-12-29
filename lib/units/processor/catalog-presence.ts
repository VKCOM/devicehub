import {deviceKey} from '../../wire/frame.js'
import {DeviceAbsentMessage, DevicePresentMessage} from '../../wire/wire.js'
import wireutil from '../../wire/util.js'

interface StoredDevice {serial: string; provider?: {name?: string}}
interface WriteResult {matchedCount?: number}
export interface PresenceStore {
    before(cutoff: Date): Promise<StoredDevice[]>
    set(serial: string, provider: string, present: boolean, time: number, cutoff: Date | undefined, current: () => boolean): Promise<WriteResult>
}

type Change = {key: string; present: boolean; time: number; cutoff?: Date; recover?: boolean}

// At most one outstanding write and one desired state per device key. Heartbeats
// never visit this queue. On a transient DB error retry only the latest state.
export class CatalogPresence {
    private pending = new Map<string, Change>()
    private writing = new Set<string>()
    private ready = new Set<string>()
    private recovery = new Set<string>()
    private recovering = 0
    // Do not fan a large startup sweep or one lost peer into thousands of
    // simultaneous Mongo operations. Leave pool capacity for interactive work.
    private static readonly concurrency = 16
    private retry = new Set<string>()
    private retryTimer?: NodeJS.Timeout
    private sweepTimer?: NodeJS.Timeout
    private sweep?: Set<string>
    private stopped = false

    constructor(private store: PresenceStore, private hasRoute: (key: string) => boolean,
        private publish: (body: Buffer) => void, private failed: (err: unknown) => void,
        private invalidate?: (key: string) => void,
        private lookup?: (key: string) => Promise<boolean | undefined>,
        private settled?: (key: string) => void) {}

    // Only rows that predate this startup and were not observed by any
    // processor during recovery are eligible for cleanup.
    async start(timeout: number) {
        this.sweepTimer = undefined
        const cutoff = new Date()
        const touched = this.sweep = new Set<string>()
        try {
            const rows = await this.store.before(cutoff)
            if (this.stopped) return
            const candidates = new Set<string>()
            for (const row of rows) {
                const key = deviceKey(row.provider?.name ?? '', row.serial)
                if (!touched.has(key) && !this.hasRoute(key)) candidates.add(key)
            }
            this.sweep = candidates.size ? candidates : undefined
            if (candidates.size) {
                this.sweepTimer = setTimeout(() => {
                    this.sweepTimer = undefined
                    this.sweep = undefined
                    for (const key of candidates) {
                        if (!this.hasRoute(key)) this.queue({key, present: false, time: Date.now(), cutoff, recover: true})
                    }
                }, timeout)
                this.sweepTimer.unref()
            }
        }
        catch (err) {
            this.sweep = undefined
            if (this.stopped) return
            this.failed(err)
            this.sweepTimer = setTimeout(() => void this.start(timeout), 1000)
            this.sweepTimer.unref()
        }
    }

    private cancelSweep(key: string) {
        if (!this.sweep) return
        if (this.sweepTimer) this.sweep.delete(key)
        else this.sweep.add(key)
    }

    cancel(key: string) {
        this.cancelSweep(key)
        this.pending.delete(key)
        this.ready.delete(key)
        this.recovery.delete(key)
        this.retry.delete(key)
    }

    online(key: string, time = Date.now()) {
        this.cancelSweep(key)
        this.queue({key, present: true, time})
    }

    offline(key: string, time = Date.now(), cutoff?: Date, recover = false) {
        this.cancelSweep(key)
        this.queue({key, present: false, time, cutoff, recover})
    }

    private queue(change: Change) {
        if (this.stopped) return
        const {key} = change
        this.pending.set(key, change)
        this.retry.delete(key)
        this.ready.delete(key)
        this.recovery.delete(key)
        if (this.writing.has(key)) return
        this.schedule(key)
        this.drain()
    }

    private schedule(key: string) {
        if (this.lookup && this.pending.get(key)?.recover) this.recovery.add(key)
        else this.ready.add(key)
    }

    private drain() {
        // An unavailable gateway must not occupy every writer with lookups.
        while (this.writing.size < CatalogPresence.concurrency) {
            const recovery = !this.ready.size
            if (recovery && (!this.recovery.size || this.recovering >= CatalogPresence.concurrency / 2)) return
            const queue = recovery ? this.recovery : this.ready
            const key = queue.values().next().value!
            queue.delete(key)
            if (recovery) this.recovering++
            void this.flush(key, recovery)
        }
    }

    private async flush(key: string, recovery: boolean) {
        this.writing.add(key)
        try {
            while (!this.stopped) {
                const change = this.pending.get(key)
                if (!change) break
                const {present, time, cutoff} = change
                if (this.hasRoute(key) !== present) {
                    this.pending.delete(key)
                    continue
                }
                if (change.recover && this.lookup) {
                    const routed = await this.lookup(key)
                    if (this.stopped || this.pending.get(key) !== change) continue
                    if (routed === undefined) {
                        this.defer(key)
                        break
                    }
                    if (routed) {
                        this.pending.delete(key)
                        continue
                    }
                }
                const separator = key.indexOf('\0')
                const serial = key.slice(separator + 1)
                const result = await this.store.set(serial, key.slice(0, separator), present, time, cutoff,
                    () => !this.stopped && this.pending.get(key) === change && this.hasRoute(key) === present)
                // A cancellation cannot undo an update already sent to Mongo.
                // Even then the current binding needs to hear about its commit.
                if (!present && result.matchedCount && !this.stopped) this.invalidate?.(key)
                if (this.stopped || this.pending.get(key) !== change) continue
                this.pending.delete(key)
                if (!present) this.settled?.(key)
                if (result.matchedCount === 0 || this.hasRoute(key) !== present) continue
                const msg = {serial, presenceChangedAt: time}
                this.publish(Buffer.from(present ? wireutil.pack(DevicePresentMessage, msg) :
                    wireutil.pack(DeviceAbsentMessage, msg)))
            }
        }
        catch (err) {
            if (this.stopped) return
            this.failed(err)
            if (!this.pending.has(key)) return
            this.defer(key)
        }
        finally {
            if (recovery) this.recovering--
            this.writing.delete(key)
            this.drain()
        }
    }

    private defer(key: string) {
        this.retry.add(key)
        this.retryTimer ??= setTimeout(() => {
            this.retryTimer = undefined
            for (const id of this.retry) this.schedule(id)
            this.retry.clear()
            this.drain()
        }, 1000)
        this.retryTimer.unref()
    }

    close() {
        this.stopped = true
        clearTimeout(this.sweepTimer)
        clearTimeout(this.retryTimer)
        this.sweep = undefined
        this.pending.clear()
        this.ready.clear()
        this.recovery.clear()
        this.retry.clear()
        this.writing.clear()
    }
}
