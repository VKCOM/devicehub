import dbapi from '../../db/models/all/index.js'
import {moveDeviceOrigin} from '../../db/device-placement.js'

interface Logger {
    error: (...args: any[]) => void
}

/* Database access used to register a device, injectable for tests */
export interface IntroductionStore {
    saveDeviceInitialState: (serial: string, device: Record<string, any>) => Promise<unknown>
    moveDeviceOrigin: (serial: string, groupId: string) => Promise<string>
}

export const defaultStore: IntroductionStore = {
    saveDeviceInitialState: (serial, device) => dbapi.saveDeviceInitialState(serial, device),
    moveDeviceOrigin
}

/*
 * Place a device into the origin group requested by its provider (provider API).
 * Returns whether the device ended up in that group. Failures only get logged:
 * the device stays in its current group.
 */
export const assignOriginGroup = async(store: IntroductionStore, log: Logger, serial: string, groupId: string) => {
    const result = await store.moveDeviceOrigin(serial, groupId)
    if (result === 'moved' || result === 'unchanged') return true
    log.error('Unable to place device "%s" into group "%s": %s', serial, groupId, result)
    return false
}

/* Persist a non-silent device introduction and apply the requested origin group */
export const saveIntroducedDevice = async(
    store: IntroductionStore,
    log: Logger,
    message: {serial: string, groupId?: string} & Record<string, any>
) => {
    // groupId is a registration instruction, not a device property
    const {groupId, ...device} = message
    await store.saveDeviceInitialState(message.serial, device)

    if (groupId) {
        await assignOriginGroup(store, log, message.serial, groupId).catch((err: any) =>
            log.error('Unable to place device "%s" into group "%s": %s', message.serial, groupId, err?.message)
        )
    }
}
