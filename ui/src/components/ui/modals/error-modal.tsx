import { useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { Button, ButtonGroup } from '@vkontakte/vkui'
import { Icon20ErrorCircleFillRed } from '@vkontakte/icons'

import { BaseModal } from '@/components/lib/base-modal'

import { getDevicesRoute } from '@/constants/route-paths'

import styles from './modal.module.css'

import type { BaseModalProps } from '@/components/lib/base-modal'

export const ErrorModal = ({ ...props }: Omit<BaseModalProps, 'actions' | 'icon'>) => {
  const { t } = useTranslation()
  const navigate = useNavigate()

  return (
    <BaseModal
      {...props}
      icon={<Icon20ErrorCircleFillRed height={56} width={56} />}
      actions={
        <ButtonGroup className={styles.modalActions} stretched>
          <Button mode={'secondary'} size='l' stretched onClick={() => navigate(0)}>
            <span className={styles.buttonLabel}>{t('Try to reconnect')}</span>
          </Button>
          <Button mode='primary' size='l' stretched onClick={() => navigate(getDevicesRoute(), { replace: true })}>
            <span className={styles.buttonLabel}>{t('Go to Device List')}</span>
          </Button>
        </ButtonGroup>
      }
    />
  )
}
