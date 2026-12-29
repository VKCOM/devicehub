import logger from '../../util/logger.js'
import lifecycle from '../../util/lifecycle.js'
import {RouterSocket} from '../../util/zmqsocket.js'
import {KIND} from '../../wire/frame.js'
import {ProxyRouting, type Send} from './routing.js'
import {RouteTable} from './routes.js'

interface Options {
    name?: string
    endpoints: {router: string}
}

export default async (options: Options) => {
    const log = logger.createLogger('proxy')
    if (options.name) logger.setGlobalIdentifier(options.name)
    const router = new RouterSocket()
    const send = (sends: Send[]) => {
        for (const {target, frames, binding} of sends) {
            router.send([target, ...frames]).catch((err: any) => {
                if (err.code === 'EHOSTUNREACH') {
                    if (frames[0].toString() === KIND.BROADCAST) routing.unregisterBroadcastReceiver(target)
                    else if (binding) routes.withdraw(target, binding.key, binding.token)
                }
                log.warn('Undeliverable to %s: %s', target.toString(), err?.message)
            })
        }
    }
    const routes = new RouteTable()
    const routing = new ProxyRouting(routes)
    // The app DEALER can reconnect before the processor's route snapshot.
    // Hold only commands that have never been handed to a processor. A new
    // registration must not inherit traffic for a previous worker.
    const startup = new Map<string, Buffer[][]>()
    let queued = 0
    let bytes = 0
    const until = performance.now() + 1000
    let cleanup: NodeJS.Timeout | undefined
    const hold = (key: string, frames: Buffer[]) => {
        if (queued >= 1024) return
        const remaining = until - performance.now()
        if (remaining <= 0) return
        const size = frames.reduce((sum, frame) => sum + frame.length, 0)
        if (bytes + size > 4 * 1024 * 1024) return
        const commands = startup.get(key) ?? []
        commands.push(frames)
        startup.set(key, commands)
        queued++
        bytes += size
        cleanup ??= setTimeout(() => startup.clear(), Math.ceil(remaining)).unref()
    }
    // Cold lookups only. Probe the ROUTER pipe, never the worker. A full send
    // queue is inconclusive and must not be reported as a missing route.
    const lookup = async ([sender, kind, keyFrame]: Buffer[]) => {
        const key = keyFrame.toString()
        const route = routes.get(key)
        if (route) {
            try { await router.send([route.path.id, kind]) }
            catch (error: any) {
                if (error.code !== 'EHOSTUNREACH') return
                routes.withdraw(route.path.id, key, route.token)
            }
        }
        send([{target: sender, frames: [kind, keyFrame, Buffer.from(routes.has(key) ? '1' : '0')]}])
    }
    router.on('frames', (frames: Buffer[]) => {
        try {
            if (frames.length === 3 && frames[1].toString() === KIND.LOOKUP) return void lookup(frames)
            send(routing.route(frames, hold))
            if (startup.size && frames.length === 5) {
                const kind = frames[1].toString()
                if (kind !== KIND.RESTORE && kind !== KIND.ANNOUNCE) return
                const key = frames[2].toString()
                const commands = startup.get(key)
                if (!commands) return
                startup.delete(key)
                if (kind === KIND.RESTORE && performance.now() < until && routes.has(key)) {
                    for (const command of commands) send(routing.route(command))
                }
            }
        }
        catch (err: any) {
            log.error('Routing error: %s', err?.message)
        }
    })

    await router.bind(options.endpoints.router)
    log.info('proxy ROUTER listening on %s', options.endpoints.router)
    const unobserve = lifecycle.observe(() => router.close())
    router.once('close', () => {
        unobserve?.()
        clearTimeout(cleanup)
        startup.clear()
        routes.close()
    })
    return {router, routing, routes}
}
