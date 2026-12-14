/**
 * Web NavigationPort adapter — SPA 无路由器时的导航抽象。
 * 独立模式是单页应用，导航用 location 实现；exitToHost 退回开始页。
 */

import { buildNavigationUrl, type NavigationPort, type NavigationSearch } from '../../shared/ports/navigation-port'

export function createWebNavigationAdapter(): NavigationPort {
  return {
    navigate(path: string, search?: NavigationSearch): void {
      window.location.href = buildNavigationUrl(path, search)
    },

    openInNewWindow(path: string, search?: NavigationSearch): void {
      window.open(buildNavigationUrl(path, search), '_blank', 'noopener,noreferrer')
    },

    exitToHost(): void {
      // 独立静态托管无宿主可退；清掉 query 回到裸应用（调用方已清项目状态）。
      window.location.href = window.location.pathname
    },
  }
}
