import {describe, expect, it, vi} from 'vitest'
import {saveIntroducedDevice} from '../../../../lib/units/processor/device-introduction.ts'

const setup = () => ({
    store: {saveDeviceInitialState: vi.fn().mockResolvedValue(true), moveDeviceOrigin: vi.fn().mockResolvedValue('moved')},
    log: {error: vi.fn()}
})

describe('device introduction', () => {
    it('keeps the default origin when the provider omits groupId', async() => {
        const {store, log} = setup()
        await saveIntroducedDevice(store, log, {serial: 's1'})
        expect(store.saveDeviceInitialState).toHaveBeenCalledWith('s1', {serial: 's1'})
        expect(store.moveDeviceOrigin).not.toHaveBeenCalled()
    })

    it('registers the device before moving its origin and never persists the instruction', async() => {
        const {store, log} = setup()
        await saveIntroducedDevice(store, log, {serial: 's1', groupId: 'team'})
        expect(store.saveDeviceInitialState).toHaveBeenCalledWith('s1', {serial: 's1'})
        expect(store.saveDeviceInitialState).toHaveBeenCalledBefore(store.moveDeviceOrigin)
        expect(store.moveDeviceOrigin).toHaveBeenCalledWith('s1', 'team')
    })

    it.each(['invalid origin', 'booked', 'not found'])('logs a refused move (%s)', async(reason) => {
        const {store, log} = setup()
        store.moveDeviceOrigin.mockResolvedValue(reason)
        await saveIntroducedDevice(store, log, {serial: 's1', groupId: 'team'})
        expect(log.error).toHaveBeenCalledWith(expect.any(String), 's1', 'team', reason)
    })

    it('keeps the registration if the move fails', async() => {
        const {store, log} = setup()
        store.moveDeviceOrigin.mockRejectedValue(new Error('db down'))
        await expect(saveIntroducedDevice(store, log, {serial: 's1', groupId: 'team'})).resolves.toBeUndefined()
        expect(log.error).toHaveBeenCalledWith(expect.any(String), 's1', 'team', 'db down')
    })
})
