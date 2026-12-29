import {once} from 'node:events'
import {connect, createServer, type AddressInfo, type Socket} from 'node:net'
import {describe, expect, it, vi} from 'vitest'
import {shareDeadlines} from '../../../../lib/units/processor/deadlines.js'
import {deviceKey} from '../../../../lib/wire/frame.js'

// 127.0.0.2 is a peer inside the Linux loopback network.
describe.skipIf(process.platform !== 'linux')('private deadline channel', () => {
    const host = '127.0.0.1', peer = '127.0.0.2'
    const key = deviceKey('farm', 'one')

    async function start() {
        const remote = createServer()
        remote.listen(0, peer)
        await once(remote, 'listening')
        const port = (remote.address() as AddressInfo).port
        const outbound = once(remote, 'connection')
        const listener = {observed: vi.fn(), expired: vi.fn()}
        const replica = await shareDeadlines([host + ':' + port, peer + ':' + port], 1000, listener)
        const [receiver] = await outbound as [Socket]
        const sender = connect({host, port, localAddress: peer})
        await once(sender, 'connect')
        const close = () => {
            sender.destroy()
            receiver.destroy()
            replica.close()
            remote.close()
        }
        return {listener, replica, receiver, sender, close}
    }

    it('uses remaining time after a partial snapshot and spares a locally adopted key', async () => {
        const {sender, replica, listener, close} = await start()
        try {
            const other = deviceKey('farm', 'two')
            const seen = Date.now() - 900
            sender.write(JSON.stringify([1, [[key, seen], [other, seen]]]) + '\n')
            const [ack] = await once(sender, 'data')
            expect(ack.toString()).toBe('1\n')
            replica.observe(other, Date.now())
            sender.destroy()
            await vi.waitFor(() => expect(listener.expired).toHaveBeenCalledWith(key, seen), {timeout: 800})
            expect(listener.expired).toHaveBeenCalledOnce()
        }
        finally { close() }
    })

    it.each(['lost batch', 'lost ack', 'after ack'])('keeps the last received observation on loss: %s', async mode => {
        const {sender, listener, close} = await start()
        try {
            const original = Date.now() - 950
            const newer = original + 170
            sender.write(JSON.stringify([1, [[key, original]]]) + '\n')
            await once(sender, 'data')
            sender.write('[2,[]]\n')
            await once(sender, 'data')
            if (mode === 'lost batch') sender.end('[3,[[')
            else {
                sender.write(JSON.stringify([3, [[key, newer]]]) + '\n')
                if (mode === 'after ack') expect((await once(sender, 'data'))[0].toString()).toBe('3\n')
                sender.end()
            }
            const seen = mode === 'lost batch' ? original : newer
            await vi.waitFor(() => expect(listener.expired).toHaveBeenCalledWith(key, seen), {timeout: 850})
            expect(Date.now()).toBeGreaterThanOrEqual(seen + 999)
            expect(listener.expired).toHaveBeenCalledOnce()
        }
        finally { close() }
    })

    it('coalesces updates while blocked and rejects the wrong ACK', async () => {
        const {receiver, replica, close} = await start()
        try {
            const [first] = await once(receiver, 'data')
            expect(JSON.parse(first.toString())).toEqual([1, []])
            const now = Date.now()
            for (let i = 0; i < 10000; i++) replica.observe(key, now + i)
            receiver.write('1\n')
            const [batch] = await once(receiver, 'data')
            expect(JSON.parse(batch.toString())).toEqual([2, [[key, now + 9999]]])
            receiver.write('1\n')
            await once(receiver, 'end')
        }
        finally { close() }
    })
})
