import mongo from 'mongodb'
import _setup from './setup.js'
import logger from '../util/logger.js'

const log = logger.createLogger('db')

const options = {
    // These environment variables are exposed when we --link to a
    // MongoDB container.
    url: process.env.MONGODB_PORT_27017_TCP || 'mongodb://127.0.0.1:27017',
    db: process.env.MONGODB_DB_NAME || 'stf',
    authKey: process.env.MONGODB_ENV_AUTHKEY,
    adbPortsRange: process.env.adbPortsRange || '29000-29999',
}

export default class DbClient {
    static connection: mongo.Db
    static client: mongo.MongoClient

    static async connect(): Promise<mongo.Db> {
        if (DbClient.connection) {
            return DbClient.connection
        }

        const client = DbClient.client ??= new mongo.MongoClient(options.url, {
            monitorCommands: false,
        })
        const conn = await client.connect()

        return (DbClient.connection = conn.db(options.db))
    }

    static collection = <T extends mongo.Document = mongo.Document>(name: string) => DbClient.connection.collection<T>(name)

    static get groups() {
        return DbClient.collection('groups')
    }

    static get users() {
        return DbClient.collection('users')
    }

    static get devices() {
        return DbClient.collection('devices')
    }

    static get teams() {
        return DbClient.collection('teams')
    }

    // Verifies that we can form a connection. Useful if it's necessary to make
    // sure that a handler doesn't run at all if the database is on a break. In
    // normal operation connections are formed lazily. In particular, this was
    // an issue with the processor unit, as it started processing messages before
    // it was actually truly able to save anything to the database. This lead to
    // lost messages in certain situations.
    static ensureConnectivity = <T extends (...args: any[]) => any>(fn: T) =>
        async(...args: Parameters<T>): Promise<ReturnType<T>> => {
            await DbClient.connect();
            log.info("Db is up");
            return fn(...args);
        }

    // Sets up the database
    static setup = () => DbClient.connect().then((conn) => _setup(conn))
    static getRange = () => '20000-29999'
}
