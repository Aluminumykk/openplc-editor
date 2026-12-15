/**
 * rbcpp 构造错误文本 → StructuredCompileError 解析单测。
 */

import { parseRbcppDiagnostics } from '../rbcpp-diagnostics'

describe('parseRbcppDiagnostics', () => {
  it('parse failed：按 "; " 拆条，line/column 落 0（文本无 span）', () => {
    const diagnostics = parseRbcppDiagnostics('parse failed: expected END_PROGRAM; unknown type NOSUCHTYPE')
    expect(diagnostics).toHaveLength(2)
    expect(diagnostics[0]).toEqual({ message: 'expected END_PROGRAM', line: 0, column: 0, severity: 'error' })
    expect(diagnostics[1].message).toBe('unknown type NOSUCHTYPE')
  })

  it('check failed / start failed 同型', () => {
    expect(parseRbcppDiagnostics('check failed: bad')[0].message).toBe('bad')
    expect(parseRbcppDiagnostics('start failed: no entry program')[0].message).toBe('no entry program')
  })

  it('消息带 Diagnostic::render() 的 span 行 → 提取行号列号', () => {
    const diagnostics = parseRbcppDiagnostics('check failed: unknown type NOSUCHTYPE\n  --> <memory>:3:12')
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0].line).toBe(3)
    expect(diagnostics[0].column).toBe(12)
    // 消息主体剥掉 span 行。
    expect(diagnostics[0].message).toBe('unknown type NOSUCHTYPE')
  })

  it('传输级错误（无前缀）→ 空数组，不造假诊断', () => {
    expect(parseRbcppDiagnostics('调用 step 超时（10000ms），worker 已终止')).toEqual([])
    expect(parseRbcppDiagnostics('worker 崩溃：oom')).toEqual([])
    expect(parseRbcppDiagnostics('会话已销毁')).toEqual([])
  })

  it('空消息不产出条目', () => {
    expect(parseRbcppDiagnostics('parse failed: ')).toEqual([])
  })
})