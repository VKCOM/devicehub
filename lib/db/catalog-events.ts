import type {ClientSession} from 'mongodb'
import db from './index.js'

export interface PreviousPlacement {
    serial: string
    current?: string
    origin?: string
}

export type CatalogEvent =
    | {type: 'placement'; devices: PreviousPlacement[]}
    | {type: 'access'; emails: string[]}
    | {type: 'owner'; emails: string[]}
    | {type: 'team'; emails: string[]}
    | {type: 'group'; id: string; publicSchedule: boolean}
    | {type: 'user'; email: string}
    | {type: 'alert'}

type StoredEvent = CatalogEvent & {revision: number; createdAt: Date}
type CatalogCounter = {_id: string; revision: number}

// The counter is also a commit-order fence between writers on different units.
// Only durable catalog changes use it. Telemetry stays on the existing transport.
export async function appendCatalogEvent(event: CatalogEvent, session: ClientSession) {
    const counter = await db.collection<CatalogCounter>('catalogCounters').findOneAndUpdate(
        {_id: 'catalog'}, {$inc: {revision: 1}}, {upsert: true, returnDocument: 'after', session})
    if (!counter) throw new Error('Could not advance catalog revision')
    await db.collection<StoredEvent>('catalogEvents').insertOne({...event, revision: counter.revision, createdAt: new Date()}, {session})
}

export function catalogTransaction<T>(work: (session: ClientSession) => Promise<T>, session?: ClientSession) {
    if (session) return work(session)
    return db.client.withSession(session => session.withTransaction(() => work(session), {
        readPreference: 'primary', readConcern: {level: 'snapshot'}, writeConcern: {w: 'majority'}
    }))
}

export async function prepareCatalog() {
    await Promise.all([
        db.collection<StoredEvent>('catalogEvents').createIndex({revision: 1}, {unique: true}),
        db.collection<StoredEvent>('catalogEvents').createIndex({createdAt: 1}, {expireAfterSeconds: 86400})
    ])
}

// Every gateway has its own cursor, including gateways with multiple tabs for a user.
// A new gateway starts before listening. Clients reconnecting to it read fresh HTTP snapshots.
export async function followCatalog(
    deliver: (events: StoredEvent[]) => Promise<void>,
    reset: () => void | Promise<void>,
    failed: (error: unknown) => void
) {
    await prepareCatalog()
    const counters = db.collection<CatalogCounter>('catalogCounters')
    const events = db.collection<StoredEvent>('catalogEvents')
    const readLatestRevision = async() => (await counters.findOne({_id: 'catalog'},
        {readConcern: {level: 'majority'}, readPreference: 'primary'}))?.revision ?? 0
    let revision = await readLatestRevision()
    let stopped = false
    let timer: NodeJS.Timeout | undefined
    async function poll() {
        let delay = 500
        try {
            const latest = await readLatestRevision()
            if (latest <= revision) return
            const batch = await events.find({revision: {$gt: revision, $lte: latest}},
                {readConcern: {level: 'majority'}, readPreference: 'primary'}).sort({revision: 1}).limit(128).toArray()
            if (!batch.length || batch.some((event, i) => event.revision !== revision + i + 1)) {
                await reset()
                revision = latest
                return
            }
            await deliver(batch)
            revision = batch[batch.length - 1].revision
            if (revision < latest) delay = 0
        }
        catch (err) {
            failed(err)
        }
        finally {
            if (!stopped) timer = setTimeout(poll, delay)
        }
    }
    void poll()
    return () => {
        stopped = true
        clearTimeout(timer)
    }
}
