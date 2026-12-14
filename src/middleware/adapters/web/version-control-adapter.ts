/**
 * Web VersionControlPort — 版本控制是云端项目能力（capabilities 已关），
 * 所有分支/提交方法按"未登录"应答；图形 diff 是纯函数，本地可用，直接
 * 委托共享实现（PLCopen 导入对比等本地流程会用到）。
 */

import { computeGraphicalDiff as computeSharedGraphicalDiff } from '@root/backend/shared/utils/graphical-diff'

import type { VersionControlPort } from '../../shared/ports/version-control-port'
import { t } from './i18n-web'

function unavailable<T>(): Promise<T> {
  return Promise.reject(new Error(t('versionControl.notAvailable')))
}

export function createWebVersionControlAdapter(): VersionControlPort {
  return {
    listBranches: () => unavailable(),
    createBranch: () => unavailable(),
    deleteBranch: () => unavailable(),
    switchBranch: () => unavailable(),
    previewSwitchCarry: () => unavailable(),
    listCommits: () => unavailable(),
    createCommit: () => unavailable(),
    getCommitFiles: () => unavailable(),
    restoreCommit: () => unavailable(),
    getChanges: () => unavailable(),
    discardChanges: () => unavailable(),
    listStashes: () => unavailable(),
    createStash: () => unavailable(),
    applyStash: () => unavailable(),
    popStash: () => unavailable(),
    dropStash: () => unavailable(),
    computeGraphicalDiff: (originalContent, currentContent, filePath) =>
      computeSharedGraphicalDiff(originalContent, currentContent, filePath),
  }
}
