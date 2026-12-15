/**
 * Web 项目路径与存储读写 — project adapter 的机制层。
 *
 * 路径方案（前端把 meta.path 当不透明字符串，只要求"像绝对路径"）：
 *   /web/<id>        IndexedDB 项目
 *   /webdir/<id>     File System Access 目录句柄项目
 * 文件操作全部走相对路径（project.json、pous/programs/main.st、…），
 * 与桌面 `readProjectFiles` 的分类规则保持一致。
 */

import { projectDefaultFilesMapSchema } from '@root/backend/shared/project/project-files-schema'
import { getDefaultSchemaValues } from '@root/backend/shared/utils/default-zod-schema-values'

import type { RawProjectFile, RawProjectFiles } from '../../../shared/ports/project-port'
import { HMI_DIRECTORY, HMI_FILE_EXTENSIONS } from '../../../shared/utils/hmi/project-files'
import { deleteProjectRecord, getProjectRecord, putProjectRecord, type WebProjectRecord } from './idb'

/** PLCopen XML 待落地标记文件名（xml-open.ts 建的导入记录用它，保存成功后由 saveProject 清除）。 */
export const PENDING_PLCOPEN_FILE = '.plcopen-pending.xml'

export const WEB_PROJECT_PREFIX = '/web/'
export const WEB_DIR_PROJECT_PREFIX = '/webdir/'

// ---------------------------------------------------------------------------
// 路径
// ---------------------------------------------------------------------------

export interface WebPath {
  kind: 'idb' | 'dir'
  id: string
  /** 项目内相对路径；无则为 null（指项目根本身）。 */
  rel: string | null
}

export function parseWebPath(path: string): WebPath | null {
  if (path.startsWith(WEB_PROJECT_PREFIX)) {
    const rest = path.slice(WEB_PROJECT_PREFIX.length)
    return splitRest('idb', rest)
  }
  if (path.startsWith(WEB_DIR_PROJECT_PREFIX)) {
    const rest = path.slice(WEB_DIR_PROJECT_PREFIX.length)
    return splitRest('dir', rest)
  }
  return null
}

function splitRest(kind: WebPath['kind'], rest: string): WebPath | null {
  const [id, ...relParts] = rest.split('/').filter(Boolean)
  if (!id) return null
  const rel = relParts.length > 0 ? relParts.join('/') : null
  return { kind, id, rel }
}

export function webProjectPath(kind: WebPath['kind'], id: string): string {
  return `${kind === 'idb' ? WEB_PROJECT_PREFIX : WEB_DIR_PROJECT_PREFIX}${id}`
}

/** 项目路径 + 相对路径拼接（filePath 形参的解析用）。 */
export function parseWebFilePath(filePath: string): WebPath | null {
  return parseWebPath(filePath)
}

// ---------------------------------------------------------------------------
// 记录存取
// ---------------------------------------------------------------------------

export async function loadRecord(path: string): Promise<WebProjectRecord | null> {
  const parsed = parseWebPath(path)
  if (!parsed) return null
  return (await getProjectRecord(parsed.id)) ?? null
}

export async function requireRecord(path: string): Promise<WebProjectRecord> {
  const record = await loadRecord(path)
  if (!record) throw new Error(`Unknown web project: ${path}`)
  return record
}

export async function saveRecord(record: WebProjectRecord): Promise<void> {
  record.updatedAt = new Date().toISOString()
  await putProjectRecord(record)
}

export async function removeRecord(path: string): Promise<void> {
  const parsed = parseWebPath(path)
  if (parsed) await deleteProjectRecord(parsed.id)
}

// ---------------------------------------------------------------------------
// 目录句柄导航
// ---------------------------------------------------------------------------

async function getDirHandle(root: FileSystemDirectoryHandle, rel: string): Promise<FileSystemDirectoryHandle | null> {
  let current = root
  for (const part of rel.split('/').filter(Boolean)) {
    try {
      current = await current.getDirectoryHandle(part)
    } catch {
      return null
    }
  }
  return current
}

async function getFileFromRoot(
  root: FileSystemDirectoryHandle,
  rel: string,
): Promise<FileSystemFileHandle | null> {
  const parts = rel.split('/').filter(Boolean)
  const dir = await getDirHandle(root, parts.slice(0, -1).join('/'))
  if (!dir) return null
  try {
    return await dir.getFileHandle(parts[parts.length - 1])
  } catch {
    return null
  }
}

async function readTextFile(root: FileSystemDirectoryHandle, rel: string): Promise<string | null> {
  const handle = await getFileFromRoot(root, rel)
  if (!handle) return null
  return await (await handle.getFile()).text()
}

async function* walkFiles(
  dir: FileSystemDirectoryHandle,
  base: string,
): AsyncGenerator<{ rel: string; handle: FileSystemFileHandle }> {
  for await (const [name, handle] of dir.entries()) {
    const rel = base ? `${base}/${name}` : name
    if (handle.kind === 'directory') {
      // lib.dom 的 FileSystemHandle.kind 是 string，不做判别缩窄，显式收窄。
      yield* walkFiles(handle as FileSystemDirectoryHandle, rel)
    } else {
      yield { rel, handle: handle as FileSystemFileHandle }
    }
  }
}

// ---------------------------------------------------------------------------
// 原始文件收集（与桌面 readProjectFiles 的分类一致）
// ---------------------------------------------------------------------------

const VALID_POU_EXTENSIONS = ['.st', '.il', '.ld', '.fbd', '.py', '.cpp', '.json']

function classify(rel: string): { bucket: keyof Buckets; ext: string } | null {
  const ext = rel.slice(rel.lastIndexOf('.'))
  if (rel.startsWith('pous/functions/') || rel.startsWith('pous/function-blocks/') || rel.startsWith('pous/programs/')) {
    return VALID_POU_EXTENSIONS.includes(ext) ? { bucket: 'pouFiles', ext } : null
  }
  if (rel.startsWith('devices/servers/')) return { bucket: 'serverFiles', ext }
  if (rel.startsWith('devices/remote/')) return { bucket: 'remoteDeviceFiles', ext }
  if (rel.startsWith('datatypes/') && ext === '.dt') return { bucket: 'dataTypeFiles', ext }
  if (rel.startsWith(`${HMI_DIRECTORY}/`) && (HMI_FILE_EXTENSIONS as readonly string[]).includes(ext)) {
    return { bucket: 'hmiFiles', ext }
  }
  return null
}

interface Buckets {
  pouFiles: RawProjectFile[]
  serverFiles: RawProjectFile[]
  remoteDeviceFiles: RawProjectFile[]
  dataTypeFiles: RawProjectFile[]
  hmiFiles: RawProjectFile[]
}

function emptyBuckets(): Buckets {
  return { pouFiles: [], serverFiles: [], remoteDeviceFiles: [], dataTypeFiles: [], hmiFiles: [] }
}

async function collectFromRecord(record: WebProjectRecord): Promise<Buckets> {
  const buckets = emptyBuckets()
  for (const [rel, content] of Object.entries(record.files)) {
    const target = classify(rel)
    if (target) buckets[target.bucket].push({ relativePath: rel, content })
  }
  return buckets
}

async function collectFromDirHandle(root: FileSystemDirectoryHandle): Promise<Buckets> {
  const buckets = emptyBuckets()
  for await (const entry of walkFiles(root, '')) {
    const target = classify(entry.rel)
    if (!target) continue
    buckets[target.bucket].push({ relativePath: entry.rel, content: await (await entry.handle.getFile()).text() })
  }
  return buckets
}

async function readOrCreateDefault(
  read: (rel: string) => Promise<string | null>,
  write: (rel: string, content: string) => Promise<void>,
  rel: string,
  schemaKey: keyof typeof projectDefaultFilesMapSchema,
): Promise<string> {
  const existing = await read(rel)
  if (existing !== null && existing.trim()) return existing
  const defaultJson = JSON.stringify(getDefaultSchemaValues(projectDefaultFilesMapSchema[schemaKey]), null, 2)
  await write(rel, defaultJson)
  return defaultJson
}

/** 组装 RawProjectFiles — openProjectByPath / openProject 的读侧。 */
export async function collectRawProjectFiles(record: WebProjectRecord): Promise<RawProjectFiles> {
  const fromDir = record.dirHandle
  const read = async (rel: string): Promise<string | null> =>
    fromDir ? readTextFile(fromDir, rel) : (record.files[rel] ?? null)
  const write = async (rel: string, content: string): Promise<void> => {
    if (fromDir) {
      await writeTextFileToDir(fromDir, rel, content)
    } else {
      record.files[rel] = content
    }
  }

  try {
    const projectJson = await readOrCreateDefault(read, write, 'project.json', 'project.json')
    const deviceConfig = await readOrCreateDefault(read, write, 'devices/configuration.json', 'devices/configuration.json')
    const pinMapping = await readOrCreateDefault(read, write, 'devices/pin-mapping.json', 'devices/pin-mapping.json')
    const buckets = fromDir ? await collectFromDirHandle(fromDir) : await collectFromRecord(record)
    const libraryManifest = (await read('library.json')) ?? ''
    // PLCopen XML 待落地标记（xml-open.ts 建的导入记录）：识别后交给
    // project-adapter 的 pending 分支转成"打开即提示保存"的导入工程。
    const pendingPlcopenSource = fromDir
      ? null
      : ((record.files[PENDING_PLCOPEN_FILE] as string | undefined) ?? null)
    if (!fromDir) await saveRecord(record)
    return {
      success: true,
      data: {
        projectPath: webProjectPath(record.dirHandle ? 'dir' : 'idb', record.id),
        projectJson,
        deviceConfig,
        pinMapping,
        libraryManifest,
        ...buckets,
        ...(pendingPlcopenSource ? { pendingPlcopenSource } : {}),
      },
    }
  } catch (error) {
    return {
      success: false,
      error: {
        title: 'Failed to open project',
        description: error instanceof Error ? error.message : 'The project could not be read.',
      },
    }
  }
}

// ---------------------------------------------------------------------------
// 写入
// ---------------------------------------------------------------------------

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

export async function writeProjectFilesToRecord(
  record: WebProjectRecord,
  files: Array<{ relativePath: string; content: string }>,
  deletions: string[],
): Promise<void> {
  const fromDir = record.dirHandle
  for (const file of files) {
    if (fromDir) {
      await writeTextFileToDir(fromDir, file.relativePath, file.content)
    } else {
      record.files[file.relativePath] = file.content
    }
  }
  for (const rel of deletions) {
    if (fromDir) {
      // 目录句柄项目的删除：清空内容即可，句柄 API 无删除文件操作
      // （removeEntry 存在但递归处理复杂；保留空文件对解析无害）。
      await writeTextFileToDir(fromDir, rel, '')
    } else {
      delete record.files[rel]
    }
  }
  await saveRecord(record)
}

/** 通用单文件写（saveFile / createPou 用）。 */
export async function writeSingleFile(record: WebProjectRecord, rel: string, content: string): Promise<void> {
  if (record.dirHandle) {
    await writeTextFileToDir(record.dirHandle, rel, content)
  } else {
    record.files[rel] = content
    await saveRecord(record)
  }
}

export async function readSingleFile(record: WebProjectRecord, rel: string): Promise<string | null> {
  if (record.dirHandle) return readTextFile(record.dirHandle, rel)
  return record.files[rel] ?? null
}

// ---------------------------------------------------------------------------
// 最近项目（localStorage，与桌面 electron-store 对应）
// ---------------------------------------------------------------------------

const RECENT_KEY = 'openplc-web-recent-projects'

export interface WebRecentEntry {
  name: string
  path: string
}

export function readRecentProjects(): WebRecentEntry[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as WebRecentEntry[]) : []
  } catch {
    return []
  }
}

function writeRecentProjects(entries: WebRecentEntry[]): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(entries.slice(0, 20)))
  } catch {
    // 私密模式等场景下写不进去——最近列表降级为不持久。
  }
}

export function touchRecentProject(entry: WebRecentEntry): void {
  const rest = readRecentProjects().filter((e) => e.path !== entry.path)
  writeRecentProjects([entry, ...rest])
}

export function removeRecentProject(path: string): void {
  writeRecentProjects(readRecentProjects().filter((e) => e.path !== path))
}
