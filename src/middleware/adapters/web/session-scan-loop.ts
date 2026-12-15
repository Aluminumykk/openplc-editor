/**
 * 会话扫描循环：按固定周期驱动 `session.step()`，供 web 仿真/调试适配层
 * 共用（桌面侧这件事由固件自己的执行线程干，web 侧由适配层代劳）。
 *
 * - 周期 = 任务的扫描周期（T#xxms），缺省 20ms——与 rbcpp 会话时钟
 *   （cycleTimeMs）取同一数值时，定时器类 POU 按真实时间走。
 * - 单飞保护：上一 tick 未落地时跳过本 tick（RPC 在途不堆积）。
 * - step 失败即"程序崩溃"语义：停循环、回调 onError，由适配层决定
 *   报日志/断连/销毁。
 */

import type { StepResult } from './wasm'

export const DEFAULT_SCAN_PERIOD_MS = 20

export interface ScanLoopDeps {
  /** 驱动一个扫描周期（通常绑会话的 step；会话被换掉时传新闭包）。 */
  step: () => Promise<StepResult>
  /** tick 间隔（ms）。 */
  periodMs: number
  onResult: (result: StepResult) => void
  onError: (error: Error) => void
}

export interface ScanLoop {
  start(): void
  stop(): void
  isRunning(): boolean
}

export function createScanLoop(deps: ScanLoopDeps): ScanLoop {
  let timer: ReturnType<typeof setInterval> | null = null
  let stepping = false

  const stop = (): void => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  const tick = (): void => {
    if (stepping) {
      return
    }
    stepping = true
    deps
      .step()
      .then((result) => {
        deps.onResult(result)
      })
      .catch((error: unknown) => {
        deps.onError(error instanceof Error ? error : new Error(String(error)))
      })
      .finally(() => {
        stepping = false
      })
  }

  return {
    start(): void {
      if (timer !== null) {
        return
      }
      timer = setInterval(tick, deps.periodMs)
    },
    stop,
    isRunning(): boolean {
      return timer !== null
    },
  }
}