import {describe, it, expect} from 'vitest'
import {ClientDispatcher} from '../../../../lib/units/websocket/support/clientDispatcher.js'
import {deliverDeviceBroadcast} from '../../../../lib/units/websocket/support/device-broadcasts.js'

describe('authorized gateway delivery', () => {
    const viewers = new Map(Object.entries({a: ['A'], b: ['B'], booking: ['T'], both: ['A', 'B'], none: [], admin: []})
        .map(([email, groups]) => [email, {admin: email === 'admin', groups: new Set(groups)}]))
    function dispatch(type: string, current?: string, origin?: string) {
        const received: Record<string, string[]> = {}
        for (const sockets of [['a', 'b', 'booking', 'both', 'none', 'admin'], ['b', 'admin']]) {
            const emails = new Map(sockets.map(email => [email, email]))
            const hub = new ClientDispatcher()
            for (const email of sockets) {
                const handlers = Object.fromEntries(['DeviceAccessLost', 'DeviceAccessUpdated', 'BatteryEvent',
                    'DeviceSettingsChanged', 'DeviceSettingsRemoved'].map(event => [event, (_: string, data: unknown) => {
                    (received[event] ??= []).push(email)
                    if (event !== 'BatteryEvent') expect(data).toBe('s')
                }]))
                hub.add(email, handlers)
            }
            deliverDeviceBroadcast({type, channel: '', serial: 's', message: {current: 'A', origin: 'A'}},
                {devices: current ? new Map([['s', {current, origin}]]) : new Map(), viewers}, hub, emails)
        }
        return received
    }
    it('sends removals, additions and settings updates to the right tabs across gateways', () => {
        expect(dispatch('CatalogPlacement', 'B', 'B')).toEqual({
            DeviceAccessLost: ['a'], DeviceAccessUpdated: ['b', 'both', 'admin', 'b', 'admin'],
            DeviceSettingsRemoved: ['a'], DeviceSettingsChanged: ['b', 'both', 'admin', 'b', 'admin']
        })
    })
    it('uses the current booking for telemetry and the origin for settings', () => {
        expect(dispatch('BatteryEvent', 'T', 'B')).toEqual({BatteryEvent: ['booking', 'admin', 'admin']})
        const change = dispatch('CatalogPlacement', 'T', 'B')
        expect(change.DeviceSettingsChanged).toEqual(['b', 'both', 'admin', 'b', 'admin'])
        expect(change.DeviceAccessUpdated).toEqual(['booking', 'admin', 'admin'])
    })
    it('sends only removals for a deleted device', () => {
        expect(dispatch('CatalogPlacement')).toEqual({
            DeviceAccessLost: ['a', 'both', 'admin', 'admin'], DeviceSettingsRemoved: ['a', 'both', 'admin', 'admin']
        })
    })
})
