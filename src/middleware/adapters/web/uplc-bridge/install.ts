/**
 * UPLC AI 桥 — 安装入口（App.web.tsx 的一行副作用 import 加载本文件）。
 *
 * 做三件事：
 *   1. 用现有端口组装 window.uplc（createUplcApi + createWindowUplc）；
 *   2. 挂右下角连接状态指示点（点击断开/重连）；
 *   3. 启动 ws-client（静默连 ws://127.0.0.1:62714/uplc，无桥秒败静默）。
 */

import { appStore, editorPorts } from '@root/composition-root.web'

import { getActiveSessionSnapshot } from '../debugger-adapter'
import { isWasmRuntimeLive } from '../wasm'
import { createUplcApi, createWindowUplc, type WindowUplc } from './api'
import { createStatusIndicator } from './indicator'
import { createWsClient, type WsClient } from './ws-client'

declare global {
  interface Window {
    uplc?: WindowUplc
  }
}

const api = createUplcApi({
  getState: () => appStore.getState(),
  openProjectData: (data) => appStore.getState().sharedWorkspaceActions.handleOpenProjectResponse(data),
  closeProject: () => appStore.getState().sharedWorkspaceActions.clearStatesOnCloseProject(),
  projectPort: editorPorts.project,
  compilerPort: editorPorts.compiler,
  simulatorPort: editorPorts.simulator,
  debuggerPort: editorPorts.debugger,
  getActiveSessionSnapshot,
  isWasmLive: isWasmRuntimeLive,
  addLog: (log) => appStore.getState().consoleActions.addLog(log),
})

// 幂等守卫：dev 下 HMR 重求值本模块时不重复挂指示点/起重复连接。
if (!window.uplc) {
  window.uplc = createWindowUplc(api)

  let client: WsClient | null = null
  const indicator = createStatusIndicator(() => {
    if (!client) return
    if (client.getStatus() === 'connected') {
      client.stop()
    } else {
      client.reconnect()
    }
  })

  const mountIndicator = (): void => {
    if (!indicator.el.isConnected) {
      document.body.appendChild(indicator.el)
    }
  }
  if (document.body) {
    mountIndicator()
  } else {
    document.addEventListener('DOMContentLoaded', mountIndicator, { once: true })
  }

  client = createWsClient({
    api,
    onStatus: (status) => indicator.setStatus(status === 'connected' ? 'connected' : 'idle'),
  })
  client.start()
}