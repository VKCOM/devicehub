//
// Presence tracking for the processor, on top of TTLSet.
//
// The uniqueness KEY is the deviceKey (providerName + serial): device serials
// are not globally unique (emulators share e.g. "emulator-5554"), so tracking
// by bare serial would collapse two distinct devices behind different
// providers. The emitted events, however, carry the bare serial to match the
// existing wire payload (DevicePresentMessage/DeviceAbsentMessage take
// {serial}). So the tracker remembers deviceKey -> serial and reports the right
// serial on timeout.
//
import {EventEmitter} from 'events'
import TTLSet from '../../util/ttlset.js'
import {deviceKey} from '../../wire/frame.js'

export interface PresenceEvent {
    serial: string
    providerName: string
    seen?: number
    instance?: string
}

export interface PresenceTracker {
    on(event: 'present' | 'absent', listener: (e: PresenceEvent) => void): this
}

export class PresenceTracker extends EventEmitter {
    private ttlset: TTLSet
    // deviceKey -> {serial, providerName}, so a timeout drop can report them.
    private meta = new Map<string, PresenceEvent>()

    constructor(ttlMs: number, now?: () => number) {
        super()
        this.ttlset = new TTLSet(ttlMs, now)

        this.ttlset.on('insert', (key: string) => {
            const e = this.meta.get(key)
            if (e) {
                this.emit('present', e)
            }
        })

        this.ttlset.on('drop', (key: string) => {
            const e = this.meta.get(key)
            this.meta.delete(key)
            if (e) {
                this.emit('absent', e)
            }
        })
    }

    // Record a heartbeat for a device. Emits 'present' the first time (unless
    // silent, e.g. during initial state load).
    bump(providerName: string, serial: string, time: number, opts?: {silent?: boolean}) {
        const key = deviceKey(providerName, serial)
        if (!this.meta.has(key)) this.meta.set(key, {serial, providerName})
        this.ttlset.bump(key, time, opts?.silent ? TTLSet.SILENT : 0)
    }

    has(key: string) {
        return this.meta.has(key)
    }

    // A heartbeat already carries the exact key as its ROUTER identity.
    // Split it once per lifetime, not on every renewal.
    heartbeat(key: string, time: number, seen = Date.now()) {
        const current = this.meta.get(key)
        if (!current) {
            const separator = key.indexOf('\0')
            if (separator < 0 || separator === key.length - 1) return false
            this.meta.set(key, {providerName: key.slice(0, separator), serial: key.slice(separator + 1), seen})
        }
        else current.seen = seen
        this.ttlset.bump(key, time, TTLSet.SILENT)
        return true
    }

    // A device introduction: drop any stale entry silently, then bump so a
    // fresh 'present' is emitted (mirrors the reaper introduction flow).
    introduce(providerName: string, serial: string, time: number, instance?: string) {
        const key = deviceKey(providerName, serial)
        this.ttlset.drop(key, TTLSet.SILENT)
        this.meta.set(key, instance ? {providerName, serial, instance} : {providerName, serial})
        this.bump(providerName, serial, time)
    }

    accepts(key: string, instance?: string) {
        const current = this.meta.get(key)?.instance
        return !current || current === instance
    }

    // Drop a device silently (e.g. an explicit absent from the device).
    forget(providerName: string, serial: string) {
        const key = deviceKey(providerName, serial)
        const seen = this.meta.get(key)?.seen
        this.meta.delete(key)
        this.ttlset.drop(key, TTLSet.SILENT)
        return seen
    }

    stop() {
        this.ttlset.stop()
        this.meta.clear()
        this.removeAllListeners()
    }
}
