/**
 * Web CompilerPort stub — 浏览器构建不带 arduino/yowasp 工具链。
 * 编译诊断将来回指 UE 内的 rbcpp（宿主桥），这里先给出明确错误而不是
 * 让调用方挂起。capabilities 里 hasDirectProgramUpload=false，
 * 相关 UI 入口已隐藏。
 */

import type { CompileProgramArgs, CompilerPort, DebugCompileArgs } from '../../shared/ports/compiler-port'
import type { WasmCompileRequest, WasmCompileResult } from '../../shared/ports/wasm-toolchain-types'
import { t } from './i18n-web'

const NOT_AVAILABLE = () => t('compiler.notAvailable')

export function createWebCompilerAdapter(): CompilerPort {
  return {
    async compileProgram(_args: CompileProgramArgs, onProgress) {
      onProgress({ stage: 'error', message: NOT_AVAILABLE() })
      return { success: false, error: NOT_AVAILABLE() }
    },

    async compileForDebug(_args: DebugCompileArgs, _onProgress) {
      return { success: false, error: NOT_AVAILABLE() }
    },

    compileToWasm(_request: WasmCompileRequest): Promise<WasmCompileResult> {
      return Promise.resolve({
        ok: false,
        error: NOT_AVAILABLE(),
        stats: { units: 0, cached: 0 },
        diagnostics: [],
      })
    },
  }
}
