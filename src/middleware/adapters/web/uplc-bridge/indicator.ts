/**
 * UPLC AI 桥 — 连接状态指示点：页面右下角固定小圆点。
 * 灰 = 无桥（未连接），绿 = 已连；点击 = 断开 / 重连。
 * 纯内联样式（不占 CSS 文件），DOM 由 install.ts 挂到 body。
 */

export interface StatusIndicator {
  el: HTMLElement
  setStatus(status: 'idle' | 'connected'): void
}

const GRAY = '#9ca3af'
const GREEN = '#22c55e'

export function createStatusIndicator(onClick: () => void): StatusIndicator {
  const el = document.createElement('div')
  el.setAttribute('role', 'button')
  el.setAttribute('aria-label', 'UPLC AI 桥')
  el.style.cssText = [
    'position:fixed',
    'right:12px',
    'bottom:12px',
    'width:10px',
    'height:10px',
    'border-radius:50%',
    `background:${GRAY}`,
    'cursor:pointer',
    'z-index:99999',
  ].join(';')

  const setStatus = (status: 'idle' | 'connected'): void => {
    el.style.background = status === 'connected' ? GREEN : GRAY
    el.title = status === 'connected' ? 'UPLC AI 桥：已连接（点击断开）' : 'UPLC AI 桥：未连接（点击重连）'
  }
  setStatus('idle')

  el.addEventListener('click', onClick)
  return { el, setStatus }
}