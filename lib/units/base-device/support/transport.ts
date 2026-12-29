import os from 'os'
import syrup from '@devicefarmer/stf-syrup'
import logger from '../../../util/logger.js'
import srv from '../../../util/srv.js'
import lifecycle from '../../../util/lifecycle.js'
import {DealerSocket} from '../../../util/zmqsocket.js'
import {deviceKey} from '../../../wire/frame.js'
import {DeviceTransport} from '../../../wire/device-transport.js'
import {processorEndpoint} from './processor-endpoint.js'

const log = logger.createLogger('base-device:support:transport')

export {DeviceTransport} from '../../../wire/device-transport.js'

export interface DeviceTransportOptions {
    serial: string
    provider?: string
    silent?: boolean
    silentAllowedEmail?: string[]
    hideHeader?: boolean
    groupTimeout: number
    endpoints: {
        // processor ROUTER endpoint(s) to connect to (SRV-resolvable).
        processor: string[]
    }
}

export default syrup.serial().define(
    async(options: DeviceTransportOptions): Promise<DeviceTransport> => {
        const providerName = options.provider ?? os.hostname()
        const routingId = deviceKey(providerName, options.serial)

        // Retry a stalled TCP dial before the device presence timeout expires.
        const dealer = new DealerSocket({routingId, probeRouter: true, connectTimeout: 3000})
        try {
            const endpoint = processorEndpoint(options.endpoints.processor, routingId)
            const records = await srv.resolve(endpoint)
            await srv.attempt(records, record => dealer.connect(record.url))
        }
        catch (err: any) {
            await dealer.close()
            log.fatal('Unable to connect to processor endpoint: %s', err?.message || err)
            return lifecycle.fatal()
        }

        const transport = new DeviceTransport(dealer, options.silent ? {
            providerName, serial: options.serial, allowedEmails: options.silentAllowedEmail,
            inactivityTimeout: options.groupTimeout, hideHeader: options.hideHeader
        } : undefined)

        dealer.on('reconnect', () => transport.reconnect())
        dealer.watchReconnect({includeInitial: true})
        const unobserve = lifecycle.observe(() => transport.close())
        transport.once('close', unobserve)
        return transport
    }
)
