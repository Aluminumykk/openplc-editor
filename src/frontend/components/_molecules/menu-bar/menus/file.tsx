import * as MenuPrimitive from '@radix-ui/react-menubar'
import { useEffect, useState } from 'react'

import { useAppUpdate, useCapabilities, useProject } from '../../../../../middleware/shared/providers'
import { useIsEditingLocked } from '../../../../hooks/use-editing-lock'
import { useHandleRemoveTab } from '../../../../hooks/use-remove-tab'
import { i18n } from '../../../../locales/i18n'
import { executeExportPlcopen } from '../../../../services/export-actions'
import { executeSaveActiveFile, executeSaveProject } from '../../../../services/save-actions'
import { executeSaveProjectAs } from '../../../../services/save-project-as'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../../store'
import { canExportPdf } from '../../../../utils/print-availability'
import { toast } from '../../../../utils/toast'
import { MenuClasses } from '../constants'

export const FileMenu = () => {
  const store = useOpenPLCStoreApi()
  const projectPort = useProject()
  const capabilities = useCapabilities()
  const appUpdate = useAppUpdate()
  const isEditingLocked = useIsEditingLocked()
  const [autoCheck, setAutoCheck] = useState(false)
  const {
    project,
    editor: activeEditor,
    workspace: { editingState },
    readme: { savedContent: readmeSavedContent },
    sharedWorkspaceActions: { closeProject },
    modalActions: { openModal },
  } = useOpenPLCStore()
  // The README item is only available when the active adapter exposes
  // the README slot (currently: web adapter against the Edge API). The
  // slice's `savedContent === undefined` means "not hydrated" — either
  // dev:local mode or desktop editor, where the menu item would 404.
  const isReadmeAvailable = readmeSavedContent !== undefined

  const { handleRemoveTab, selectedTab, setSelectedTab } = useHandleRemoveTab()

  useEffect(() => {
    setSelectedTab(activeEditor.meta.name)
  }, [activeEditor])

  useEffect(() => {
    if (!appUpdate) return
    let active = true
    appUpdate
      .isAutoCheckEnabled()
      .then((enabled) => active && setAutoCheck(enabled))
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [appUpdate])

  const handleToggleAutoCheck = (checked: boolean) => {
    setAutoCheck(checked)
    appUpdate?.setAutoCheck(checked)
  }

  const { TRIGGER, CONTENT, ITEM, ACCELERATOR, SEPARATOR } = MenuClasses

  const isSaving = editingState === 'save-request'

  const handleSave = () => {
    if (activeEditor.meta.name && !isSaving) {
      void executeSaveActiveFile(store, projectPort, capabilities)
    }
  }

  // 新建/打开只在无原生菜单的平台出现（web）：桌面端这两项由原生 File 菜单提供，
  // React 菜单里再渲染就重复了。未保存守卫与快捷键处理器同款。
  const handleNewProject = () => {
    if (editingState !== 'unsaved') {
      openModal('create-project', null)
    } else {
      openModal('save-changes-project', { validationContext: 'create-project' })
    }
  }

  const handleOpenProject = () => {
    if (editingState === 'unsaved') {
      openModal('save-changes-project', {
        validationContext: 'open-recent-project',
        onAfterAction: () => openProjectFromDisk(),
      })
      return
    }
    openProjectFromDisk()
  }

  const openProjectFromDisk = () => {
    void (async () => {
      const result = await projectPort.openProject().catch(() => null)
      if (result?.success && result.data) {
        store.getState().sharedWorkspaceActions.handleOpenProjectResponse(result.data)
      }
    })()
  }

  // web 形态专属（菜单项按 isNativeApplication 门控）：zip 工程包导出/导入、
  // 直接打开 PLCopen XML。动态 import 让桌面 bundle 不拉 web 专属模块。
  const handleExportZip = async () => {
    const { exportProjectZipByPath } = await import('../../../../../middleware/adapters/web/zip-actions')
    const state = store.getState()
    try {
      await exportProjectZipByPath(projectPort.readProjectFiles, state.project.meta.path, state.project.meta.name)
    } catch (error) {
      const { t } = await import('../../../../../middleware/adapters/web/i18n-web')
      toast({
        title: t('zip.exportFailedTitle'),
        description: t('zip.exportFailed', { error: error instanceof Error ? error.message : String(error) }),
        variant: 'fail',
      })
    }
  }

  const handleImportZip = () => {
    void (async () => {
      const [{ pickZipFile, importProjectZipAsProject }, { t }] = await Promise.all([
        import('../../../../../middleware/adapters/web/zip-actions'),
        import('../../../../../middleware/adapters/web/i18n-web'),
      ])
      const data = await pickZipFile()
      if (!data) return
      try {
        const path = await importProjectZipAsProject(data, 'project.zip')
        const result = await projectPort.openProjectByPath(path).catch(() => null)
        if (result?.success && result.data) {
          store.getState().sharedWorkspaceActions.handleOpenProjectResponse(result.data)
        }
      } catch (error) {
        toast({
          title: t('zip.importFailedTitle'),
          description: t('zip.importFailed', { error: error instanceof Error ? error.message : String(error) }),
          variant: 'fail',
        })
      }
    })()
  }

  const handleOpenPlcopenXml = () => {
    void (async () => {
      const [{ openPlcopenFileAsProject }, { t }] = await Promise.all([
        import('../../../../../middleware/adapters/web/xml-open'),
        import('../../../../../middleware/adapters/web/i18n-web'),
      ])
      const input = document.createElement('input')
      input.type = 'file'
      input.accept = '.xml'
      input.onchange = async () => {
        const file = input.files?.[0]
        if (!file) return
        const result = await openPlcopenFileAsProject(store, await file.text())
        if (result.success && result.data) {
          store.getState().sharedWorkspaceActions.handleOpenProjectResponse(result.data)
          // pending 导入语义：打开即保存，把记录落成正常工程（清除 pending 标记）。
          void executeSaveProject(store, projectPort, capabilities)
          return
        }
        toast({
          title: result.error?.title ?? t('project.xmlImportFailed'),
          description: result.error?.description,
          variant: 'fail',
        })
      }
      input.click()
    })()
  }

  const handleSaveProject = () => {
    if (!isSaving) {
      void executeSaveProject(store, projectPort, capabilities)
    }
  }

  const handleSaveProjectAs = () => {
    if (!isSaving) {
      void executeSaveProjectAs(store, projectPort, capabilities)
    }
  }

  const handleCloseTab = () => {
    handleRemoveTab(selectedTab)
  }

  const handleCloseProject = () => {
    closeProject()
  }

  // Reachable whether or not a device is connected: the modal owns the
  // connection handling, including the case where retrieving means
  // disconnecting from the device currently in use.
  const handleRetrieveProject = () => {
    openModal('retrieve-project', null)
  }

  const canPrint = canExportPdf(project.data.pous)

  const handlePrint = () => {
    if (!canPrint) return
    openModal('export-pdf', null)
  }

  return (
    <MenuPrimitive.Menu>
      <MenuPrimitive.Trigger className={TRIGGER}>{i18n.t('menu:file.label')}</MenuPrimitive.Trigger>
      <MenuPrimitive.Portal>
        <MenuPrimitive.Content sideOffset={16} className={CONTENT}>
          {!capabilities.isNativeApplication && (
            <>
              <MenuPrimitive.Item className={ITEM} onClick={handleNewProject}>
                <span>{i18n.t('menu:file.submenu.newProject')}</span>
              </MenuPrimitive.Item>
              <MenuPrimitive.Item className={ITEM} onClick={handleOpenProject}>
                <span>{i18n.t('menu:file.submenu.openProject')}</span>
                <span className={ACCELERATOR}>{'Ctrl + O'}</span>
              </MenuPrimitive.Item>
              <MenuPrimitive.Separator className={SEPARATOR} />
            </>
          )}
          <MenuPrimitive.Item className={ITEM} onClick={handleSave} disabled={isSaving}>
            <span>{i18n.t('menu:file.submenu.save')}</span>
            <span className={ACCELERATOR}>{'Ctrl + S'}</span>
          </MenuPrimitive.Item>
          <MenuPrimitive.Item className={ITEM} onClick={handleSaveProject} disabled={isSaving}>
            <span>{i18n.t('menu:file.submenu.saveProject')}</span>
            <span className={ACCELERATOR}>{'Ctrl + Shift + S'}</span>
          </MenuPrimitive.Item>
          <MenuPrimitive.Item className={ITEM} onClick={handleSaveProjectAs} disabled={isSaving}>
            <span>{i18n.t('menu:file.submenu.saveAs')}</span>
          </MenuPrimitive.Item>
          <MenuPrimitive.Item className={ITEM} onClick={handleCloseTab}>
            <span>{i18n.t('menu:file.submenu.closeTab')}</span>
            <span className={ACCELERATOR}>{'Ctrl + W'}</span>
          </MenuPrimitive.Item>
          <MenuPrimitive.Separator className={SEPARATOR} />
          <MenuPrimitive.Item className={ITEM} onClick={handleCloseProject}>
            <span>{i18n.t('menu:file.submenu.closeProject')}</span>
            <span className={ACCELERATOR}>{'Ctrl + Shift + W'}</span>
          </MenuPrimitive.Item>
          {isReadmeAvailable && (
            <>
              <MenuPrimitive.Separator className={SEPARATOR} />
              <MenuPrimitive.Item className={ITEM} onClick={() => openModal('project-readme')}>
                <span>README</span>
              </MenuPrimitive.Item>
            </>
          )}
          {(capabilities.hasProjectExport || capabilities.hasProjectImport) && (
            <>
              <MenuPrimitive.Separator className={SEPARATOR} />
              {capabilities.hasProjectExport && (
                <MenuPrimitive.Item className={ITEM} onClick={() => void executeExportPlcopen(store, projectPort)}>
                  <span>{i18n.t('menu:file.submenu.exportToPLCOpenXml')}</span>
                </MenuPrimitive.Item>
              )}
              {capabilities.hasProjectImport && (
                <MenuPrimitive.Item
                  className={ITEM}
                  disabled={isEditingLocked}
                  onClick={() => {
                    if (isEditingLocked) return
                    openModal('confirm-plcopen-import')
                  }}
                >
                  <span>{i18n.t('menu:file.submenu.importFromPLCOpenXml')}</span>
                </MenuPrimitive.Item>
              )}
              {/* web 形态专属：zip 工程包导出/导入 + 直接打开 PLCopen XML（桌面无此需求）。 */}
              {!capabilities.isNativeApplication && capabilities.hasProjectExport && (
                <MenuPrimitive.Item className={ITEM} onClick={() => void handleExportZip()}>
                  <span>{i18n.t('menu:file.submenu.exportProjectZip')}</span>
                </MenuPrimitive.Item>
              )}
              {!capabilities.isNativeApplication && capabilities.hasProjectImport && (
                <MenuPrimitive.Item className={ITEM} onClick={() => void handleImportZip()}>
                  <span>{i18n.t('menu:file.submenu.importProjectZip')}</span>
                </MenuPrimitive.Item>
              )}
              {!capabilities.isNativeApplication && (
                <MenuPrimitive.Item className={ITEM} onClick={() => void handleOpenPlcopenXml()}>
                  <span>{i18n.t('menu:file.submenu.openPlcopenXml')}</span>
                </MenuPrimitive.Item>
              )}
            </>
          )}
          {/* Its own group, after the export items: retrieving is not a save, a
              close, or an export, and sitting inside any of those groups reads
              as a variant of them. */}
          <MenuPrimitive.Separator className={SEPARATOR} />
          <MenuPrimitive.Item className={ITEM} data-testid='menu-retrieve-project' onClick={handleRetrieveProject}>
            <span>{i18n.t('menu:file.submenu.retrieveProject')}</span>
          </MenuPrimitive.Item>
          <MenuPrimitive.Separator className={SEPARATOR} />
          <MenuPrimitive.Item className={ITEM} onClick={() => openModal('page-setup', null)}>
            <span>{i18n.t('menu:file.submenu.pageSetup')}</span>
            <span className={ACCELERATOR}>{'Ctrl + Alt + P'}</span>
          </MenuPrimitive.Item>
          <MenuPrimitive.Item className={ITEM} onClick={handlePrint} disabled={!canPrint}>
            <span>{i18n.t('menu:file.submenu.preview')}</span>
            <span className={ACCELERATOR}>{'Ctrl + Shift + P'}</span>
          </MenuPrimitive.Item>
          <MenuPrimitive.Item className={ITEM} onClick={handlePrint} disabled={!canPrint}>
            <span>{i18n.t('menu:file.submenu.print')}</span>
            <span className={ACCELERATOR}>{'Ctrl + P'}</span>
          </MenuPrimitive.Item>
          <MenuPrimitive.Separator className={SEPARATOR} />
          <MenuPrimitive.Item className={ITEM} disabled={!appUpdate} onClick={() => appUpdate?.checkNow()}>
            <span>{i18n.t('menu:file.submenu.updates')}</span>
          </MenuPrimitive.Item>
          {appUpdate && (
            <MenuPrimitive.CheckboxItem
              className={ITEM}
              checked={autoCheck}
              onCheckedChange={handleToggleAutoCheck}
              onSelect={(event) => event.preventDefault()}
            >
              <span>Check for Updates Automatically</span>
              <MenuPrimitive.ItemIndicator className={ACCELERATOR}>✓</MenuPrimitive.ItemIndicator>
            </MenuPrimitive.CheckboxItem>
          )}
        </MenuPrimitive.Content>
      </MenuPrimitive.Portal>
    </MenuPrimitive.Menu>
  )
}
