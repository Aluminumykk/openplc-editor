/**
 * Web platform ports — 浏览器版平台组装根，对应桌面的
 * `../../editor-platform.ts`（createEditorPorts）。
 *
 * 只组装浏览器形态可用的端口；云端/桌面专属端口（edgeAccount、
 * editSession、appUpdate、runtimeProvisioning、packages、esi、hmiPreview、
 * ethercat*、ai）按 PlatformPorts 的可选约定直接省略。
 */

import type { OpenPLCStore } from '@root/frontend/store'

import type { PlatformPorts } from '../../shared/providers/types'
import { createWebAcceleratorAdapter } from './accelerator-adapter'
import { createWebCompilerAdapter } from './compiler-adapter'
import { createWebDebuggerAdapter } from './debugger-adapter'
import { createWebDeviceAdapter } from './device-adapter'
import { createWebLibraryAdapter } from './library-adapter'
import { createWebNavigationAdapter } from './navigation-adapter'
import { createWebOrchestratorAdapter } from './orchestrator-adapter'
import { createWebProjectAdapter } from './project-adapter'
import { createWebRuntimeAdapter } from './runtime-adapter'
import { createWebSimulatorAdapter } from './simulator-adapter'
import { createWebStlibSourceAdapter } from './stlib-source-adapter'
import { createWebSystemAdapter } from './system-adapter'
import { createWebThemeAdapter } from './theme-adapter'
import { createWebVersionControlAdapter } from './version-control-adapter'
import { STATIC_WEB_CAPABILITIES } from './web-capabilities'
import { createWebWindowAdapter } from './window-adapter'

export function createWebPorts(store: OpenPLCStore): PlatformPorts {
  return {
    compiler: createWebCompilerAdapter(),
    runtime: createWebRuntimeAdapter(),
    debugger: createWebDebuggerAdapter(),
    simulator: createWebSimulatorAdapter(),
    project: createWebProjectAdapter(store),
    device: createWebDeviceAdapter(),
    orchestrator: createWebOrchestratorAdapter(),
    system: createWebSystemAdapter(),
    window: createWebWindowAdapter(),
    accelerator: createWebAcceleratorAdapter(),
    theme: createWebThemeAdapter(),
    versionControl: createWebVersionControlAdapter(),
    navigation: createWebNavigationAdapter(),
    library: createWebLibraryAdapter(),
    stlibSource: createWebStlibSourceAdapter(),
    capabilities: { ...STATIC_WEB_CAPABILITIES, isDevMode: process.env.NODE_ENV === 'development' },
  }
}
