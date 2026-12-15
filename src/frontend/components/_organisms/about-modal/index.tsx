import { useEffect, useState } from 'react'

import { useAccelerator, useCapabilities, useSystem } from '../../../../middleware/shared/providers'
import openPlcLogo from '../../../assets/icons/about/logo.svg'
import { APP_VERSION } from '../../../data/constants/app-version'
import { useOpenPLCStore } from '../../../store'
import { Modal, ModalContent } from '../../_molecules/modal'

// Per-app product name, injected at build time (Vite `define` in web =
// 'OpenPLC Web'; webpack DefinePlugin in the editor = 'OpenPLC Editor'). This
// file is byte-identical across both repos — the displayed name differs only
// because the injected value differs. Declared defensively so an un-injected
// build (tests) falls back to 'OpenPLC' instead of throwing.
declare const APP_NAME: string | undefined
declare const BUILD_DATE: string | undefined

const AboutModal = () => {
  const {
    workspaceActions: { setModalOpen },
    workspace: { isModalOpen },
  } = useOpenPLCStore()
  const capabilities = useCapabilities()
  const system = useSystem()
  const accelerator = useAccelerator()

  const handleOpenChange = (open: boolean) => {
    setModalOpen('aboutOpenPlc', open)
  }

  const isAboutModalOpen = isModalOpen.some(
    (modal: { modalName: string; modalState: boolean }) => modal.modalName === 'aboutOpenPlc' && modal.modalState,
  )
  const closeModal = () => {
    setModalOpen('aboutOpenPlc', false)
  }
  const title = `${typeof APP_NAME !== 'undefined' ? APP_NAME : 'UPLC Editor'} ${APP_VERSION}`
  const releaseDate = `Release: ${typeof BUILD_DATE !== 'undefined' ? BUILD_DATE : ''}`
  // Fork 身份与 GPL 归属：随 fork 公开分发时，About 必须指回我们的源码仓（GPL-3.0
  // 分发义务）并保留上游署名。下方按钮全部有真实动作（上游/许可/源代码外链）。
  const description =
    'OpenPLC Editor 的 fork，为 UPLC/USCADA 自动化游戏定制（纯 Web PLC IDE，IEC 61131-3）。GPL-3.0-only。'
  const copyrightYear = new Date().getFullYear()
  const copyright = `© ${copyrightYear} UPLC Contributors · 基于 OpenPLC Editor（© Autonomy®）`
  const repoUrl = 'https://github.com/Aluminumykk/openplc-editor'
  const upstreamUrl = 'https://github.com/Autonomy-Logic/openplc-editor'
  const licenseUrl = `${repoUrl}/blob/main/LICENSE`

  const openExternal = (url: string) => {
    void system.openExternalLink(url)
  }

  const [isAboutOpen, setIsAboutOpen] = useState(false)

  const openAboutModal = () => {
    if (!isAboutOpen) {
      setIsAboutOpen(true)
      setModalOpen('aboutOpenPlc', true)
    }
  }

  useEffect(() => {
    if (!capabilities.hasAboutDialog) return
    const unsubscribe = accelerator.onAbout(() => {
      openAboutModal()
    })
    return unsubscribe
  }, [capabilities.hasAboutDialog])

  return (
    <Modal onOpenChange={handleOpenChange} open={isAboutModalOpen}>
      <ModalContent className='h-[520px] w-[508px] select-none flex-col justify-between px-4 py-4'>
        <div className='flex h-[180px] w-full items-center justify-center bg-[#0464fb]'>
          <img src={openPlcLogo} />
        </div>

        <div className='text-center text-xs font-normal text-neutral-950 dark:text-neutral-200'>
          <div className='text-xl font-medium'>
            <h2>{title}</h2>
            <h2>{releaseDate}</h2>
          </div>
          <div className='text-center'>
            <p className='mt-4'>{description}</p>
          </div>
          <p className='mt-4'>{copyright}</p>
          <p className='mt-4'>
            <button onClick={() => openExternal(repoUrl)} className='text-[#0464fb] underline'>
              {repoUrl}
            </button>
          </p>
        </div>

        <div className='my-4 flex justify-center gap-3 text-sm font-medium dark:text-neutral-100'>
          <button
            className='h-8 w-20 rounded-md bg-neutral-100 dark:bg-neutral-850'
            onClick={() => openExternal(upstreamUrl)}
          >
            上游项目
          </button>
          <button
            className='h-8 w-20 rounded-md bg-neutral-100 dark:bg-neutral-850'
            onClick={() => openExternal(licenseUrl)}
          >
            GPL 许可
          </button>
          <button className='h-8 w-20 rounded-md bg-neutral-100 dark:bg-neutral-850' onClick={() => openExternal(repoUrl)}>
            源代码
          </button>
          <button className='h-8 w-20 rounded-md bg-neutral-100 dark:bg-neutral-850' onClick={closeModal}>
            关闭
          </button>
        </div>
      </ModalContent>
    </Modal>
  )
}

export default AboutModal
