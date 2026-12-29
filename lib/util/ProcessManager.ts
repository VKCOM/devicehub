import logger from './logger.js'
import * as procutil from './procutil.js'
import { ChildProcess } from 'node:child_process'

/**
 * Resource pool for managing reusable resources (e.g., ports)
 */
export class ResourcePool<T> {
    private available: T[]

    constructor(resources: T[]) {
        this.available = [...resources]
    }

    // Allocate resources from the pool
    allocate(count: number): T[] | null {
        if (this.available.length < count) {
            return null
        }
        return this.available.splice(0, count)
    }

    // Return resources back to the pool
    release(resources: T[]): void {
        this.available.push(...resources)
    }

    // Get the number of available resources
    get availableCount(): number {
        return this.available.length
    }
}

export type ProcessState = 'waiting' | 'starting' | 'running'

export interface HealthCheckConfig {
    startupTimeoutMs: number
}

/**
 * Callbacks for process lifecycle events
 */
export interface ProcessCallbacks<TContext = {}, TResources = any> {
    onReady?: (id: string, context: TContext) => void | Promise<void>

    onError?: (id: string, context: TContext, error: Error) => void | Promise<void>

    // Called before process cleanup
    onCleanup?: (id: string, context: TContext) => void | Promise<void>

    /*
     * Called for every IPC message from the child except the 'ready' handshake,
     * for the whole lifetime of the process (not just during startup).
     */
    onMessage?: (id: string, context: TContext, message: unknown) => void | Promise<void>

    /*
     * Whether a process that died on its own is restarted, asked when it is
     * about to be. When false it is left waiting until start() is called.
     * Restarted unconditionally when not given.
     */
    shouldRestart?: (id: string, context: TContext) => boolean | Promise<boolean>

    // Acquire once per resource allocation. Await the disposer before recycling ports.
    prepare?: (id: string, resources: TResources[]) => Promise<() => Promise<void>>

    // Factory function to spawn the actual child process
    spawn: (id: string, context: TContext, resources: TResources[]) => ChildProcess | Promise<ChildProcess>
}

export interface ManagedProcess<TContext, TResources> {
    id: string
    state: ProcessState
    startTime: number
    /* Bumped by every start and stop, so a delayed restart can tell it was overtaken */
    generation: number
    context: TContext
    resources: TResources[]

    // Safe timer - self-clear on process remove or state changes
    timer?: NodeJS.Timeout

    // Currently spawned child, if any. Used to make sure a respawn can never
    // leave the previous child running.
    childProcess?: ChildProcess
    preparation?: Promise<() => Promise<void>>
}

export interface ProcessStats {
    total: number
    waiting: string[]
    starting: string[]
    running: string[]
}

/**
 * Generic process manager that handles process lifecycle, state management, and resource allocation
 */
export class ProcessManager<TContext = any, TResources = any> {
    private log = logger.createLogger('process-manager')
    private processes = new Map<string, ManagedProcess<TContext, TResources>>()

    /* Removed processes whose child is still shutting down */
    private removals = new Map<string, Promise<void>>()
    private callbacks: ProcessCallbacks<TContext, TResources>
    private killTimeout: number
    private healthCheckConfig?: HealthCheckConfig
    private resourcePool?: ResourcePool<TResources>

    constructor(
        callbacks: ProcessCallbacks<TContext, TResources>,
        options: {
            killTimeout: number
            healthCheckConfig?: HealthCheckConfig
            resourcePool?: ResourcePool<TResources>
        }
    ) {
        this.callbacks = callbacks
        this.killTimeout = options.killTimeout
        this.healthCheckConfig = options.healthCheckConfig
        this.resourcePool = options.resourcePool
    }

    // Create a new managed process
    async create(
        id: string,
        context: TContext,
        options: {
            initialState?: ProcessState
            resourceCount?: number
        } = {}
    ) {
        // The device came back while its previous worker is still shutting
        // down: never run two workers for one device at once
        await this.removals.get(id)

        if (this.processes.has(id)) {
            this.log.warn('Process "%s" already exists', id)
            return false
        }

        // Allocate resources if pool is available
        let resources: TResources[] = []
        if (this.resourcePool && options.resourceCount) {
            const allocated = this.resourcePool.allocate(options.resourceCount)
            if (!allocated) {
                // TODO: emit resource allocation error event
                this.log.error(`Failed to allocate ${options.resourceCount} resources for process "${id}"`)
                return null
            }
            resources = allocated
        }

        const process: ManagedProcess<TContext, TResources> = {
            id,
            state: options.initialState || 'waiting',
            startTime: Date.now(),
            generation: 0,
            context,
            resources
        }

        this.processes.set(id, process)
        this.log.info('Created process "%s" with state "%s"', id, process.state)

        return process
    }

    // Start a process (spawn child process)
    async start(id: string, force = false): Promise<boolean> {
        const process = this.processes.get(id)
        if (!process) {
            this.log.error('Process "%s" not found', id)
            return false
        }

        if (!force && process.state === 'running') {
            this.log.warn('Process "%s" is already running', id)
            return true
        }

        // A spawn is already under way. Without this guard two overlapping
        // start() calls each spawn a child, and the first one is leaked: only
        // the last terminate handler is kept, so nothing can ever kill it.
        if (!force && process.state === 'starting') {
            this.log.warn('Process "%s" is already starting', id)
            return true
        }

        if (process.timer) {
            clearTimeout(process.timer)
            process.timer = undefined
        }

        this.log.info('Starting process "%s"', id)
        process.state = 'starting'
        process.startTime = Date.now()
        const generation = ++process.generation

        return new Promise<boolean>(async(resolve) => {
            let childProcess: ChildProcess | null = null
            let isResolved = false

            const resolveOnce = (value: boolean) => {
                if (!isResolved) {
                    isResolved = true
                    resolve(value)
                }
            }

            const cleanup = () => {
                if (childProcess) {
                    childProcess.removeAllListeners('exit')
                    childProcess.removeAllListeners('error')
                    childProcess.removeAllListeners('message')
                }
            }

            const handleError = async (err: any) => {
                this.log.error('Process "%s" error: %s', id, err.message)
                cleanup()

                if (this.callbacks.onError) {
                    await this.callbacks.onError(id, process.context, err)
                }

                // Check if process still exists (might have been removed)
                if (!this.processes.has(id)) {
                    resolveOnce(false)
                    return
                }

                // Handle exit errors with restart logic
                if (err instanceof procutil.ExitError) {
                    this.log.error('Process "%s" died with code %s', id, err.code)
                    const generation = process.generation

                    await new Promise(r => setTimeout(r, 2000))

                    const current = this.processes.get(id)
                    if (!current) {
                        this.log.info('Restart of process "%s" cancelled (process removed)', id)
                        resolveOnce(false)
                        return
                    }

                    // Stopped or started again meanwhile: that caller is in charge now
                    if (current.generation !== generation) {
                        this.log.info('Restart of process "%s" cancelled (stopped or started meanwhile)', id)
                        resolveOnce(false)
                        return
                    }

                    if (this.callbacks.shouldRestart && !await this.callbacks.shouldRestart(id, current.context)) {
                        // Asking may have taken a while: only a process nobody touched meanwhile is ours to park
                        if (this.processes.get(id) === current && current.generation === generation) {
                            this.log.info('Process "%s" is not restarted, waiting to be started', id)
                            this.setState(id, 'waiting')
                        }
                        resolveOnce(false)
                        return
                    }

                    if (this.processes.get(id) !== current || current.generation !== generation) {
                        this.log.info('Restart of process "%s" cancelled (stopped or started meanwhile)', id)
                        resolveOnce(false)
                        return
                    }

                    this.log.info('Restarting process "%s"', id)
                    this.start(id, true).then(resolveOnce)
                    return
                }

                resolveOnce(false)
            }

            const handleReady = async () => {
                const currentProcess = this.processes.get(id)
                if (!currentProcess) {
                    resolveOnce(false)
                    return
                }

                if (currentProcess.timer) {
                    clearTimeout(currentProcess.timer)
                    currentProcess.timer = undefined
                }

                currentProcess.state = 'running'
                this.log.info('Process "%s" is now running', id)

                if (this.callbacks.onReady) {
                    await this.callbacks.onReady(id, currentProcess.context)
                }

                resolveOnce(true)
            }

            try {
                // Never leave a previous child running: whoever spawns last owns
                // the terminate handler, so an unkilled predecessor would keep
                // serving the same device forever.
                const previousChild = process.childProcess
                if (previousChild && previousChild.exitCode === null && !previousChild.killed) {
                    this.log.warn('Process "%s" still has a live child, killing it first', id)
                    // Its own terminate handler detaches its listeners first: an exit we
                    // caused must not count as a crash and schedule yet another restart
                    const terminatePrevious: (() => Promise<void>) | undefined = (process as any).terminateHandler
                    ;(process as any).terminateHandler = undefined
                    if (terminatePrevious) {
                        await terminatePrevious()
                    }
                    else {
                        previousChild.removeAllListeners('exit')
                        previousChild.removeAllListeners('error')
                        previousChild.removeAllListeners('message')
                        await procutil.gracefullyKill(previousChild, this.killTimeout)
                    }
                }

                if (this.callbacks.prepare) {
                    if (this.processes.get(id) !== process || process.generation !== generation) {
                        resolveOnce(false)
                        return
                    }
                    process.preparation ??= this.callbacks.prepare(id, [...process.resources]).catch(error => {
                        process.preparation = undefined
                        throw error
                    })
                    await process.preparation
                    if (this.processes.get(id) !== process || process.generation !== generation) {
                        resolveOnce(false)
                        return
                    }
                }

                // Install the terminate handler synchronously for synchronous forks.
                const spawned = this.callbacks.spawn(id, process.context, [...process.resources])
                childProcess = spawned instanceof Promise ? await spawned : spawned
                process.childProcess = childProcess
                this.log.info('Spawned process "%s"', id)

                // Set up event listeners
                const exitedChild = childProcess
                childProcess.on('exit', (code?: number, signal?: string) => {
                    cleanup()

                    // Forget the child once it is gone, so a later respawn does
                    // not try to kill an already dead process.
                    const current = this.processes.get(id)
                    if (current && current.childProcess === exitedChild) {
                        current.childProcess = undefined
                    }

                    // We never get here when we stop the child ourselves: terminate()
                    // drops this listener first. So it died on its own, even with
                    // code 0 (a worker giving up gracefully) or killed by someone
                    // else: either way it is a failure, to report and restart.
                    if (signal) {
                        this.log.warn('Process "%s" was killed with signal %s', id, signal)
                        handleError(new procutil.ExitError(-1, `killed with ${signal}`))
                        return
                    }

                    if (code === 0) {
                        this.log.warn('Process "%s" exited on its own', id)
                    }
                    handleError(new procutil.ExitError(code ?? -1))
                })

                childProcess.on('error', (err: Error) => {
                    handleError(err)
                })

                const readyHandler = (message: unknown) => {
                    if (message === 'ready') {
                        handleReady()
                        childProcess?.removeListener('message', readyHandler)
                    }
                }

                const messageHandler = async(message: unknown) => {
                    if (message === 'ready') {
                        return
                    }

                    const currentProcess = this.processes.get(id)
                    if (!currentProcess) {
                        return
                    }

                    if (!this.callbacks.onMessage) {
                        this.log.warn('Unknown message from process "%s": "%s"', id, message)
                        return
                    }

                    try {
                        await this.callbacks.onMessage(id, currentProcess.context, message)
                    }
                    catch (err: any) {
                        this.log.error(
                            'Error handling message from process "%s": %s', id, err?.message || err
                        )
                    }
                }

                childProcess.on('message', readyHandler)
                childProcess.on('message', messageHandler)

                // Store kill function for later
                const originalChildProcess = childProcess
                this.updateTerminateHandler(id, async () => {
                    cleanup()

                    // An exited child never emits 'exit' again: waiting for it would hang
                    if (originalChildProcess.exitCode === null && originalChildProcess.signalCode === null) {
                        this.log.info('Gracefully killing process "%s"', id)
                        await procutil.gracefullyKill(originalChildProcess, this.killTimeout)
                    }

                    const current = this.processes.get(id)
                    if (current && current.childProcess === originalChildProcess) {
                        current.childProcess = undefined
                    }

                    // cleanup() dropped the 'exit' listener that would settle a pending start()
                    resolveOnce(false)
                })
            } catch (err: any) {
                this.log.error('Failed to spawn process "%s": %s', id, err.message)
                if (this.processes.get(id) === process && process.generation === generation) {
                    this.setState(id, 'waiting')
                }
                resolveOnce(false)
            }
        })
    }

    /**
     * Update the terminate handler for a process.
     * We don't expose the property via TypeScript API,
     * so we access a "non-existent" property.
     */
    private updateTerminateHandler(id: string, handler: () => Promise<void>): void {
        const process = this.processes.get(id)
        if (process) {
            (process as any).terminateHandler = handler
        }
    }

    // Stop a process, keeping it and its resources
    async stop(id: string): Promise<void> {
        const process = this.processes.get(id)
        if (!process) {
            this.log.warn('Process "%s" not found, cannot stop', id)
            return
        }

        await this.terminate(id, process)
    }

    /*
     * Wait for the child to actually exit: callers (remove() releasing the
     * resources, cleanup() before the owner exits) rely on it being gone.
     */
    private async terminate(id: string, process: ManagedProcess<TContext, TResources>): Promise<void> {
        this.log.info('Stopping process "%s"', id)
        process.generation++

        await this.callbacks.onCleanup?.(id, process.context)

        // The handler is single use, the child it kills is gone afterwards.
        // We don't expose the property via TypeScript API, so we access a "non-existent" property.
        const terminate: (() => Promise<void>) | undefined = (process as any).terminateHandler
        ;(process as any).terminateHandler = undefined
        await terminate?.()
        const preparation = process.preparation
        process.preparation = undefined
        if (preparation) {
            // A concurrent remove can arrive before acquisition finishes.
            const release = await preparation.catch(() => undefined)
            await release?.()
        }
    }

    // Remove a process and release its resources once its child has exited
    async remove(id: string): Promise<void> {
        const process = this.processes.get(id)
        if (!process) {
            this.log.warn('Process "%s" not found, cannot remove', id)
            return
        }

        // Forget it right away: the device may come back while its child shuts
        // down and must then get a new process. create() waits for this removal.
        this.processes.delete(id)

        if (process.timer) {
            clearTimeout(process.timer)
            process.timer = undefined
        }

        const removal = this.terminate(id, process).finally(() => {
            if (this.resourcePool && process.resources.length > 0) {
                this.resourcePool.release(process.resources)
                this.log.info(`Released ${process.resources.length} resources from process "${id}"`)
            }

            this.removals.delete(id)
            this.log.info('Removed process "%s"', id)
        })

        this.removals.set(id, removal)
        await removal
    }

    // Get a process by ID
    get(id: string): ManagedProcess<TContext, TResources> | undefined {
        return this.processes.get(id)
    }

    // Check if a process exists
    has(id: string): boolean {
        return this.processes.has(id)
    }

    // Update process state
    setState(id: string, state: ProcessState): void {
        const process = this.processes.get(id)
        if (process) {
            if (process.timer) {
                clearTimeout(process.timer)
                process.timer = undefined
            }

            process.state = state
            if (state === 'starting' || state === 'waiting') {
                process.startTime = Date.now()
            }
        }
    }

    // Set a safe timer for a process
    setTimer(id: string, timer: NodeJS.Timeout): void {
        const process = this.processes.get(id)
        if (process) {
            if (process.timer) {
                clearTimeout(process.timer)
            }
            process.timer = timer
        }
    }

    // Clear a safe timer for a process
    clearTimer(id: string): void {
        const process = this.processes.get(id)
        if (process?.timer) {
            clearTimeout(process.timer)
            process.timer = undefined
        }
    }

    // Get statistics about all processes
    getStats(): ProcessStats {
        const stats: ProcessStats = {
            total: this.processes.size,
            waiting: [],
            starting: [],
            running: []
        }

        for (const [id, process] of this.processes.entries()) {
            if (process.state === 'running') {
                stats.running.push(id)
            } else if (process.state === 'starting') {
                stats.starting.push(id)
            } else {
                stats.waiting.push(id)
            }
        }

        return stats
    }

    // Check health of all processes and return stuck process IDs
    checkHealth(): string[] {
        if (!this.healthCheckConfig) {
            return []
        }

        const now = Date.now()
        const stuckProcesses: string[] = []

        for (const [id, process] of this.processes.entries()) {
            if (
                process.state === 'starting' &&
                (now - process.startTime) > this.healthCheckConfig.startupTimeoutMs
            ) {
                this.log.warn(
                    'Process "%s" has been stuck in starting state for %s ms',
                    id,
                    now - process.startTime
                )
                stuckProcesses.push(id)
            }
        }

        return stuckProcesses
    }

    // Stop and remove all processes
    async cleanup(): Promise<void> {
        this.log.info('Cleaning up all processes')

        const ids = Array.from(this.processes.keys())
        // Including removals already under way: no child may outlive its owner
        await Promise.all([...ids.map(id => this.remove(id)), ...this.removals.values()])

        this.log.info('All processes cleaned up')
    }

    get count(): number {
        return this.processes.size
    }

    get ids(): string[] {
        return Array.from(this.processes.keys())
    }
}
