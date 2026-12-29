import {once} from 'node:events'
import {connect, createServer, isIPv4, type Socket} from 'node:net'
import {networkInterfaces} from 'node:os'

type Observation = [key: string, seen: number]
type Copy = {seen: number; due: number; connection: symbol}
interface Listener {
    observed(key: string): void
    expired(key: string, seen: number): void
}

const batchSize = 512
const timeout = 3000

// One outbound stream to the next endpoint, one inbound from the previous.
// This optional channel belongs on a private, trusted network. It cannot
// withdraw someone else's routes or issue device commands.
export async function shareDeadlines(addresses: string[], ttl: number, listener: Listener) {
    const local = new Set(Object.values(networkInterfaces()).flat().map(i => i?.address))
    const endpoints = addresses.map(address => {
        const [host, port, extra] = address.split(':')
        if (!isIPv4(host) || extra !== undefined || !/^\d+$/.test(port) || +port < 1 || +port > 65535) {
            throw Error('Invalid presence endpoint ' + address)
        }
        return {host, port: +port}
    })
    const hosts = endpoints.map(e => e.host)
    const self = hosts.filter(ip => local.has(ip))
    if (hosts.length < 2 || self.length !== 1 || new Set(hosts).size !== hosts.length) {
        throw Error('Expected one local presence endpoint and distinct peers')
    }
    const index = hosts.indexOf(self[0])
    const {host, port} = endpoints[index]
    const next = endpoints[(index + 1) % hosts.length]
    const previous = hosts[(index + hosts.length - 1) % hosts.length]
    const live = new Map<string, number>()
    const copies = new Map<string, Copy>()
    let stopped = false
    let incoming: Socket | undefined
    let timer: NodeJS.Timeout | undefined

    // Sort once on loss or snapshot completion, never on renewal. A replay
    // may replace a copy while this list drains. Compare object identity.
    function scheduleOrphans(connected?: symbol) {
        clearTimeout(timer)
        const orphans: Array<[string, Copy]> = []
        for (const pair of copies) if (pair[1].connection !== connected) orphans.push(pair)
        orphans.sort((a, b) => b[1].due - a[1].due)
        function expire() {
            while (orphans.length) {
                const [key, copy] = orphans[orphans.length - 1]
                const delay = copy.due - performance.now()
                if (delay > 0) {
                    timer = setTimeout(expire, Math.ceil(delay))
                    timer.unref()
                    return
                }
                orphans.pop()
                if (copies.get(key) !== copy) continue
                copies.delete(key)
                if (!live.has(key)) listener.expired(key, copy.seen)
            }
        }
        expire()
    }

    const server = createServer(socket => {
        if (socket.remoteAddress !== previous || stopped) return socket.destroy()
        incoming?.destroy()
        incoming = socket
        const connection = Symbol()
        let tail = ''
        let sequence = 0
        let complete = false
        socket.setKeepAlive(true, timeout)
        socket.setTimeout(timeout)
        socket.on('timeout', () => socket.destroy())
        socket.on('error', () => socket.destroy())
        socket.on('close', () => {
            if (incoming !== socket) return
            incoming = undefined
            if (!stopped) scheduleOrphans()
        })
        socket.setEncoding('utf8')
        socket.on('data', chunk => {
            if (incoming !== socket || stopped) return
            tail += chunk
            if (tail.length > 1024 * 1024) return socket.destroy()
            if (!tail.endsWith('\n')) return
            try {
                // Stop-and-wait: a second batch cannot precede our ACK.
                const [id, rows] = JSON.parse(tail)
                tail = ''
                if (id !== ++sequence || !Array.isArray(rows) || rows.length > batchSize) return socket.destroy()
                const wall = Date.now()
                const mono = performance.now()
                for (const row of rows) {
                    if (!Array.isArray(row) || row.length !== 2) return socket.destroy()
                    const [key, seen] = row
                    if (typeof key !== 'string' || key.length > 255 || !key.includes('\0') ||
                        !Number.isSafeInteger(seen) || seen < 0) return socket.destroy()
                    const old = copies.get(key)
                    if (seen === 0) {
                        copies.delete(key)
                        continue
                    }
                    if (live.has(key) || (old && seen < old.seen)) continue
                    if (!old || old.connection !== connection) listener.observed(key)
                    const due = old && old.seen === seen ? old.due : mono + Math.max(0, ttl - Math.max(0, wall - seen))
                    copies.set(key, {connection, seen, due})
                }
                if (!rows.length) {
                    if (complete) return socket.destroy()
                    complete = true
                    socket.setTimeout(0)
                    scheduleOrphans(connection)
                }
                socket.write(String(id) + '\n')
            }
            catch { socket.destroy() }
        })
    })
    server.listen(port, host)
    await once(server, 'listening')

    // A marker separates the initial snapshot from concurrent additions.
    // Repeated renewals only replace the timestamp in live.
    const pending = new Set<string | null>()
    let outgoing: Socket
    let retry: NodeJS.Timeout | undefined
    let batch: NodeJS.Timeout | undefined
    let sequence = 0
    let expected = ''
    function flush() {
        batch = undefined
        if (stopped || expected || !pending.size || outgoing.destroyed || outgoing.connecting) return
        const rows: Observation[] = []
        for (const key of pending) {
            if (key === null) {
                if (!rows.length) pending.delete(null)
                break
            }
            pending.delete(key)
            rows.push([key, live.get(key) ?? 0])
            if (rows.length === batchSize) break
        }
        expected = String(++sequence) + '\n'
        outgoing.setTimeout(timeout)
        outgoing.write(JSON.stringify([sequence, rows]) + '\n')
    }
    function dial() {
        const socket = outgoing = connect({...next, localAddress: host, keepAlive: true, keepAliveInitialDelay: timeout})
        socket.setTimeout(timeout)
        socket.on('timeout', () => socket.destroy())
        socket.on('error', () => socket.destroy())
        socket.on('connect', () => {
            if (stopped) return
            sequence = 0
            expected = ''
            for (const key of live.keys()) pending.add(key)
            pending.add(null)
            flush()
        })
        socket.on('data', chunk => {
            if (!expected.startsWith(chunk.toString('utf8'))) return socket.destroy()
            expected = expected.slice(chunk.length)
            if (expected) return
            socket.setTimeout(0)
            flush()
        })
        socket.on('close', () => {
            pending.clear()
            clearTimeout(batch)
            batch = undefined
            if (!stopped) retry = setTimeout(dial, 1000)
        })
    }
    function update(key: string) {
        if (outgoing.destroyed || outgoing.connecting) return
        pending.add(key)
        if (!expected) batch ??= setTimeout(flush, 25)
    }
    dial()
    return {
        observe(key: string, time: number) {
            copies.delete(key)
            live.set(key, time)
            update(key)
        },
        remove(key: string) {
            if (live.delete(key)) update(key)
        },
        close() {
            if (stopped) return
            stopped = true
            clearTimeout(timer)
            clearTimeout(retry)
            clearTimeout(batch)
            server.close()
            incoming?.destroy()
            outgoing.destroy()
            pending.clear()
            copies.clear()
            live.clear()
        }
    }
}
