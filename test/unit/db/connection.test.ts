import {MongoClient} from 'mongodb'
import {afterEach, expect, it, vi} from 'vitest'

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
})

it('passes every replica set host and port to the MongoDB driver', async() => {
    vi.stubEnv('MONGODB_PORT_27017_TCP', 'mongodb://mongo1:27017,mongo2:27018,mongo3:27019/?replicaSet=devicehub-rs')
    vi.stubEnv('MONGODB_DB_NAME', 'devicehub_test')
    const connect = vi.spyOn(MongoClient.prototype, 'connect').mockImplementation(async function(this: MongoClient) {
        return this
    })
    const {default: DbClient} = await import('../../../lib/db/index.js')

    const db = await DbClient.connect()

    const {hosts, replicaSet} = connect.mock.contexts[0].options
    expect(hosts.map(String)).toEqual(['mongo1:27017', 'mongo2:27018', 'mongo3:27019'])
    expect(replicaSet).toBe('devicehub-rs')
    expect(db.databaseName).toBe('devicehub_test')
})
