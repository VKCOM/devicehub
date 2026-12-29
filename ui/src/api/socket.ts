import { io } from 'socket.io-client'
import { backOff } from 'exponential-backoff'

import { variablesConfig } from '@/config/variables.config'
import { queries } from '@/config/queries/query-key-store'
import { queryClient } from '@/config/queries/query-client'
import { authStore } from '@/store/auth-store'

import type { ListDevice } from '@/types/list-device.type'

export const socket = io(variablesConfig[import.meta.env.MODE].websocketUrl, {
  autoConnect: false,
  reconnection: false,
  transports: ['websocket'],
  auth: (cb) => {
    cb({ token: authStore.jwt })
  },
})

// Every tab has one socket and one query cache. Reset the authorized snapshots
// on a new session or membership change, including an already open control page.
const refreshAccess = () => {
  void queryClient.resetQueries({ queryKey: queries.devices._def })
  void queryClient.resetQueries({ queryKey: queries.groups._def })
  void queryClient.resetQueries({ queryKey: queries.group._def })
  void queryClient.resetQueries({ queryKey: queries.user.profile.queryKey })
  void queryClient.resetQueries({ queryKey: queries.users._def })
  void queryClient.resetQueries({ queryKey: queries.teams._def })
}

const refreshAlert = () => {
  void queryClient.invalidateQueries({ queryKey: queries.alert.message.queryKey })
}

socket.on('connect', () => {
  refreshAccess()
  refreshAlert()
})
socket.on('device.accessChanged', refreshAccess)
socket.on('device.resync', () => {
  void queryClient.invalidateQueries({ queryKey: queries.devices._def })
})
socket.on('catalog.groupsChanged', () => {
  void queryClient.invalidateQueries({ queryKey: queries.groups._def })
  void queryClient.invalidateQueries({ queryKey: queries.group._def })
})
socket.on('catalog.alertChanged', refreshAlert)
socket.on('catalog.teamsChanged', () => {
  void queryClient.invalidateQueries({ queryKey: queries.teams._def })
})
socket.on('catalog.usersChanged', () => {
  void queryClient.invalidateQueries({ queryKey: queries.users._def })
  void queryClient.invalidateQueries({ queryKey: queries.user.profile.queryKey })
})
socket.on('device.settingsChanged', () => {
  void queryClient.invalidateQueries({ queryKey: queries.devices.settings.queryKey })
  void queryClient.invalidateQueries({ queryKey: queries.devices.group._def })
  void queryClient.invalidateQueries({ queryKey: queries.groups.all.queryKey })
})
socket.on('device.addGroupDevices', ({ devices }: { devices: string[] }) => {
  void queryClient.invalidateQueries({ queryKey: queries.devices.list.queryKey })

  for (const serial of devices) {
    void queryClient.invalidateQueries({ queryKey: queries.devices.bySerial(serial).queryKey })
  }
})
socket.on('device.removeGroupDevices', ({ devices }: { devices: string[] }) => {
  const removed = new Set(devices)
  const list = { queryKey: queries.devices.list.queryKey }
  void queryClient.cancelQueries(list)
  queryClient.setQueryData<ListDevice[]>(list.queryKey, rows => rows?.filter(row => !removed.has(row.serial)))

  for (const serial of devices) {
    void queryClient.resetQueries({ queryKey: queries.devices.bySerial(serial).queryKey })
  }

  void queryClient.invalidateQueries(list)
})

let reconnecting: Promise<void> | null = null

function connectSocket(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.connected) {
      resolve()

      return
    }

    const onConnect = () => {
      socket.off('connect_error', onError)
      resolve()
    }

    const onError = (err: Error) => {
      socket.off('connect', onConnect)
      reject(err)
    }

    socket.once('connect', onConnect)
    socket.once('connect_error', onError)
    socket.connect()
  })
}

export function connectWithBackoff(): Promise<void> {
  if (reconnecting) return reconnecting

  reconnecting = backOff(() => connectSocket(), {
    numOfAttempts: 10,
    startingDelay: 1000,
    maxDelay: 30000,
    jitter: 'full',
  })
    .catch((err) => {
      console.error('Socket.IO: all reconnection attempts exhausted', err)
    })
    .finally(() => {
      reconnecting = null
    })

  return reconnecting
}

socket.on('disconnect', (reason) => {
  if (reason === 'io client disconnect') return

  connectWithBackoff()
})
