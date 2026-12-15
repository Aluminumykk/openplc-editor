/**
 * 稳定非加密哈希（FNV-1a 32 位）——调试协议的 MD5 替身。
 *
 * 桌面调试流程用 MD5 校验"编辑器里的程序 == 目标上跑的程序"。web 独立
 * 模式没有编译产物文件可哈希，会话源文本（全量 ST）就是校验对象；这里用
 * FNV-1a 出 8 位 hex，只要求同文本必同值、异文本大概率异值——不做任何
 * 安全承诺，调用方也不得把它当加密摘要用。
 */

const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193

export function fnv1a32(text: string): number {
  let hash = FNV_OFFSET_BASIS
  // UTF-8 编码后逐字节滚动（TextEncoder 在浏览器与 jsdom 都可用的最小面）。
  const bytes = new TextEncoder().encode(text)
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, FNV_PRIME) >>> 0
  }
  return hash >>> 0
}

/** FNV-1a 32 位的 8 位零填充 hex（与桌面 MD5 字符串同宽，便于 UI 复用）。 */
export function fnv1aHex(text: string): string {
  return fnv1a32(text).toString(16).padStart(8, '0')
}