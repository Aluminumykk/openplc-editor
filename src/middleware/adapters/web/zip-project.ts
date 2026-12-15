/**
 * 工程 ZIP 导出/导入 —— web 形态"工程文件本机化"的通道。
 *
 * 工程即一组以相对路径为键的文本文件（project.json、pous/…、datatypes/…，
 * 与 OpenPLC 工程的磁盘形态一致）。导出把这个集合打成 `<工程名>.zip` 触发
 * 浏览器下载；导入把同形态的 zip 解回集合。
 *
 * 安全边界：zip 条目是不可信输入（文件可能来自任何地方）。所有条目路径都
 * 过 `normalizeEntryPath`——不含 `..` 段、不是绝对路径/盘符、不含反斜杠——
 * 否则整包拒绝，这是 zip-slip 的浏览器侧防线。条目数与字节数也有上限
 * （与 esi-zip-import / project-snapshot-archive 同思路：没有测试证明会触发
 * 的上限等于没人知道接没接上，故上限可注入且有对应用例）。
 */

import JSZip from 'jszip'

// ---------------------------------------------------------------------------
// 类型与常量
// ---------------------------------------------------------------------------

/** 导入结果：工程文件集合 + 推断出的工程名。 */
export interface ImportedProjectZip {
  /** 工程内相对路径（'/' 分隔）→ 文本内容（UTF-8 解码，BOM 已去除）。 */
  files: Record<string, string>
  /** 工程名，推断规则见 `inferProjectName`。 */
  projectName: string
}

/** 导入的可选参数。 */
export interface ImportProjectZipOptions {
  /** zip 文件自身的文件名（如 File.name），project.json 缺名时参与工程名推断。 */
  zipFileName?: string
  /** 读取上限；缺省用 DEFAULT_LIMITS。 */
  limits?: Partial<ZipLimits>
}

/** 读取上限。 */
export interface ZipLimits {
  /** 最多条目数。 */
  maxEntries: number
  /** 单条目解压后最大字节数。 */
  maxEntryBytes: number
  /** 全部条目解压后总字节数上限。 */
  maxTotalBytes: number
}

const DEFAULT_LIMITS: ZipLimits = {
  maxEntries: 2000,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
}

/** 什么都推不出时的兜底工程名。 */
const FALLBACK_PROJECT_NAME = 'project'

// ---------------------------------------------------------------------------
// 路径校验（zip-slip 防线）
// ---------------------------------------------------------------------------

/**
 * 条目路径校验：合法则原样返回，否则抛错。规则：非空；不含反斜杠
 * （Windows 分隔符，zip-slip 载体）；不以 '/' 开头、不含盘符（绝对路径）；
 * 不含 '..' 段。导出侧同样过这里——自己打出来的包也不留逃逸路径。
 */
function normalizeEntryPath(rawPath: string): string {
  if (rawPath.length === 0) throw new Error('ZIP 条目：路径为空')
  if (rawPath.includes('\\')) throw new Error(`ZIP 条目路径含反斜杠：${rawPath}`)
  if (rawPath.startsWith('/')) throw new Error(`ZIP 条目是绝对路径：${rawPath}`)
  if (/^[a-zA-Z]:/.test(rawPath)) throw new Error(`ZIP 条目含盘符：${rawPath}`)
  if (rawPath.split('/').includes('..')) throw new Error(`ZIP 条目路径含 ".."：${rawPath}`)
  return rawPath
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------

/** 去掉文件名非法字符与控制字符；空了退回兜底名。 */
function sanitizeFileName(name: string): string {
  const cleaned = Array.from(name)
    .filter((ch) => ch.charCodeAt(0) >= 0x20 && !'[\\/:*?"<>|]'.includes(ch))
    .join('')
    .trim()
  return cleaned.length > 0 ? cleaned : FALLBACK_PROJECT_NAME
}

/** 与 project-adapter 相同的下载触发方式：object URL + 临时 <a download>。 */
function triggerDownload(fileName: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/**
 * 把工程文件集合打包成 `<projectName>.zip` 并触发浏览器下载。
 * 路径非法或生成/下载失败时抛出，由调用方接住报错。
 */
export async function exportProjectZip(files: Record<string, string>, projectName: string): Promise<void> {
  const zip = new JSZip()
  for (const [path, content] of Object.entries(files)) {
    zip.file(normalizeEntryPath(path), content)
  }
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
  triggerDownload(`${sanitizeFileName(projectName)}.zip`, new Blob([bytes], { type: 'application/zip' }))
}

// ---------------------------------------------------------------------------
// 导入
// ---------------------------------------------------------------------------

/** project.json 的 meta.name；缺失/损坏返回 null（不拦导入，落到目录/文件名推断）。 */
function readManifestName(manifestText: string | undefined): string | null {
  if (manifestText === undefined) return null
  try {
    const parsed: unknown = JSON.parse(manifestText)
    if (typeof parsed !== 'object' || parsed === null) return null
    const meta = (parsed as { meta?: unknown }).meta
    if (typeof meta !== 'object' || meta === null) return null
    const name = (meta as { name?: unknown }).name
    if (typeof name === 'string' && name.trim().length > 0) return name.trim()
    return null
  } catch {
    return null
  }
}

/**
 * 工程名推断：project.json 的 meta.name 优先；缺省时取唯一顶层目录名
 * （zip 根是一个文件夹的形态，如 `MyProject/project.json`）；再缺省取 zip
 * 文件名（去 .zip 后缀）；最后兜底名。
 */
function inferProjectName(files: Record<string, string>, zipFileName: string | undefined): string {
  const fromManifest = readManifestName(files['project.json'])
  if (fromManifest !== null) return fromManifest

  const topDirs = new Set<string>()
  for (const path of Object.keys(files)) {
    const head = path.split('/')[0]
    if (head && path !== head) topDirs.add(head)
  }
  if (topDirs.size === 1) return [...topDirs][0]

  if (zipFileName !== undefined) {
    const stem = zipFileName.replace(/\.zip$/i, '')
    if (stem.length > 0) return stem
  }
  return FALLBACK_PROJECT_NAME
}

/**
 * 解 zip 为工程文件集合。zip-slip 路径、超上限、非法 zip 都抛出；
 * project.json 损坏不抛（工程名落到目录/文件名推断）。
 */
export async function importProjectZip(
  data: ArrayBuffer,
  options: ImportProjectZipOptions = {},
): Promise<ImportedProjectZip> {
  const limits: ZipLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const zip = await JSZip.loadAsync(data)
  const files: Record<string, string> = {}
  const decoder = new TextDecoder('utf-8')
  let entryCount = 0
  let totalBytes = 0

  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue
    const path = normalizeEntryPath(entry.name)
    entryCount += 1
    if (entryCount > limits.maxEntries) {
      throw new Error(`ZIP 条目数超上限（${limits.maxEntries}）`)
    }
    const bytes = await entry.async('uint8array')
    if (bytes.length > limits.maxEntryBytes) {
      throw new Error(`ZIP 单条目超上限（${limits.maxEntryBytes} 字节）：${path}`)
    }
    totalBytes += bytes.length
    if (totalBytes > limits.maxTotalBytes) {
      throw new Error(`ZIP 解压后总字节超上限（${limits.maxTotalBytes} 字节）`)
    }
    files[path] = decoder.decode(bytes)
  }

  return { files, projectName: inferProjectName(files, options.zipFileName) }
}