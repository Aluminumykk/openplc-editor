/**
 * Web AcceleratorPort adapter — 浏览器键盘事件实现桌面原生菜单的快捷键。
 *
 * 桌面版每个加速器是主进程菜单来的 IPC 事件；这里是 document 级 keydown
 * 监听。订阅方（accelerator-handler）的 effect 会随依赖反复重订阅，
 * 所以每个 on* 注册独立监听器并在退订时精确移除。
 *
 * 浏览器保留键（Ctrl+N 新开窗口等）页面收不到，对应的 on* 保持 no-op。
 */

import type { AcceleratorPort } from '../../shared/ports/accelerator-port'
import type { Unsubscribe } from '../../shared/ports/types'

function isMod(e: KeyboardEvent): boolean {
  return e.ctrlKey || e.metaKey
}

/** 修饰键组合匹配（key 已小写化）。 */
type Binding = (e: KeyboardEvent, key: string) => boolean

function modKey(key: string, extras: { shift?: boolean } = {}): Binding {
  return (e, k) => isMod(e) && k === key && Boolean(e.shiftKey) === Boolean(extras.shift) && !e.altKey
}

export function createWebAcceleratorAdapter(): AcceleratorPort {
  function subscribe(binding: Binding, fire: () => void): Unsubscribe {
    const handler = (e: KeyboardEvent) => {
      // 输入控件里的按键不触发应用级加速器（保存/撤销除外 handled by caller logic upstream）。
      if (binding(e, e.key.toLowerCase())) {
        e.preventDefault()
        fire()
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }

  const noop: Unsubscribe = () => {}

  return {
    onCreateProject: () => noop, // Ctrl+N 被浏览器保留
    onOpenProject: (cb) => subscribe(modKey('o'), cb),
    onOpenRecent: () => noop, // 最近项目列表在开始界面，无全局快捷键
    onSaveProject: (cb) => subscribe(modKey('s'), cb),
    onSaveProjectAs: (cb) => subscribe(modKey('s', { shift: true }), cb),
    onSaveFile: (cb) => subscribe(modKey('s', { shift: true }), cb),
    onRetrieveProject: () => noop,
    onImportPlcopen: (cb) => subscribe(modKey('i'), cb),
    onCloseProject: (cb) => subscribe(modKey('w', { shift: true }), cb),
    onExportProject: (cb) => subscribe(modKey('e'), cb),
    onPrint: (cb) => subscribe(modKey('p'), cb),
    onPageSetup: () => noop,
    onCloseTab: (cb) => subscribe(modKey('w'), cb),
    onDeleteFile: () => noop, // Delete 键在编辑器内有文本语义，不全局拦截
    onFindInProject: (cb) => subscribe(modKey('f'), cb),
    onUndo: (cb) => subscribe(modKey('z'), cb),
    onRedo: (cb) => subscribe(modKey('y'), cb),
    onSwitchPerspective: (cb) => subscribe(modKey('`'), cb),
    onAbout: () => noop,
    onOpenDiagnostics: () => noop,
    onQuitApp: () => noop,
    onRefresh: (cb) => subscribe(modKey('r'), cb),
  }
}
