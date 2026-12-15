import { WarningIcon } from '../../../assets/icons/interface/Warning'
import { i18n } from '../../../locales/i18n'
import { useOpenPLCStore } from '../../../store'
import { Modal, ModalContent, ModalTitle } from '../../_molecules/modal'

const RuntimeConnectionLostModal = () => {
  const { modals, modalActions } = useOpenPLCStore()

  const isOpen = modals['runtime-connection-lost']?.open || false
  // `body` lets a caller state WHICH link died and what to do about it, while the
  // default keeps the Runtime v4 copy this modal was written for. The serial link
  // (baremetal Connect) reuses the same dialog rather than cloning it — the shape
  // of the news is identical: a held connection is gone after retries failed.
  const modalData = modals['runtime-connection-lost']?.data as { label?: string; body?: string } | undefined
  const label = modalData?.label ?? i18n.t('workspace:modals.connectionLost.unknown')

  const handleClose = () => {
    modalActions.closeModal()
  }

  return (
    <Modal
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) {
          handleClose()
        }
        modalActions.onOpenChange('runtime-connection-lost', open)
      }}
    >
      <ModalContent className='flex w-[400px] select-none flex-col items-center justify-evenly rounded-lg'>
        <ModalTitle className='hidden'>{i18n.t('workspace:modals.connectionLost.title')}</ModalTitle>
        <div className='flex select-none flex-col items-center gap-6'>
          <WarningIcon className='mr-2 mt-2 h-[73px] w-[73px] stroke-amber-500' />
          <div className='px-4'>
            <p className='text-m w-full text-center font-bold text-gray-600 dark:text-neutral-100'>
              {i18n.t('workspace:modals.connectionLost.heading')}
            </p>
            <p className='mt-2 w-full text-center text-sm text-gray-500 dark:text-neutral-300'>
              {modalData?.body ?? (
                <>
                  {i18n.t('workspace:modals.connectionLost.bodyPrefix')}
                  <strong>{label}</strong>
                  {i18n.t('workspace:modals.connectionLost.bodySuffix')}
                </>
              )}
            </p>
          </div>
          <div className='flex w-[340px] flex-col gap-2 text-sm'>
            <button
              onClick={handleClose}
              className='w-full rounded-lg bg-brand px-4 py-2 text-center font-medium text-white hover:bg-brand-medium-dark'
            >
              {i18n.t('workspace:modals.connectionLost.ok')}
            </button>
          </div>
        </div>
      </ModalContent>
    </Modal>
  )
}

export { RuntimeConnectionLostModal }
