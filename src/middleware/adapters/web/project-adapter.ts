/**
 * Web ProjectPort adapter — 浏览器存储版。
 *
 * 存储形态见 `storage/web-project.ts`：IndexedDB 项目（/web/<id>）+
 * File System Access 目录句柄项目（/webdir/<id>）。文件内容的"写什么"
 * 全部复用共享层（`buildProjectFileContent` 出新建内容，
 * `parseRawProjectFiles` 出打开响应），本适配器只做浏览器存储的读写。
 *
 * 不做的事：云端项目（Edge）、文件外部监视。PLCopen XML 的导入导出
 * 用浏览器文件选择/下载实现。
 */

import { buildProjectFileContent } from '@root/backend/shared/project/create-project-files'
import { parseRawProjectFiles } from '@root/backend/shared/utils/parse-project-files'
import type { OpenPLCStore } from '@root/frontend/store'
import { buildProjectResponseFromPlcopenParse } from '@root/frontend/utils/PLC/build-plcopen-project-response'
import { getExtensionFromLanguage, getFolderFromPouType } from '@root/frontend/utils/PLC/pou-file-extensions'
import { serializePouToText } from '@root/frontend/utils/PLC/pou-text-serializer'
import { parsePlcopenXml } from '@root/frontend/utils/PLC/xml-parser'
import type * as PdfJsLib from 'pdfjs-dist'

import type {
  CloudFoldersResult,
  CloudProjectsResult,
  CreatePouParams,
  CreateProjectParams,
  ProjectPort,
  ProjectResponse,
  RawProjectFiles,
  RenamePouParams,
  SaveResult,
  UploadProjectParams,
  UploadProjectResult,
  WriteProjectFiles,
} from '../../shared/ports/project-port'
import type { PLCPou, PLCVariable, RecentProject } from '../../shared/ports/types'
import { t } from './i18n-web'
import { listProjectRecords,putProjectRecord } from './storage/idb'
import {
  collectRawProjectFiles,
  loadRecord,
  parseWebFilePath,
  parseWebPath,
  readRecentProjects,
  readSingleFile,
  removeRecentProject as removeRecentEntry,
  removeRecord,
  requireRecord,
  saveRecord,
  touchRecentProject,
  webProjectPath,
  writeProjectFilesToRecord,
  writeSingleFile,
  PENDING_PLCOPEN_FILE,
} from './storage/web-project'

const CLOUD_UNAVAILABLE: CloudProjectsResult = { status: 'unavailable' }
const CLOUD_UNSUPPORTED: CloudFoldersResult = { status: 'unreachable' }
const CLOUD_UPLOAD_UNSUPPORTED = (): UploadProjectResult => ({
  status: 'failed',
  failure: { reason: 'unreadable', message: t('project.cloudPublishUnsupported') },
})

const CANCELLED = () => ({ title: t('project.cancelledTitle'), description: t('project.cancelledDescription') })

import { newUuid } from '@root/frontend/utils/new-uuid'

function newId(): string {
  return newUuid()
}

export function createWebProjectAdapter(store: OpenPLCStore): ProjectPort {
  /** 当前打开项目的缓存（saveFile/readFileContent 解析裸相对路径用）。 */
  let currentProjectId: string | null = null

  async function readRawProjectFilesFor(path: string): Promise<RawProjectFiles> {
    const record = await loadRecord(path)
    if (!record) {
      return {
        success: false,
        error: { title: t('project.failedToOpen'), description: t('project.unknownProject', { path }) },
      }
    }
    return collectRawProjectFiles(record)
  }

  async function openParsed(path: string): Promise<ProjectResponse> {
    const raw = await readRawProjectFilesFor(path)
    if (!raw.success || !raw.data) {
      return { success: false, error: raw.error }
    }
    const parsed = parseRawProjectFiles(raw.data)
    currentProjectId = parseWebPath(path)?.id ?? null
    const record = await loadRecord(path)
    if (record) touchRecentProject({ name: parsed.meta.name, path })
    return { success: true, data: parsed }
  }

  return {
    // -------------------------------------------------------------------
    // 云相关 — 本构建没有云端通道，全部按"不可用"应答
    // -------------------------------------------------------------------
    listCloudFolders(): Promise<CloudFoldersResult> {
      return Promise.resolve(CLOUD_UNSUPPORTED)
    },
    listRecentCloudProjects(): Promise<CloudProjectsResult> {
      return Promise.resolve(CLOUD_UNAVAILABLE)
    },
    listCloudProjectsInFolder(): Promise<CloudProjectsResult> {
      return Promise.resolve(CLOUD_UNAVAILABLE)
    },
    uploadProjectToCloud(_params: UploadProjectParams): Promise<UploadProjectResult> {
      return Promise.resolve(CLOUD_UPLOAD_UNSUPPORTED())
    },

    // -------------------------------------------------------------------
    // 项目生命周期
    // -------------------------------------------------------------------
    async createProject(params: CreateProjectParams): Promise<ProjectResponse> {
      const id = newId()
      const path = webProjectPath('idb', id)
      const built = buildProjectFileContent({
        name: params.name,
        type: params.type,
        language: (params.language ?? 'st') as 'st' | 'il' | 'ld' | 'sfc' | 'fbd',
        time: params.time ?? new Date().toISOString(),
      })

      const files: Record<string, string> = {}
      files['project.json'] = JSON.stringify(built.project, null, 2)
      files['devices/configuration.json'] = JSON.stringify(built.deviceConfiguration, null, 2)
      files['devices/pin-mapping.json'] = JSON.stringify(built.devicePinMapping, null, 2)
      if (built.libraryManifest !== undefined) files['library.json'] = built.libraryManifest
      for (const pou of built.pous as Array<{
        type: string
        data: {
          name: string
          language: string
          variables: unknown[]
          returnType?: string
          documentation: string
          body: { language: string; value: unknown }
        }
      }>) {
        const flat: PLCPou = {
          name: pou.data.name,
          pouType: pou.type as PLCPou['pouType'],
          interface: { returnType: pou.data.returnType, variables: pou.data.variables as PLCVariable[] },
          body: pou.data.body as PLCPou['body'],
          documentation: pou.data.documentation || undefined,
        }
        const rel = `pous/${getFolderFromPouType(flat.pouType)}/${flat.name}${getExtensionFromLanguage(flat.body.language)}`
        files[rel] = serializePouToText(flat)
      }

      await putProjectRecord({
        id,
        name: params.name,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        files,
        dirHandle: null,
      })

      // 与桌面一致：建完即读回 + 解析，保证 store 拿到的形状完全相同。
      return openParsed(path)
    },

    async openProject(): Promise<ProjectResponse> {
      // File System Access 可用 → 原生式目录选择器打开本地 OpenPLC 工程目录
      // （与 UE SourceDirectory 热重载的工作流是同一类目录）；
      // 否则引导用户从"最近项目"进入（IndexedDB 项目都在那里）。
      if (typeof window.showDirectoryPicker === 'function') {
        try {
          const handle = await window.showDirectoryPicker({ mode: 'readwrite' })
          return openDirectoryHandle(handle)
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') {
            return { success: false, error: CANCELLED() }
          }
          return {
            success: false,
            error: { title: t('project.failedToOpen'), description: String(error) },
          }
        }
      }
      return {
        success: false,
        error: {
          title: t('project.openRecentTitle'),
          description: t('project.noDirectoryPicker'),
        },
      }
    },

    async openProjectByPath(projectPath: string): Promise<ProjectResponse> {
      const raw = await readRawProjectFilesFor(projectPath)
      if (!raw.success || !raw.data) {
        return { success: false, error: raw.error }
      }

      const pending = raw.data.pendingPlcopenSource
      if (pending !== undefined && pending.length > 0) {
        currentProjectId = parseWebPath(projectPath)?.id ?? null
        return {
          success: true,
          data: {
            ...buildProjectResponseFromPlcopenParse(
              parsePlcopenXml(pending, { systemLibraries: store.getState().libraries.system }),
              raw.data.projectPath,
            ),
            wasPendingPlcopenImport: true,
          },
        }
      }

      const parsed = parseRawProjectFiles(raw.data)
      currentProjectId = parseWebPath(projectPath)?.id ?? null
      touchRecentProject({ name: parsed.meta.name, path: projectPath })
      return { success: true, data: { ...parsed, rawLoadedFiles: raw.data.rawLoadedFiles } }
    },

    async saveProject(files: WriteProjectFiles): Promise<SaveResult> {
      try {
        const record = await requireRecord(files.projectPath)
        const writes = [
          { relativePath: 'project.json', content: files.projectJson },
          ...(files.deviceConfig !== undefined
            ? [{ relativePath: 'devices/configuration.json', content: files.deviceConfig }]
            : []),
          ...(files.pinMapping !== undefined
            ? [{ relativePath: 'devices/pin-mapping.json', content: files.pinMapping }]
            : []),
          ...(files.libraryManifest !== undefined ? [{ relativePath: 'library.json', content: files.libraryManifest }] : []),
          ...files.pouFiles,
          ...files.serverFiles,
          ...files.remoteDeviceFiles,
          ...files.dataTypeFiles,
          ...files.hmiFiles,
        ]
        await writeProjectFilesToRecord(record, writes, files.deletions)
        // PLCopen XML 待落地标记：保存即落成正常工程，清标记（否则重开会再走导入分支覆盖已保存内容）。
        if (!record.dirHandle && record.files[PENDING_PLCOPEN_FILE] !== undefined) {
          delete record.files[PENDING_PLCOPEN_FILE]
          await saveRecord(record)
        }
        return { success: true }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : t('project.saveFailed') }
      }
    },

    async saveFile(filePath: string, content: unknown): Promise<SaveResult> {
      try {
        const parsed = parseWebFilePath(filePath)
        const record = parsed
          ? await requireRecord(filePath)
          : currentProjectId
            ? await requireRecord(webProjectPath('idb', currentProjectId))
            : null
        if (!record || !parsed?.rel) {
          return { success: false, error: t('project.cannotResolveFilePath', { path: filePath }) }
        }
        await writeSingleFile(record, parsed.rel, typeof content === 'string' ? content : JSON.stringify(content, null, 2))
        return { success: true }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : t('project.saveFailed') }
      }
    },

    async createPou(params: CreatePouParams): Promise<{ success: boolean; data?: unknown; error?: string }> {
      if (!currentProjectId) return { success: false, error: t('project.noProjectOpen') }
      try {
        const record = await requireRecord(webProjectPath('idb', currentProjectId))
        const folder = getFolderFromPouType(params.pouType)
        const pou: PLCPou = {
          name: params.name,
          pouType: params.pouType,
          interface: { variables: [] },
          body: { language: params.language as PLCPou['body']['language'], value: '' },
        }
        const rel = `pous/${folder}/${params.name}${getExtensionFromLanguage(pou.body.language)}`
        await writeSingleFile(record, rel, serializePouToText(pou))
        return { success: true, data: { filePath: `${webProjectPath('idb', currentProjectId)}/${rel}` } }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : t('project.createPouFailed') }
      }
    },

    async deletePou(filePath: string): Promise<{ success: boolean; error?: string }> {
      const parsed = parseWebFilePath(filePath)
      if (!parsed?.rel) return { success: false, error: t('project.cannotResolvePath', { path: filePath }) }
      try {
        const record = await requireRecord(filePath)
        if (!record.dirHandle) {
          delete record.files[parsed.rel]
          await saveRecord(record)
        }
        return { success: true }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : t('project.deletePouFailed') }
      }
    },

    async renamePou(params: RenamePouParams): Promise<{ success: boolean; data?: unknown; error?: string }> {
      const parsed = parseWebFilePath(params.filePath)
      if (!parsed?.rel) return { success: false, error: t('project.cannotResolvePath', { path: params.filePath }) }
      try {
        const record = await requireRecord(params.filePath)
        const content =
          params.fileContent !== undefined
            ? typeof params.fileContent === 'string'
              ? params.fileContent
              : JSON.stringify(params.fileContent, null, 2)
            : ((await readSingleFile(record, parsed.rel)) ?? '')
        const newRel = parsed.rel.slice(0, parsed.rel.lastIndexOf('/') + 1) + params.newFileName
        await writeSingleFile(record, newRel, content)
        if (!record.dirHandle) {
          delete record.files[parsed.rel]
          await saveRecord(record)
        }
        return {
          success: true,
          data: { filePath: `${webProjectPath(record.dirHandle ? 'dir' : 'idb', record.id)}/${newRel}` },
        }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : t('project.renamePouFailed') }
      }
    },

    async renameProject(_projectId: string, newName: string): Promise<{ success: boolean; name?: string; error?: string }> {
      // 与桌面一致：project.json 的 meta.name 即项目名，保存流程会带走。
      return { success: true, name: newName }
    },

    async pickPath(): Promise<{ success: boolean; path?: string; error?: { title: string; description: string } }> {
      // 「另存为」的目的地选择：File System Access 目录选择器。
      // 选定的目录包成一个新的 /webdir/<id> 记录（saveProject 的既有目录
      // 写回机制接管后续保存）；非 Chromium（无 FSA）明确报错并引导导出。
      if (typeof window.showDirectoryPicker !== 'function') {
        return {
          success: false,
          error: {
            title: t('project.saveAsNeedsChromium'),
            description: t('project.saveAsNeedsChromiumHint'),
          },
        }
      }
      try {
        const handle = await window.showDirectoryPicker({ mode: 'readwrite' })
        const id = newId()
        await putProjectRecord({
          id,
          name: handle.name,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          files: {},
          dirHandle: handle,
        })
        return { success: true, path: webProjectPath('dir', id) }
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          return { success: false, error: CANCELLED() }
        }
        return {
          success: false,
          error: {
            title: t('project.failedToOpen'),
            description: error instanceof Error ? error.message : String(error),
          },
        }
      }
    },

    async getRecentProjects(): Promise<RecentProject[]> {
      return readRecentProjects()
        .filter((entry) => parseWebPath(entry.path) !== null)
        .map((entry) => ({
          name: entry.name,
          path: entry.path,
          lastOpenedAt: '',
          createdAt: '',
        }))
    },

    async removeRecentProject(projectPath: string): Promise<{ success: boolean; error?: string }> {
      removeRecentEntry(projectPath)
      return { success: true }
    },

    async trackRecentProject(projectPath: string): Promise<{ success: boolean; error?: string }> {
      const record = await loadRecord(projectPath)
      touchRecentProject({ name: record?.name ?? projectPath, path: projectPath })
      return { success: true }
    },

    async deleteProject(projectPath: string): Promise<{ success: boolean; error?: string }> {
      try {
        await removeRecord(projectPath)
        removeRecentEntry(projectPath)
        return { success: true }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : t('project.deleteFailed') }
      }
    },

    async readFileContent(filePath: string): Promise<{ success: boolean; content?: string; error?: string }> {
      const parsed = parseWebFilePath(filePath)
      if (!parsed?.rel) return { success: false, error: t('project.cannotResolvePath', { path: filePath }) }
      try {
        const record = await requireRecord(filePath)
        const content = await readSingleFile(record, parsed.rel)
        if (content === null) return { success: false, error: t('project.fileNotFound', { path: parsed.rel }) }
        return { success: true, content }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : t('project.readFailed') }
      }
    },

    async readProjectFiles(projectPath: string): Promise<RawProjectFiles> {
      return readRawProjectFilesFor(projectPath)
    },

    // 文件外部监视：浏览器无此能力（capabilities.hasFileWatcher = false）。
    watchFile: undefined,
    unwatchFile: undefined,
    unwatchAll: undefined,
    onFileExternalChange: undefined,

    getReadme: undefined,
    saveReadme: undefined,

    // -------------------------------------------------------------------
    // PLCopen XML 导入（文件选择器）/ 导出（下载）
    // -------------------------------------------------------------------
    async pickPlcopenImportFile(): Promise<{ success: boolean; content?: string; error?: string }> {
      return pickTextFile('.xml,.plcopen')
    },

    async exportPlcopenFile(
      defaultFileName: string,
      xml: string,
    ): Promise<{ success: boolean; canceled?: boolean; error?: string }> {
      return downloadTextFile(defaultFileName, xml, 'text/xml')
    },

    async exportPdfFile(
      defaultFileName: string,
      bytes: Uint8Array,
    ): Promise<{ success: boolean; canceled?: boolean; error?: string }> {
      return downloadBinaryFile(defaultFileName, bytes, 'application/pdf')
    },

    // PDF 渲染完全复用共享实现（主线程内联 worker，与桌面相同策略）。
    async renderPdf(request: import('../../shared/ports/print-types').PrintRequest): Promise<Uint8Array> {
      const { renderProjectToPdf } = await import('@root/backend/shared/print')
      const { getEmbeddedFontSet } = await import('@root/backend/shared/print/fonts/embedded-font-set')
      return renderProjectToPdf(request, getEmbeddedFontSet())
    },

    async preparePdfPreviewWorker(_pdfjsLib: typeof PdfJsLib): Promise<void> {
      // @ts-expect-error -- pdfjs-dist ships no .d.ts for this deep worker chunk;
      // 与桌面适配器相同的进程内 worker 策略。
      window.pdfjsWorker = await import('pdfjs-dist/build/pdf.worker.min.mjs')
    },
  }

  /** 打开 File System Access 目录句柄项目（新建记录或复用已打开的）。 */
  async function openDirectoryHandle(handle: FileSystemDirectoryHandle): Promise<ProjectResponse> {
    // 校验是 OpenPLC 工程目录
    try {
      await handle.getFileHandle('project.json')
    } catch {
      return {
        success: false,
        error: {
          title: t('project.invalidProjectTitle'),
          description: t('project.invalidProjectDescription'),
        },
      }
    }
    const existing = (await listProjectRecords()).find((r) => r.dirHandle?.name === handle.name) ?? null
    const record = existing ?? {
      id: newId(),
      name: handle.name,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      files: {},
      dirHandle: handle,
    }
    await putProjectRecord(record)
    const response = await openParsed(webProjectPath('dir', record.id))
    if (response.success && response.data) {
      // 目录名往往不等于项目名，用解析结果校正。
      touchRecentProject({ name: response.data.meta.name, path: webProjectPath('dir', record.id) })
    }
    return response
  }
}

// ---------------------------------------------------------------------------
// 浏览器文件助手
// ---------------------------------------------------------------------------

function pickTextFile(accept: string): Promise<{ success: boolean; content?: string; error?: string }> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.onchange = async () => {
      const file = input.files?.[0]
      if (!file) return resolve({ success: false, error: t('project.noFileSelected') })
      resolve({ success: true, content: await file.text() })
    }
    // 取消选择时无任何事件可挂，resolve 保持挂起由调用方自行处理。
    input.click()
  })
}

function downloadBlob(fileName: string, blob: Blob): Promise<{ success: boolean; error?: string }> {
  try {
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = fileName
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
    return Promise.resolve({ success: true })
  } catch (error) {
    return Promise.resolve({ success: false, error: error instanceof Error ? error.message : t('project.downloadFailed') })
  }
}

function downloadTextFile(
  fileName: string,
  text: string,
  mime: string,
): Promise<{ success: boolean; canceled?: boolean; error?: string }> {
  return downloadBlob(fileName, new Blob([text], { type: mime }))
}

function downloadBinaryFile(
  fileName: string,
  bytes: Uint8Array,
  mime: string,
): Promise<{ success: boolean; canceled?: boolean; error?: string }> {
  return downloadBlob(fileName, new Blob([bytes as BlobPart], { type: mime }))
}
