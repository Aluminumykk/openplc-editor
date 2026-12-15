import '@xyflow/react/dist/style.css'
import 'tailwindcss/tailwind.css'
import './backend/shared/styles/globals.css'
// TIA Portal 风格皮肤：覆盖 --primary-* 调色板（须在 globals 之后引入）
import './tia-theme.web.css'
// Monaco language + theme registrations — same side-effect boot import as the
// desktop App.tsx; every Monaco editor in the app sees the OpenPLC themes.
import './frontend/components/_features/[workspace]/editor/monaco/configs'
import './middleware/adapters/web/uplc-bridge/install'
import './middleware/adapters/web/debug-ui/mount'

import pyrightWorkerUrl from 'browser-basedpyright/dist/pyright.worker.js?url'
import { useEffect, useState } from 'react'

import { appStore, editorPorts } from './composition-root.web'
import { setPythonLspWorkerUrl } from './frontend/components/_features/[workspace]/editor/monaco/python-lsp'
import { AppLayout } from './frontend/components/_templates/app-layout'
import { getLanguage, i18n } from './frontend/locales/i18n'
import { StartScreen } from './frontend/screens/start-screen'
import { WorkspaceScreen } from './frontend/screens/workspace-screen'
import { bootStLsp } from './frontend/services/st-lsp/boot'
import { OpenPLCStoreProvider, useOpenPLCStore } from './frontend/store'
import { PlatformProvider } from './middleware/shared/providers'

/**
 * 库水合 — 与桌面 App.tsx 同逻辑：启动时加载全部 .stlib（内置+用户安装），
 * 库变化时重取。错误只进 console，store 从空库起步渐进渲染。
 */
const hydrateLibraries = () => {
  Promise.all([editorPorts.library.loadAll(), editorPorts.library.listInstalled()])
    .then(([archives, installed]) => appStore.getState().libraryActions.applyInstalledLibraries(archives, installed))
    .catch((err) => {
      console.error('Failed to load .stlib libraries:', err)
    })
}
hydrateLibraries()
editorPorts.library.onLibrariesChanged(() => hydrateLibraries())

// Python LSP worker URL（懒启动，Monaco 挂载时才真正拉起）。
setPythonLspWorkerUrl(pyrightWorkerUrl)

// 预热 STruC++ LSP worker：首个 ST POU 打开即有补全和诊断。
void import('monaco-editor').then((monaco) => {
  bootStLsp(appStore, editorPorts, monaco)
})

if (process.env.OPENPLC_E2E_DEBUG_SEAM === '1') {
  void import('./frontend/services/testing/debug-session-seam').then(({ installDebugSessionSeam }) => {
    installDebugSessionSeam(appStore, window)
  })
}

function AppContent() {
  const {
    project: {
      meta: { path },
    },
  } = useOpenPLCStore()

  // 浏览器没有原生菜单需要同步（桌面的 setMenuProjectOpen /
  // setMenuDebuggerActive / setRuntimeIpAddress / setProjectPath 都是
  // 主进程菜单与 ESI 端口的配套，web 端口集里没有这些机制）。

  return (
    <PlatformProvider ports={editorPorts}>
      <AppLayout>{path === '' ? <StartScreen /> : <WorkspaceScreen />}</AppLayout>
    </PlatformProvider>
  )
}

/** 当前语言（订阅 i18n 切换事件；菜单里调 setLanguage 后触发）。 */
function useCurrentLanguage() {
  const [language, setLanguageState] = useState(getLanguage)
  useEffect(() => {
    const handleChange = () => setLanguageState(getLanguage())
    i18n.on('languageChanged', handleChange)
    return () => {
      i18n.off('languageChanged', handleChange)
    }
  }, [])
  return language
}

export default function App() {
  const language = useCurrentLanguage()
  return (
    <OpenPLCStoreProvider store={appStore}>
      {/* key 随语言变：重挂载界面树，让直接 i18n.t() 的组件（含 memo 组件）都按新语言重渲染；
          store 在组件树外，项目/标签/编辑器状态不丢。 */}
      <AppContent key={language} />
    </OpenPLCStoreProvider>
  )
}
