/**
 * Web build platform capabilities — UPLC 纯静态 SPA 形态。
 *
 * 上游 `WEB_CAPABILITIES` 是给 Autonomy 云端产品用的（Edge 账号、
 * orchestrator、WebRTC）；我们是"无账号、本地存储"的独立静态托管
 * 形态，所以单独定义一套常量，不改动共享面的上游定义。
 *
 * 键的含义见 `../../shared/ports/platform-capabilities.ts`。
 */

import type { PlatformCapabilities } from '../../shared/ports/platform-capabilities'

export const STATIC_WEB_CAPABILITIES: PlatformCapabilities = {
  isNativeApplication: false,
  // File System Access API 的目录选择器是浏览器原生对话框，但共享 UI
  // 把"原生对话框"特指 Electron dialog——这里仍置 false，新建项目只填名字。
  hasNativeFileDialogs: false,
  hasAuthentication: false,
  hasEdgeAccount: false,
  requiresEdgeAccount: false,
  hasLocalSerialPorts: false,
  hasOrchestratorDevices: false,
  hasLocalVplcTargets: false,
  hasWebRTC: false,
  // rbcpp WASM 会话壳落地：仿真/调试在浏览器内自持（工位 C 改线，
  // simulator-adapter/debugger-adapter 消费 ./wasm 会话）。
  hasInProcessSimulator: true,
  // 置 true 走常规开始界面（新建/最近项目）；存储在 IndexedDB / 目录句柄里。
  hasLocalFilesystem: true,
  hasProjectExport: true,
  hasProjectImport: true,
  hasVersionControl: false,
  hasBranchMerge: false,
  hasAboutDialog: true,
  // basedpyright worker 已打进 bundle，Python POU 的补全可用。
  hasPythonLSP: true,
  // strucpp 的 browser-server worker bundle 经 `?url` 加载，ST 补全/诊断可用。
  hasStLSP: true,
  hasUndoRedoHistory: false,
  hasFileWatcher: false,
  hasAIAssistant: false,
  hasProxiedRuntimeConnection: false,
  hasDirectProgramUpload: false,
  hasPackageManager: false,
  hasEthercat: false,
  debugRelayPollIntervalMs: 1000,
  isDevMode: process.env.NODE_ENV === 'development',
}
