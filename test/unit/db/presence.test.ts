import {beforeEach, describe, expect, it, vi} from 'vitest'
import {setDeviceAbsent, setDevicePresent} from '../../../lib/db/models/all/model.js'

const updateOne = vi.hoisted(() => vi.fn(async () => ({matchedCount: 1})))
vi.mock('../../../lib/db/index.js', () => ({default: {devices: {updateOne}}}))

beforeEach(() => { updateOne.mockClear() })

describe('presence writes', () => {
    it('checks provider, previous timestamp and recovery cutoff atomically when clearing ownership', async () => {
        const cutoff = new Date(500)
        await setDeviceAbsent('one', 800, 'p', cutoff)
        expect(updateOne).toHaveBeenCalledExactlyOnceWith({
            serial: 'one', 'provider.name': 'p', present: true, presenceChangedAt: {$lt: cutoff},
            $or: [{presenceChangedAt: {$lte: new Date(800)}}, {presenceChangedAt: {$exists: false}}]
        }, {$set: {owner: null, usage: null, logs_enabled: false, present: false, presenceChangedAt: new Date(800)}})
    })

    it('keeps owner, group, and reservation intact when a live route is restored', async () => {
        await setDevicePresent('one', 800, 'p')
        expect(updateOne).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({serial: 'one', 'provider.name': 'p'}),
            {$set: {present: true, presenceChangedAt: new Date(800)}})
    })

    it('keeps the administrative disconnect by serial', async () => {
        await setDeviceAbsent('one')
        expect(updateOne).toHaveBeenCalledWith({serial: 'one'}, expect.objectContaining({$set: expect.objectContaining({present: false})}))
    })
})
