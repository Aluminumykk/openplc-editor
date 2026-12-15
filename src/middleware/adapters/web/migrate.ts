/**
 * IDB 工程 → 本地文件夹工程迁移（1e 工位 C）。
 *
 * 把 `/web/<id>` 项目（文件全量存在 record.files 里，用户看不见摸不着）
 * 迁成 `/webdir/<id>` 项目：files 逐个写入用户选定的目录（File System
 * Access 句柄），创建/复用目录记录，然后删除旧 IDB 记录。
 *
 * 失败语义：
 * - 写盘中途失败 → 已写文件残留在目录里，旧 IDB 记录保留（不删），
 *   reject 并说明；
 * - 句柄无读写权限（NotAllowedError / SecurityError）→ 原样透传，
 *   由调用方按权限引导提示。
 *
 * 写盘逻辑与 `storage/web-project.ts` 的 writeTextFileToDir 同构
 * （那边未导出，此处镜像一份；改一处需同步另一处）。
 *
 * 测试注入：idb 四函数与 newId 均可经 deps 替换（参照 wasm/client.ts
 * 的依赖注入风格），默认绑定真实现。
 */

import { newUuid } from '@root/frontend/utils/new-uuid'

import {
  deleteProjectRecord,
  getProjectRecord,
  listProjectRecords,
  putProjectRecord,
  type WebProjectRecord,
} from './storage/idb'
import { webProjectPath } from './storage/web-project'

/** 测试注入口：缺省项绑定真实现。 */
export interface MigrateProjectDeps {
  getProjectRecord?: (id: string) => Promise<WebProjectRecord | undefined>
  listProjectRecords?: () => Promise<WebProjectRecord[]>
  putProjectRecord?: (record: WebProjectRecord) => Promise<unknown>
  deleteProjectRecord?: (id: string) => Promise<undefined>
  newId?: () => string
}

/** 与 web-project.ts 的 writeTextFileToDir 同构（那边未导出）。 */
async function writeTextFileToDir(root: FileSystemDirectoryHandle, rel: string, content: string): Promise<void> {
  const parts = rel.split('/').filter(Boolean)
  let dir = root
  for (const part of parts.slice(0, -1)) {
    dir = await dir.getDirectoryHandle(part, { create: true })
  }
  const file = await dir.getFileHandle(parts[parts.length - 1], { create: true })
  const writable = await file.createWritable()
  await writable.write(content)
  await writable.close()
}

function isPermissionError(error: unknown): boolean {
  return error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')
}

/**
 * 把 IDB 项目迁成本地文件夹项目。
 *
 * @param recordId 旧 `/web/<id>` 项目的记录 id。
 * @param handle   目标目录句柄（调用方经 showDirectoryPicker 取得）。
 * @returns 新路径 `/webdir/<id>`。
 */
export async function migrateProjectToFolder(
  recordId: string,
  handle: FileSystemDirectoryHandle,
  deps: MigrateProjectDeps = {},
): Promise<string> {
  const get = deps.getProjectRecord ?? getProjectRecord
  const list = deps.listProjectRecords ?? listProjectRecords
  const put = deps.putProjectRecord ?? putProjectRecord
  const del = deps.deleteProjectRecord ?? deleteProjectRecord
  const makeId = deps.newId ?? newUuid

  const record = await get(recordId)
  if (!record) {
    throw new Error(`Unknown project: ${recordId}`)
  }
  if (record.dirHandle) {
    throw new Error(`Project ${recordId} is already a folder project`)
  }

  // 写盘：中途失败时已写文件残留、旧记录保留（不删），reject 说明原因。
  // 权限类错误原样透传——调用方要按"重新授权"引导，包一层反而丢信息。
  try {
    for (const [rel, content] of Object.entries(record.files)) {
      await writeTextFileToDir(handle, rel, content)
    }
  } catch (error) {
    if (isPermissionError(error)) {
      throw error
    }
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Migration failed while writing files to the folder (${reason}). ` +
        `Files written so far remain in the folder; the original project ${recordId} is kept.`,
    )
  }

  // 复用惯例与 project-adapter.openDirectoryHandle 一致：按目录名找已有记录。
  const existing = (await list()).find((entry) => entry.dirHandle?.name === handle.name) ?? null
  const now = new Date().toISOString()
  let target: WebProjectRecord
  if (existing) {
    existing.dirHandle = handle // 刷新句柄（权限可能重新授过）
    existing.files = {}
    existing.updatedAt = now
    target = existing
  } else {
    target = {
      id: makeId(),
      name: handle.name,
      createdAt: now,
      updatedAt: now,
      files: {},
      dirHandle: handle,
    }
  }
  await put(target)

  // 旧 IDB 记录最后删——新记录落库成功才删，失败时旧工程还在。
  if (target.id !== recordId) {
    await del(recordId)
  }
  return webProjectPath('dir', target.id)
}