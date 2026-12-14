/**
 * Web 构建的 composition root — 对应桌面的 `../composition-root.ts`，
 * 只是端口组装换成 `createWebPorts`。
 */

import { createOpenPLCStore } from './frontend/store'
import { createWebPorts } from './middleware/adapters/web/web-platform'

export const appStore = createOpenPLCStore()
export const editorPorts = createWebPorts(appStore)
