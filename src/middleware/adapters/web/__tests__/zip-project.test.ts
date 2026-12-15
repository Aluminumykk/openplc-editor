/**
 * zip-project 单测：往返等价、zip-slip 拒绝、UTF-8 中文文件名/内容、
 * 工程名推断、上限触发、导出侧路径校验。
 */

import JSZip from 'jszip'

import { exportProjectZip, importProjectZip } from '../zip-project'

// ---------------------------------------------------------------------------
// 下载捕获：stub URL.createObjectURL / revokeObjectURL / anchor.click
// ---------------------------------------------------------------------------

/** jsdom 的 Blob 没有 arrayBuffer()，走 FileReader。 */
function blobToArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(blob)
  })
}

interface DownloadCapture {
  blobs: Blob[]
  fileNames: string[]
  restore: () => void
}

function captureDownload(): DownloadCapture {
  const blobs: Blob[] = []
  const fileNames: string[] = []
  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL
  const originalClick = HTMLAnchorElement.prototype.click
  URL.createObjectURL = ((blob: Blob) => {
    blobs.push(blob)
    return 'blob:mock-zip'
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = (() => undefined) as typeof URL.revokeObjectURL
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    fileNames.push(this.download)
  }
  return {
    blobs,
    fileNames,
    restore: () => {
      URL.createObjectURL = originalCreate
      URL.revokeObjectURL = originalRevoke
      HTMLAnchorElement.prototype.click = originalClick
    },
  }
}

// ---------------------------------------------------------------------------
// 手工 raw zip 构造（stored 条目，名字不经 JSZip 规范化——zip-slip 用例专用）
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/** 手工拼一个 stored（不压缩）zip；条目名原样进中央目录，供 zip-slip 拒绝测试。 */
function buildRawZip(entries: Array<{ name: string; content: string }>): Uint8Array {
  const encoder = new TextEncoder()
  const localChunks: Uint8Array[] = []
  const centralChunks: Uint8Array[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const dataBytes = encoder.encode(entry.content)
    const crc = crc32(dataBytes)

    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true) // 本地文件头签名
    local.setUint16(4, 20, true) // 版本 2.0
    local.setUint16(6, 0, true) // flags
    local.setUint16(8, 0, true) // method = stored
    local.setUint16(10, 0, true) // 时间
    local.setUint16(12, 0x21, true) // 日期 1980-01-01
    local.setUint32(14, crc, true)
    local.setUint32(18, dataBytes.length, true)
    local.setUint32(22, dataBytes.length, true)
    local.setUint16(26, nameBytes.length, true)
    local.setUint16(28, 0, true) // extra len
    localChunks.push(new Uint8Array(local.buffer), nameBytes, dataBytes)

    const central = new DataView(new ArrayBuffer(46))
    central.setUint32(0, 0x02014b50, true) // 中央目录签名
    central.setUint16(4, 20, true) // version made by
    central.setUint16(6, 20, true) // version needed
    central.setUint16(8, 0, true) // flags
    central.setUint16(10, 0, true) // method
    central.setUint16(12, 0, true) // 时间
    central.setUint16(14, 0x21, true) // 日期
    central.setUint32(16, crc, true)
    central.setUint32(20, dataBytes.length, true)
    central.setUint32(24, dataBytes.length, true)
    central.setUint16(28, nameBytes.length, true)
    central.setUint16(30, 0, true) // extra len
    central.setUint16(32, 0, true) // comment len
    central.setUint16(34, 0, true) // disk start
    central.setUint16(36, 0, true) // internal attrs
    central.setUint32(38, 0, true) // external attrs
    central.setUint32(42, offset, true) // 本地头偏移
    centralChunks.push(new Uint8Array(central.buffer), nameBytes)

    offset += 30 + nameBytes.length + dataBytes.length
  }

  const centralSize = centralChunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const eocd = new DataView(new ArrayBuffer(22))
  eocd.setUint32(0, 0x06054b50, true) // EOCD 签名
  eocd.setUint16(4, 0, true)
  eocd.setUint16(6, 0, true)
  eocd.setUint16(8, entries.length, true)
  eocd.setUint16(10, entries.length, true)
  eocd.setUint32(12, centralSize, true)
  eocd.setUint32(16, offset, true)
  eocd.setUint16(20, 0, true)

  return concatChunks([...localChunks, ...centralChunks, new Uint8Array(eocd.buffer)])
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

const SAMPLE_PROJECT: Record<string, string> = {
  'project.json': JSON.stringify({
    meta: { name: '星三角演示', type: 'plc-project' },
    data: { pous: [] },
  }),
  'pous/programs/main.st': 'PROGRAM main\n  Counter := Counter + 1;\nEND_PROGRAM',
  'datatypes/MyType.dt': 'TYPE MyType :\nEND_TYPE',
}

describe('exportProjectZip → importProjectZip 往返', () => {
  let capture: DownloadCapture

  beforeEach(() => {
    capture = captureDownload()
  })
  afterEach(() => {
    capture.restore()
  })

  it('导出触发下载，导入还原等价（含 datatypes/pous 子目录与 project.json）', async () => {
    await exportProjectZip(SAMPLE_PROJECT, '星三角演示')

    expect(capture.fileNames).toEqual(['星三角演示.zip'])
    expect(capture.blobs).toHaveLength(1)

    const buffer = await blobToArrayBuffer(capture.blobs[0]!)
    const result = await importProjectZip(buffer)

    expect(result.files).toEqual(SAMPLE_PROJECT)
    expect(result.projectName).toBe('星三角演示')
  })

  it('中文文件名与中文内容 UTF-8 往返不丢', async () => {
    const files = {
      '中文目录/程序.st': '(* 中文注释：计数器复位 *)\nCounter := 0;',
      'project.json': JSON.stringify({ meta: { name: '中文工程', type: 'plc-project' } }),
    }
    await exportProjectZip(files, '中文工程')

    const result = await importProjectZip(await blobToArrayBuffer(capture.blobs[0]!))
    expect(result.files).toEqual(files)
    expect(result.projectName).toBe('中文工程')
  })

  it('导出侧拒绝逃逸路径（自己打的包也不留 .. / 绝对路径）', async () => {
    await expect(exportProjectZip({ '../evil.st': 'x' }, 'p')).rejects.toThrow(/"\.\."/)
    await expect(exportProjectZip({ '/abs.st': 'x' }, 'p')).rejects.toThrow(/绝对路径/)
    await expect(exportProjectZip({ 'a\\..\\b.st': 'x' }, 'p')).rejects.toThrow(/反斜杠/)
    expect(capture.blobs).toHaveLength(0)
  })
})

describe('importProjectZip 的 zip-slip 防线', () => {
  // JSZip 在 loadAsync 时自己就会把 '..' 段规范化掉（实测 3.10.1），所以 '..'
  // 用例断言的是"结果里不含逃逸路径"这个端到端性质；模块内的 normalizeEntryPath
  // 是第二道防线。绝对路径/盘符/反斜杠 JSZip 原样保留，由模块直接拒绝。
  it.each([
    ['/etc/evil.st', /绝对路径/],
    ['C:/evil.st', /盘符/],
    ['a\\..\\evil.st', /反斜杠/],
  ])('拒绝条目 %s', async (name, pattern) => {
    const raw = buildRawZip([{ name, content: 'x' }])
    await expect(importProjectZip(raw.buffer as ArrayBuffer)).rejects.toThrow(pattern)
  })

  it('".." 条目被规范化收编，导入结果不含逃逸路径', async () => {
    const raw = buildRawZip([
      { name: '../evil.st', content: 'x' },
      { name: 'a/../../evil2.st', content: 'y' },
    ])
    const result = await importProjectZip(raw.buffer as ArrayBuffer)
    for (const path of Object.keys(result.files)) {
      expect(path).not.toContain('..')
      expect(path.startsWith('/')).toBe(false)
    }
    expect(Object.keys(result.files).sort()).toEqual(['evil.st', 'evil2.st'])
  })

  it('合法条目正常通过（对照组）', async () => {
    const raw = buildRawZip([
      { name: 'project.json', content: JSON.stringify({ meta: { name: 'ok', type: 'plc-project' } }) },
      { name: 'pous/programs/main.st', content: 'x' },
    ])
    const result = await importProjectZip(raw.buffer as ArrayBuffer)
    expect(Object.keys(result.files).sort()).toEqual(['pous/programs/main.st', 'project.json'])
  })
})

describe('工程名推断', () => {
  async function importFiles(files: Record<string, string>, zipFileName?: string) {
    const zip = new JSZip()
    for (const [path, content] of Object.entries(files)) zip.file(path, content)
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    return importProjectZip(bytes.buffer as ArrayBuffer, { zipFileName })
  }

  it('project.json 的 meta.name 优先', async () => {
    const result = await importFiles({
      'project.json': JSON.stringify({ meta: { name: '清单名', type: 'plc-project' } }),
      'folder/a.st': 'x',
    })
    expect(result.projectName).toBe('清单名')
  })

  it('无 project.json → 唯一顶层目录名', async () => {
    const result = await importFiles({ 'MyFolder/a.st': 'x', 'MyFolder/b.st': 'y' })
    expect(result.projectName).toBe('MyFolder')
  })

  it('无 project.json 且平铺 → zip 文件名（去 .zip）', async () => {
    const result = await importFiles({ 'a.st': 'x' }, 'Backup-Project.zip')
    expect(result.projectName).toBe('Backup-Project')
  })

  it('project.json 损坏 → 落到目录名，不拦导入', async () => {
    const result = await importFiles({ '{broken': 'x', 'Folder/b.st': 'y' })
    expect(result.projectName).toBe('Folder')
  })

  it('什么都推不出 → 兜底名 project', async () => {
    const result = await importFiles({ 'a.st': 'x' })
    expect(result.projectName).toBe('project')
  })
})

describe('读取上限', () => {
  it('条目数超限即拒绝', async () => {
    const raw = buildRawZip([
      { name: 'a.st', content: 'x' },
      { name: 'b.st', content: 'y' },
    ])
    await expect(importProjectZip(raw.buffer as ArrayBuffer, { limits: { maxEntries: 1 } })).rejects.toThrow(
      /条目数超上限/,
    )
  })

  it('单条目超限即拒绝', async () => {
    const raw = buildRawZip([{ name: 'a.st', content: '12345' }])
    await expect(importProjectZip(raw.buffer as ArrayBuffer, { limits: { maxEntryBytes: 4 } })).rejects.toThrow(
      /单条目超上限/,
    )
  })
})