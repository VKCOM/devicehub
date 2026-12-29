import {releaseJobs, type CatalogDevice, type DeviceRelease} from '../../db/catalog-devices.js'
import type {TransactionManager} from '../../wire/transmanager.js'
import db from '../../db/index.js'
import {UngroupMessage} from '../../wire/wire.js'
import logger from '../../util/logger.js'
import {ADMIN} from '../../util/apiutil.js'

const log = logger.createLogger('device-releases')

// The worker checks the session once more immediately before releasing control.
export async function processRelease(job: DeviceRelease, txmanager: Pick<TransactionManager, 'runTransaction'>) {
    const device = await db.devices.findOne<CatalogDevice>({serial: job.serial}, {projection: {owner: 1, group: 1, provider: 1}})
    if (device) {
        if (device.provider?.name !== job.provider || device.owner?.email !== job.email ||
            (device.owner?.sessionId ?? '') !== job.sessionId) return
        const group = device.group?.id
        const allowed = await db.users.findOne({email: job.email,
            $or: [{privilege: ADMIN}, ...(group ? [{'groups.subscribed': group}] : [])]}, {projection: {_id: 1}})
        if (allowed) return
    }
    const reply = await txmanager.runTransaction(job.provider, job.serial, UngroupMessage, {
        requirements: [], expectedOwner: job.email, expectedSession: job.sessionId
    }, {timeout: 5000})
    if (!reply.success) throw new Error(reply.data || 'Ungroup failed')
}

export async function startDeviceReleases(txmanager: Pick<TransactionManager, 'runTransaction'>) {
    const jobs = releaseJobs()
    await jobs.createIndex({due: 1})
    let stopped = false
    let timer: NodeJS.Timeout | undefined
    async function run() {
        let delay = 500
        try {
            const job = await jobs.findOneAndUpdate({due: {$lte: new Date()}},
                {$set: {due: new Date(Date.now() + 15000)}}, {sort: {due: 1}, returnDocument: 'after'})
            if (job) {
                await processRelease(job, txmanager)
                await jobs.deleteOne({_id: job._id})
                delay = 0
            }
        }
        catch (err) {
            log.warn('Could not complete pending device release: %s', err)
        }
        finally {
            if (!stopped) timer = setTimeout(run, delay)
        }
    }
    void run()
    return () => {
        stopped = true
        clearTimeout(timer)
    }
}
