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

// ---------------------------------------------------------------------------
// ⚡ 快速自测（临时测试 API；调试用，后续可拆）
//
// 点按钮或带 ?uplc-autotest=1 打开页面 → 走 uplc-bridge 的 debug.selftest：
// 开仿真 → 开始调试 → 载入工程持久化断点（debugBreakpoints）→ 多次继续 →
// 求值 → 收工，trace 渲染到右下角固定面板（也是自动化读数的锚点）。
// 断点在项目里配（调试条打的断点已随工程持久化，或手编 project.json）。
// ---------------------------------------------------------------------------

interface WindowUplcLike {
  invoke(method: string, params?: unknown): Promise<unknown>
}

function selfTestPanel(): { btn: HTMLButtonElement; pre: HTMLPreElement } {
  let btn = document.getElementById('uplc-selftest-btn') as HTMLButtonElement | null
  let pre = document.getElementById('uplc-selftest-result') as HTMLPreElement | null
  if (btn === null) {
    btn = document.createElement('button')
    btn.id = 'uplc-selftest-btn'
    btn.textContent = '⚡自测'
    btn.title = '快速自测：开仿真 → 调试 → 工程断点跑 5 周期（uplc debug.selftest）'
    btn.style.cssText =
      'position:fixed;right:12px;bottom:48px;z-index:99;padding:4px 10px;border-radius:6px;' +
      'border:1px solid rgba(34,197,94,.55);background:rgba(17,24,39,.92);color:#4ade80;' +
      'font-size:12px;cursor:pointer;'
    document.body.appendChild(btn)
  }
  if (pre === null) {
    pre = document.createElement('pre')
    pre.id = 'uplc-selftest-result'
    pre.style.cssText =
      'position:fixed;right:12px;top:56px;max-width:46vw;max-height:70vh;overflow:auto;' +
      'background:rgba(17,24,39,.95);color:#9fd18b;font-size:11px;line-height:1.5;' +
      'padding:10px;border-radius:8px;z-index:99;display:none;white-space:pre-wrap;'
    document.body.appendChild(pre)
  }
  return { btn, pre }
}

let selfTestRunCount = 0

async function runSelfTest(): Promise<void> {
  const { pre } = selfTestPanel()
  const uplc = (window as unknown as { uplc?: WindowUplcLike }).uplc
  selfTestRunCount += 1
  const header = `#${selfTestRunCount} · ${new Date().toLocaleTimeString()}`
  if (uplc === undefined) {
    pre.style.display = 'block'
    pre.textContent = `${header}\nwindow.uplc 不可用（uplc-bridge 未安装）`
    return
  }
  pre.style.display = 'block'
  pre.textContent = `${header} · 运行中…`
  try {
    const result = await uplc.invoke('debug.selftest', { cycles: 5 })
    pre.textContent = `${header}\n${JSON.stringify(result, null, 2)}`
  } catch (error) {
    pre.textContent = `${header}\n自测失败: ${error instanceof Error ? error.message : String(error)}`
  }
}

function installSelfTestButton(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const { btn } = selfTestPanel()
  btn.addEventListener('click', () => {
    void runSelfTest()
  })
}

/** ?uplc-autotest=1：等工程打开后自动跑一次（自动化验证用，免点击）。 */
function installAutoTest(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  if (!window.location.search.includes('uplc-autotest')) return
  const timer = window.setInterval(() => {
    const uplc = (window as unknown as { uplc?: WindowUplcLike }).uplc
    if (uplc === undefined) return
    uplc
      .invoke('state.get')
      .then((state) => {
        const project = (state as { project?: { open?: boolean } }).project
        if (project?.open !== true) return
        window.clearInterval(timer)
        return runSelfTest()
      })
      .catch(() => undefined)
  }, 1000)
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
  installSelfTestButton()
  installAutoTest()
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', tryMountWhenSlotReady, { once: true })
  } else {
    tryMountWhenSlotReady()
  }
}
