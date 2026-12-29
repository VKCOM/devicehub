import {EventEmitter} from 'node:events'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {DeviceTransport} from '../../../lib/wire/device-transport.js'
import {encodeDeviceFrame} from '../../../lib/wire/frame.js'
import type {DealerSocket} from '../../../lib/util/zmqsocket.js'
import {Any} from '../../../lib/wire/google/protobuf/any.js'
import {DeviceIntroductionMessage, DeviceRegisteredMessage, DevicePresentMessage, DeviceAbsentMessage,
    DeviceStatus, Envelope} from '../../../lib/wire/wire.js'
import wireutil from '../../../lib/wire/util.js'

const setup = () => {
    vi.useFakeTimers()
    const sent: Envelope[] = []
    const dealer = Object.assign(new EventEmitter(), {
        async send(frames: Buffer[]) { sent.push(Envelope.fromBinary(frames.at(-1)!)) },
        async flush() {},
        async close() {}
    })
    const worker = new DeviceTransport(dealer as unknown as DealerSocket)
    const ready = worker.register(DeviceIntroductionMessage, {serial: 's', status: DeviceStatus.ONLINE})
    const ack = (id: string) => dealer.emit('frames', encodeDeviceFrame('p', 's',
        Buffer.from(wireutil.pack(DeviceRegisteredMessage, {serial: 's'}, id))))
    return {sent, worker, ready, ack}
}

afterEach(() => vi.useRealTimers())

describe('worker registration', () => {
    it('ignores a late ACK, resumes without another introduction and sends one explicit disconnect', async () => {
        const {worker, ready, sent, ack} = setup()
        const id = sent[0].channel!
        ack('older-instance')
        worker.reconnect()
        expect(sent).toHaveLength(1)
        ack(id)
        await ready
        worker.reconnect()
        await worker.close()
        await worker.close()
        expect(sent.map(e => e.channel)).toEqual([id, id, id])
        expect(Any.contains(sent[1].message!, DevicePresentMessage)).toBe(true)
        expect(Any.contains(sent[2].message!, DeviceAbsentMessage)).toBe(true)
        expect(vi.getTimerCount()).toBe(0)
    })

    it('fails registration on timeout and does not withdraw an unrelated worker', async () => {
        const {worker, ready, sent} = setup()
        const failed = expect(ready).rejects.toThrow('timed out')
        await vi.advanceTimersByTimeAsync(15000)
        await failed
        await worker.close()
        expect(sent).toHaveLength(1)
        expect(vi.getTimerCount()).toBe(0)
    })
})
