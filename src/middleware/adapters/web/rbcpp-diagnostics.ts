/**
 * rbcpp 会话构造错误文本 → 控制台的 StructuredCompileError。
 *
 * rbcpp-wasm 的 Session 构造失败抛出的文本形态（与 rbcpp_ffi 的
 * `rbcpp_last_error` 一致）：
 *
 *     parse failed: <消息1>; <消息2>
 *     check failed: <消息1>; <消息2>
 *     start failed: <消息1>
 *
 * 现状限制（工位 A 的 `diagnostics_message` 只拼 `diagnostic.message`）：
 * 文本里没有 span 行号，所以这里产出的 line/column 落 0（控制台按"无
 * 精确行"渲染）。解析器同时认 rbcpp `Diagnostic::render()` 的 span 形态
 * （`--> <source>:<line>:<column>`）——一旦工位 A 把渲染文本透出来，跳行
 * 能力自动点亮，本文件无需再改。
 */

import type { StructuredCompileError } from '../../shared/ports/types'

const FAILED_PREFIX_RE = /^(parse|check|start) failed:\s*/
/** `Diagnostic::render()` 的 span 行：`  --> <source>:<line>:<column>`。 */
const RENDERED_SPAN_RE = /-->\s*[^:\n]+:(\d+):(\d+)/

/**
 * 把构造错误文本拆成逐条诊断。无法识别前缀（超时、worker 崩溃、已销毁
 * 等传输级错误）时返回空数组——调用方按普通错误消息处理，不造假诊断。
 */
export function parseRbcppDiagnostics(errorText: string): StructuredCompileError[] {
  const match = FAILED_PREFIX_RE.exec(errorText.trim())
  if (!match) {
    return []
  }
  const details = errorText.trim().slice(match[0].length)
  return details
    .split(/;\s*/)
    .map((message) => message.trim())
    .filter((message) => message.length > 0)
    .map((message) => toStructuredCompileError(message))
}

function toStructuredCompileError(message: string): StructuredCompileError {
  const span = RENDERED_SPAN_RE.exec(message)
  // 剥掉尾部的 span/help 行再作为消息主体（当前文本没有，防御性处理）。
  const body = message.replace(/\n\s*(-->|help:).*/g, '').trim()
  return {
    message: body.length > 0 ? body : message,
    line: span ? Number(span[1]) : 0,
    column: span ? Number(span[2]) : 0,
    severity: 'error',
  }
}