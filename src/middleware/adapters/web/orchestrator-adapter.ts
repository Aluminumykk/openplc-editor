/**
 * Web OrchestratorPort stub — orchestrator 设备群是 Autonomy 云端能力，
 * 本构建没有该通道（capabilities.hasOrchestratorDevices = false）。
 */

import type { OrchestratorInfo, OrchestratorPort } from '../../shared/ports/orchestrator-port'

export function createWebOrchestratorAdapter(): OrchestratorPort {
  return {
    async listOrchestrators(): Promise<OrchestratorInfo[]> {
      return []
    },
  }
}
