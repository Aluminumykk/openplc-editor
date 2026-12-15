/**
 * Web CompilerPort — 编译诊断回指 rbcpp（工位 C 改线）。
 *
 * 浏览器构建没有 arduino/yowasp 工具链，但 rbcpp 的 WASM 会话壳
 * （`./wasm`）在：`createWasmSession` 的构造过程就是"解析 + 语义检查 +
 * 冷启动"，构造成功 = 这份工程在权威运行时（rbcpp）下可编译。于是
 * compileProgram/compileForDebug 走"试编译"：
 *
 *   - 工程数据 → 全量 ST（共享转译器，与桌面 programSt 同源）；
 *   - 试编译成功且落在真实 wasm 运行时（session.isWasm）→
 *     onProgress({stage:'done'}) + {success:true, programSt}；
 *   - 构造失败（WasmSessionError，源码级）→ 拆成 StructuredCompileError
 *     逐条进 onProgress({stage:'error', compileError}) + {success:false}；
 *   - wasm 胶水缺失（createWasmSession 降级 mock，mock 不校验源码、
 *     isWasm=false）→ 维持既有明确报错，绝不拿 mock 冒充"编译通过"。
 *
 * compileToWasm（C/C++ 工具链）维持不支持。
 */

import type { CompileProgramArgs, CompilerPort, DebugCompileArgs } from '../../shared/ports/compiler-port'
import type {
  CompileProgressEvent,
  CompileResult,
  DebugCompileResult,
  PLCProjectData,
  StructuredCompileError,
} from '../../shared/ports/types'
import type { WasmCompileRequest, WasmCompileResult } from '../../shared/ports/wasm-toolchain-types'
import { t } from './i18n-web'
import { resolveProjectContext } from './plc-project-context'
import { parseRbcppDiagnostics } from './rbcpp-diagnostics'
import { fnv1aHex } from './stable-hash'
import { requireRecord, writeSingleFile } from './storage/web-project'
import type { CreateWasmSessionOptions, WasmSession } from './wasm'
import { createWasmSession } from './wasm'

const NOT_AVAILABLE = () => t('compiler.notAvailable')

/** 测试注入口：替换默认会话工厂（jsdom 无 Worker，单测注入 mock/假会话）。 */
export interface WebCompilerAdapterDeps {
  createSession?: (options: CreateWasmSessionOptions) => Promise<WasmSession>
}

interface TrialCompileSuccess {
  ok: true
  /** 试编译用的全量 ST 文本（= 返回给调用方的 programSt）。 */
  programSt: string
}

interface TrialCompileFailure {
  ok: false
  /** 'transpile' = 工程转译失败；'diagnostics' = rbcpp 拒绝；'unavailable' = wasm 不可用（mock 降级）。 */
  kind: 'transpile' | 'diagnostics' | 'unavailable'
  /** 面向用户的错误文本（diagnostics 时 = rbcpp 原始错误文本）。 */
  error: string
  diagnostics: StructuredCompileError[]
}

async function trialCompile(
  projectData: PLCProjectData,
  createSession: (options: CreateWasmSessionOptions) => Promise<WasmSession>,
): Promise<TrialCompileSuccess | TrialCompileFailure> {
  const context = resolveProjectContext(projectData)
  if (context.source === null) {
    return {
      ok: false,
      kind: 'transpile',
      error: context.errors.join('; ') || t('compiler.transpileFailed'),
      diagnostics: [],
    }
  }

  let session: WasmSession
  try {
    session = await createSession({
      source: context.source,
      entry: context.entry,
      cycleTimeMs: context.cycleTimeMs,
    })
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    return { ok: false, kind: 'diagnostics', error: text, diagnostics: parseRbcppDiagnostics(text) }
  }

  // mock 降级 = wasm 胶水缺失：mock 不校验源码，"构造成功"不能当编译通过。
  if (!session.isWasm) {
    try {
      await session.destroy()
    } catch {
      // 已销毁无所谓。
    }
    return { ok: false, kind: 'unavailable', error: NOT_AVAILABLE(), diagnostics: [] }
  }

  try {
    await session.destroy()
  } catch {
    // 试编译会话用完即弃，销毁失败不影响结论。
  }
  return { ok: true, programSt: context.source }
}

/**
 * 把本次检查结果写回工程目录 `.uplc/diagnostics.log`（JSON Lines）——
 * "文件夹即接口"的 AI 交互环：本地 AI 盯这个文件改程序，目录工程每次
 * 检查（Build/Play/桥接 check.run）后刷新。仅目录工程写（IDB 工程无
 * 文件夹可言）；写入失败静默（绝不拖垮编译流程）。
 *
 * 格式契约（UE 侧热重载失败时的同款写入必须照此，见 AGENTS.md「诊断
 * 日志格式」）：每行 {"ts":ISO8601,"src":"rbcpp-web"|"rbcpp-ue","sev":
 * "info"|"error","msg":string,"line"?:number}
 */
async function writeDiagnosticsLog(
  projectPath: string,
  result: TrialCompileSuccess | TrialCompileFailure,
): Promise<void> {
  try {
    const record = await requireRecord(projectPath)
    if (!record.dirHandle) return
    const ts = new Date().toISOString()
    const lines: string[] = []
    if (result.ok) {
      lines.push(JSON.stringify({ ts, src: 'rbcpp-web', sev: 'info', msg: 'check passed' }))
    } else if (result.diagnostics.length > 0) {
      for (const d of result.diagnostics) {
        lines.push(JSON.stringify({ ts, src: 'rbcpp-web', sev: 'error', msg: d.message, line: d.line }))
      }
    } else {
      lines.push(JSON.stringify({ ts, src: 'rbcpp-web', sev: 'error', msg: result.error }))
    }
    await writeSingleFile(record, '.uplc/diagnostics.log', lines.join('\n') + '\n')
  } catch {
    // 日志是旁路，失败不影响编译结果。
  }
}

function emitFailure(result: TrialCompileFailure, onProgress: (event: CompileProgressEvent) => void): void {
  if (result.kind === 'transpile') {
    // 与桌面 compile-program-flow 同型：转译问题走 'st' 阶段 + error 级别。
    onProgress({ stage: 'st', message: result.error, level: 'error' })
    return
  }
  if (result.diagnostics.length > 0) {
    for (const diagnostic of result.diagnostics) {
      onProgress({ stage: 'error', message: diagnostic.message, compileError: diagnostic })
    }
    return
  }
  onProgress({ stage: 'error', message: result.error })
}

export function createWebCompilerAdapter(deps: WebCompilerAdapterDeps = {}): CompilerPort {
  const createSession = deps.createSession ?? createWasmSession

  return {
    async compileProgram(args: CompileProgramArgs, onProgress): Promise<CompileResult> {
      const result = await trialCompile(args.projectData, createSession)
      void writeDiagnosticsLog(args.projectPath, result)
      if (result.ok) {
        // 仿真板目标：桌面编译链在此回 firmwarePath（仿真器固件），活动栏
        // 据此刻 launcher。web 的在进程仿真器（rbcpp WASM）以全量 ST 文本
        // 为固件（SimulatorPort.loadFirmware 契约），同样经 firmwarePath 回传
        // ——字符串语义在两端各自成立，活动栏流程零改动。
        onProgress({
          stage: 'done',
          message: t('compiler.checkPassed'),
          ...(args.isSimulator === true ? { firmwarePath: result.programSt } : {}),
        })
        return { success: true, programSt: result.programSt }
      }
      emitFailure(result, onProgress)
      return { success: false, error: result.error }
    },

    async compileForDebug(
      args: DebugCompileArgs,
      onProgress,
    ): Promise<DebugCompileResult> {
      const result = await trialCompile(args.projectData, createSession)
      void writeDiagnosticsLog(args.projectPath, result)
      if (result.ok) {
        // 桌面这里回编译产物的 MD5；web 独立模式以"全量 ST 文本"为校验对象，
        // FNV-1a（非加密）就是它的稳定指纹，与 debugger 的 verifyMd5 配套。
        return { success: true, md5: fnv1aHex(result.programSt) }
      }
      emitFailure(result, onProgress)
      return { success: false, error: result.error }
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