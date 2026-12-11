import { makeAutoObservable, runInAction } from 'mobx'
import { inject, injectable } from 'inversify'

import { socket } from '@/api/socket'
import { updateAlertMessage } from '@/api/openstf-api'

import { debounce } from '@/lib/utils/debounce.util'
import { CONTAINER_IDS } from '@/config/inversify/container-ids'
import { queryClient } from '@/config/queries/query-client'
import { queries } from '@/config/queries/query-key-store'

import type { AlertMessagePayload } from '@/generated/types'
import type { MobxQueryFactory } from '@/types/mobx-query-factory.type'
import type { CurrentUserProfileStore } from '@/store/current-user-profile-store'

const DEFAULT_DATE_FORMAT = 'M/d/yy h:mm:ss a'
const DEFAULT_EMAIL_SEPARATOR = ','
const DEFAULT_ALERT_MESSAGE: Required<AlertMessagePayload> = {
  data: '*** This site is currently under maintenance, please wait ***',
  activation: 'False',
  level: 'Critical',
}

@injectable()
export class SettingsService {
  static checkedToText(checked: boolean): 'True' | 'False' {
    return checked ? 'True' : 'False'
  }
  private alertMessageQuery
  private debounceDelay = 250

  dateFormat = DEFAULT_DATE_FORMAT
  emailSeparator = DEFAULT_EMAIL_SEPARATOR
  alertSaveFailed = false

  private pendingAlert: AlertMessagePayload = {}
  private savingAlert?: AlertMessagePayload

  private debouncedAlertMessage = debounce(this.updateAlertMessage, this.debounceDelay)
  private debouncedDateFormat = debounce(this.updateDateFormat, this.debounceDelay)
  private debouncedEmailSeparator = debounce(this.updateEmailSeparator, this.debounceDelay)

  constructor(
    @inject(CONTAINER_IDS.currentUserProfileStore) private currentUserProfileStore: CurrentUserProfileStore,
    @inject(CONTAINER_IDS.factoryMobxQuery) mobxQueryFactory: MobxQueryFactory
  ) {
    makeAutoObservable(this)

    this.updateEmailSeparator = this.updateEmailSeparator.bind(this)
    this.updateDateFormat = this.updateDateFormat.bind(this)

    this.alertMessageQuery = mobxQueryFactory(() => ({ ...queries.alert.message }))

    void this.init()
  }

  get alertMessage() {
    return { ...DEFAULT_ALERT_MESSAGE, ...this.alertMessageQuery.data, ...this.savingAlert, ...this.pendingAlert }
  }

  get isAlertMessageActive(): boolean {
    return this.alertMessage.activation === 'True'
  }

  async init(): Promise<void> {
    const user = await this.currentUserProfileStore.fetch()
    const settings = user?.settings

    runInAction(() => {
      if (settings?.dateFormat) {
        this.dateFormat = settings.dateFormat
      }

      if (settings?.emailAddressSeparator) {
        this.emailSeparator = settings.emailAddressSeparator
      }
    })
  }

  setDateFormat(value: string): void {
    this.dateFormat = value

    this.debouncedDateFormat(value)
  }

  setEmailSeparator(value: string): void {
    this.emailSeparator = value

    this.debouncedEmailSeparator(value)
  }

  setAlertMessage<T extends keyof AlertMessagePayload>(key: T, value: AlertMessagePayload[T]): void {
    this.pendingAlert = { ...this.pendingAlert, [key]: value }

    if (key === 'data') this.debouncedAlertMessage()
    else void this.updateAlertMessage()
  }

  updateLastUsedDevice(value: string): void {
    this.updateUserSettings({ lastUsedDevice: value })
  }

  updateDateFormat(value: string): void {
    this.updateUserSettings({ dateFormat: value })
  }

  updateEmailSeparator(value: string): void {
    this.updateUserSettings({ emailAddressSeparator: value })
  }

  private async updateAlertMessage(): Promise<void> {
    if (this.savingAlert || !Object.keys(this.pendingAlert).length) return

    const patch = this.pendingAlert
    this.savingAlert = patch
    this.pendingAlert = {}
    this.alertSaveFailed = false

    const query = { queryKey: queries.alert.message.queryKey, exact: true }

    try {
      const saved = await updateAlertMessage(patch)
      await queryClient.cancelQueries(query)
      queryClient.setQueryData(query.queryKey, saved)
      void queryClient.invalidateQueries(query)
    } catch {
      runInAction(() => {
        this.alertSaveFailed = true
      })
      void queryClient.invalidateQueries(query)
    } finally {
      runInAction(() => {
        this.savingAlert = undefined
      })
      void this.updateAlertMessage()
    }
  }

  resetToDefaults(): void {
    socket.emit('user.settings.reset')

    this.dateFormat = DEFAULT_DATE_FORMAT
    this.emailSeparator = DEFAULT_EMAIL_SEPARATOR

    if (this.currentUserProfileStore.isAdmin) {
      this.pendingAlert = { ...DEFAULT_ALERT_MESSAGE }
      void this.updateAlertMessage()
    }
  }

  private updateUserSettings<T>(data: Record<string, T>): void {
    socket.emit('user.settings.update', data)
  }
}
