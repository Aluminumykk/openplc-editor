/**
 * 工程压缩包（.zip）导出/导入的 UI 流程层——工位 A 模块（zip-project.ts）与
 * 编辑器菜单之间的胶水。放在 adapter 层而非 frontend/services：它是 web
 * 形态专属（桌面有文件系统，不需要这套），且需要直接读写 web 存储记录。
 */

import { newUuid } from '@root/frontend/utils/new-uuid'

import type { RawProjectFile, RawProjectFiles } from '../../shared/ports/project-port'
import { t } from './i18n-web'
import { putProjectRecord } from './storage/idb'
import { touchRecentProject, webProjectPath } from './storage/web-project'
import { exportProjectZip,importProjectZip } from './zip-project'

/** 把 readProjectFiles 的结果摊平成 相对路径→内容 的映射（压缩包目录结构 = 工程结构）。 */
function flattenRawFiles(raw: RawProjectFiles): Record<string, string> {
  const data = raw.data
  if (!data) throw new Error(t('zip.exportFailed', { error: 'empty' }))
  const files: Record<string, string> = {
    'project.json': data.projectJson,
    'devices/configuration.json': data.deviceConfig,
    'devices/pin-mapping.json': data.pinMapping,
  }
  if (data.libraryManifest) files['library.json'] = data.libraryManifest
  const buckets: RawProjectFile[][] = [
    data.pouFiles,
    data.serverFiles,
    data.remoteDeviceFiles,
    data.dataTypeFiles,
    data.hmiFiles,
  ]
  for (const bucket of buckets) {
    for (const file of bucket) files[file.relativePath] = file.content
  }
  return files
}

/** 文件选择器取 .zip（返回字节；取消时 resolve null）。 */
function pickZipFile(): Promise<ArrayBuffer | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.zip'
    input.onchange = async () => {
      const file = input.files?.[0]
      resolve(file ? await file.arrayBuffer() : null)
    }
    input.click()
  })
}

/** 导出工程（按路径读全量文件 → 打包下载）。
 * projectPort 由调用方传入（避免本模块反向依赖 platform provider）。
 */
export async function exportProjectZipByPath(
  readProjectFiles: (path: string) => Promise<RawProjectFiles>,
  projectPath: string,
  projectName: string,
): Promise<void> {
  const raw = await readProjectFiles(projectPath)
  const files = flattenRawFiles(raw)
  await exportProjectZip(files, projectName)
}

/** 导入 .zip 为新工程：解包 → 建 IDB 记录 → 返回新工程路径（调用方负责打开）。 */
export async function importProjectZipAsProject(zipData: ArrayBuffer, zipFileName: string): Promise<string> {
  const { files, projectName } = await importProjectZip(zipData, { zipFileName })
  const id = newUuid()
  await putProjectRecord({
    id,
    name: projectName,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    files,
    dirHandle: null,
  })
  const path = webProjectPath('idb', id)
  touchRecentProject({ name: projectName, path })
  return path
}

export { pickZipFile }
