/**
 * 调试工具栏挂载入口——左侧活动栏插槽版（用户反馈改版）。
 *
 * 形态：workspace-activity-bar 的 Debugger 按钮之下有共享面插槽
 * `[data-uplc-debug-controls]`（default.tsx 一行空容器），本模块把竖排
 * DebugToolbar 渲染进去。原"编辑器顶部浮窗"形态废弃。
 *
 * 时序：工作区打开后插槽才存在——MutationObserver 盯到即挂，幂等。
 */

import './debug-ui.css'

import { createElement } from 'react'
import { createRoot } from 'react-dom/client'

import { installDebugUiStyles } from './decorations'
import { DebugToolbar } from './toolbar'

const SLOT_SELECTOR = '[data-uplc-debug-controls]'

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
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', tryMountWhenSlotReady, { once: true })
  } else {
    tryMountWhenSlotReady()
  }
}
