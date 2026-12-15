/**
 * 调试工具栏挂载入口（W3）——App.web.tsx 副作用 import。
 *
 * 职责：
 * 1. 注入 W2 装饰样式（installDebugUiStyles：当前行高亮/断点圆点）；
 * 2. 在页面顶部中央建固定覆盖层容器，渲染 DebugToolbar
 *    （toolbar.tsx 自带 uplc-monaco-editor 监听缓存最近编辑器实例、
 *    断点处理器注册与状态订阅，这里只管挂载）。
 *
 * 幂等：容器已存在则跳过（HMR/重复 import 安全）。
 */

import './debug-ui.css'

import { createElement } from 'react'
import { createRoot } from 'react-dom/client'

import { installDebugUiStyles } from './decorations'
import { DebugToolbar } from './toolbar'

const ROOT_ID = 'uplc-debug-toolbar-root'

function mountDebugToolbar(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(ROOT_ID) !== null) return
  installDebugUiStyles()
  const container = document.createElement('div')
  container.id = ROOT_ID
  document.body.appendChild(container)
  createRoot(container).render(createElement(DebugToolbar))
}

if (typeof window !== 'undefined') {
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', mountDebugToolbar, { once: true })
  } else {
    mountDebugToolbar()
  }
}