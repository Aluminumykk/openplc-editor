/**
 * 调试工具栏挂载入口——左侧活动栏插槽版（用户反馈改版）。
 *
 * 形态：workspace-activity-bar 的 Debugger 按钮之下有共享面插槽
 * `[data-uplc-debug-controls]`（default.tsx 一行空容器），本模块把竖排
 * DebugToolbar 渲染进去。原"编辑器顶部浮窗"形态废弃。
 *
 * 时序：工作区打开后插槽才存在——MutationObserver 盯到即挂，幂等。
 *
 * 断点跳页：调试停点在别的 POU 时工具条广播 `uplc-debug-open-pou`
 * {name, line}，这里监听并替它开标签页（复用工程打开的同一套 store
 * 动作：updateTabs/addModel/setEditor/setSelectedTab/setEditorCursor）。
 * 懒 require composition-root.web（debug-session 同型）：模块顶层 import
 * 会在 jsdom 单测里触碰 matchMedia 炸掉。
 */

import './debug-ui.css'

import type { EditorModel } from '@root/frontend/store/slices/editor/types'
import type { TabsProps } from '@root/frontend/store/slices/tabs/types'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'

import { installDebugUiStyles } from './decorations'
import { DebugToolbar } from './toolbar'

const SLOT_SELECTOR = '[data-uplc-debug-controls]'

type CompositionRootModule = typeof import('@root/composition-root.web')

function openPouTab(name: string, line: number | null): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const root = (require('@root/composition-root.web') as CompositionRootModule).appStore.getState()
  const pou = root.project?.data?.pous.find((candidate) => candidate.name === name)
  if (!pou) {
    // 非 POU 节（Types/Configuration）或无该 POU：没有可切的文本页。
    return
  }
  const language = pou.body.language
  const tab: TabsProps = {
    name,
    path: `/data/pous/${pou.pouType}/${name}`,
    elementType: { type: pou.pouType, language } as TabsProps['elementType'],
  }
  const existing = root.editorActions.getEditorFromEditors(name)
  if (!existing) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { CreateEditorObjectFromTab } = require('@root/frontend/store/slices/tabs/utils') as {
      CreateEditorObjectFromTab: (tab: TabsProps) => EditorModel
    }
    const model = CreateEditorObjectFromTab(tab)
    root.editorActions.addModel(model)
    root.editorActions.setEditor(model)
  } else {
    root.editorActions.addModel(existing)
    root.editorActions.setEditor(existing)
  }
  root.tabsActions.updateTabs(tab)
  root.tabsActions.setSelectedTab(name)
  if (line !== null) {
    root.editorActions.setEditorCursor(name, { lineNumber: line, column: 1, offset: 0, target: 'body' })
  }
}

function installOpenPouBridge(): void {
  if (typeof window === 'undefined') return
  window.addEventListener('uplc-debug-open-pou', (event) => {
    const detail = (event as CustomEvent).detail as { name?: string; line?: number | null } | undefined
    if (typeof detail?.name !== 'string' || detail.name.length === 0) return
    openPouTab(detail.name, typeof detail.line === 'number' ? detail.line : null)
  })
}

function mountDebugToolbar(): void {
  if (typeof document === 'undefined') return
  const slot = document.querySelector(SLOT_SELECTOR)
  if (slot === null || slot.getAttribute('data-uplc-mounted') === '1') return
  slot.setAttribute('data-uplc-mounted', '1')
  installDebugUiStyles()
  createRoot(slot).render(createElement(DebugToolbar))
}

function tryMountWhenSlotReady(): void {
  mountDebugToolbar()
  if (typeof MutationObserver === 'undefined') return
  const observer = new MutationObserver(() => {
    if (document.querySelector(SLOT_SELECTOR)?.getAttribute('data-uplc-mounted') === '1') {
      observer.disconnect()
      return
    }
    mountDebugToolbar()
  })
  observer.observe(document.body, { childList: true, subtree: true })
}

if (typeof window !== 'undefined') {
  installOpenPouBridge()
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', tryMountWhenSlotReady, { once: true })
  } else {
    tryMountWhenSlotReady()
  }
}
