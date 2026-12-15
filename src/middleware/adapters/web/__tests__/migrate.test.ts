/**
 * migrate.ts 单测：假目录句柄（内存 Map 模拟目录树）+ 假 idb（Map 模拟记录表）。
 */

import { migrateProjectToFolder, type MigrateProjectDeps } from '../migrate'
import type { WebProjectRecord } from '../storage/idb'

// ---------------------------------------------------------------------------
// 假目录句柄
// ---------------------------------------------------------------------------

class FakeWritable {
  private chunks: string[] = []
  constructor(private readonly file: FakeFileHandle) {}
  write(content: string): void {
    this.chunks.push(content)
  }
  close(): void {
    this.file.content = this.chunks.join('')
  }
}

class FakeFileHandle {
  readonly kind = 'file'
  content = ''
  constructor(private readonly dir: FakeDirHandle, readonly name: string) {
    void dir
  }
  async createWritable(): Promise<FakeWritable> {
    return new FakeWritable(this)
  }
  async getFile(): Promise<{ text: () => Promise<string> }> {
    return { text: async () => this.content }
  }
}

class FakeDirHandle {
  readonly kind = 'directory'
  readonly dirs = new Map<string, FakeDirHandle>()
  readonly files = new Map<string, FakeFileHandle>()
  /** 这些目录名在 getDirectoryHandle 时抛错（模拟写盘失败）。 */
  readonly failDirs: Set<string>
  constructor(readonly name: string, failDirs: Iterable<string> = []) {
    this.failDirs = new Set(failDirs)
  }
  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDirHandle> {
    if (this.failDirs.has(name)) {
      throw new Error(`fake write failure on directory "${name}"`)
    }
    const existing = this.dirs.get(name)
    if (existing) return existing
    if (!options?.create) throw new Error(`directory "${name}" not found`)
    const created = new FakeDirHandle(name)
    this.dirs.set(name, created)
    return created
  }
  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeFileHandle> {
    const existing = this.files.get(name)
    if (existing) return existing
    if (!options?.create) throw new Error(`file "${name}" not found`)
    const created = new FakeFileHandle(this, name)
    this.files.set(name, created)
    return created
  }
  /** 递归收集目录树内容 { rel: content }，断言用。 */
  snapshot(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [name, file] of this.files) out[name] = file.content
    for (const [name, dir] of this.dirs) {
      for (const [rel, content] of Object.entries(dir.snapshot())) out[`${name}/${rel}`] = content
    }
    return out
  }
  asHandle(): FileSystemDirectoryHandle {
    return this as unknown as FileSystemDirectoryHandle
  }
}

// ---------------------------------------------------------------------------
// 假 idb + 假 deps
// ---------------------------------------------------------------------------

function fakeDeps(records: Map<string, WebProjectRecord>): MigrateProjectDeps & { ids: string[] } {
  const ids: string[] = []
  let nextId = 1
  return {
    ids,
    getProjectRecord: async (id) => records.get(id),
    listProjectRecords: async () => [...records.values()],
    putProjectRecord: async (record) => {
      records.set(record.id, record)
    },
    deleteProjectRecord: async (id) => {
      records.delete(id)
    },
    newId: () => {
      const id = `new-id-${nextId++}`
      ids.push(id)
      return id
    },
  }
}

function idbRecord(id: string, files: Record<string, string>): WebProjectRecord {
  return {
    id,
    name: 'old-name',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    files,
    dirHandle: null,
  }
}

function dirRecord(id: string, dirName: string): WebProjectRecord {
  return {
    id,
    name: dirName,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    files: {},
    dirHandle: new FakeDirHandle(dirName).asHandle(),
  }
}

// ---------------------------------------------------------------------------

describe('migrateProjectToFolder', () => {
  it('正常迁移：文件全部写入目录，旧记录删除，返回 /webdir/<新 id>', async () => {
    const records = new Map<string, WebProjectRecord>()
    records.set('old-id', idbRecord('old-id', { 'project.json': '{"name":"P"}', 'pous/programs/main.st': 'IF a THEN b; END_IF;' }))
    const dir = new FakeDirHandle('my-folder')
    const deps = fakeDeps(records)

    const path = await migrateProjectToFolder('old-id', dir.asHandle(), deps)

    expect(path).toMatch(/^\/webdir\/new-id-1$/)
    expect(dir.snapshot()).toEqual({
      'project.json': '{"name":"P"}',
      'pous/programs/main.st': 'IF a THEN b; END_IF;',
    })
    expect(records.has('old-id')).toBe(false)
    const newRecord = records.get('new-id-1')
    expect(newRecord).toBeDefined()
    expect(newRecord?.dirHandle).toBe(dir.asHandle())
    expect(newRecord?.name).toBe('my-folder')
    expect(newRecord?.files).toEqual({})
  })

  it('复用同名目录的既有 /webdir 记录（不新建、保留其 id 与 createdAt）', async () => {
    const records = new Map<string, WebProjectRecord>()
    records.set('old-id', idbRecord('old-id', { 'project.json': '{}' }))
    records.set('dir-id', dirRecord('dir-id', 'shared-folder'))
    const dir = new FakeDirHandle('shared-folder')
    const deps = fakeDeps(records)

    const path = await migrateProjectToFolder('old-id', dir.asHandle(), deps)

    expect(path).toBe('/webdir/dir-id')
    expect(records.has('old-id')).toBe(false)
    expect(records.get('dir-id')).toBeDefined()
    expect(records.get('dir-id')?.createdAt).toBe('2026-01-01T00:00:00.000Z')
    expect(records.get('dir-id')?.dirHandle).toBe(dir.asHandle())
    expect(deps.ids).toEqual([]) // 没造新 id
  })

  it('写盘中途失败：已写文件残留、旧记录保留、reject 说明原因', async () => {
    const records = new Map<string, WebProjectRecord>()
    records.set('old-id', idbRecord('old-id', { 'a.st': 'A', 'pous/programs/main.st': 'B' }))
    // 'pous' 目录创建即抛 → 第一个文件写成功，第二个失败
    const dir = new FakeDirHandle('folder', ['pous'])
    const deps = fakeDeps(records)

    await expect(migrateProjectToFolder('old-id', dir.asHandle(), deps)).rejects.toThrow(
      /Migration failed while writing files/,
    )
    expect(records.has('old-id')).toBe(true) // 旧记录保留
    expect(dir.snapshot()).toEqual({ 'a.st': 'A' }) // 已写文件残留
    expect(records.size).toBe(1) // 没写入新记录
  })

  it('句柄无读写权限：NotAllowedError 原样透传，旧记录保留', async () => {
    const records = new Map<string, WebProjectRecord>()
    records.set('old-id', idbRecord('old-id', { 'pous/programs/main.st': 'A' }))
    const denied = new FakeDirHandle('folder')
    const spy = jest
      .spyOn(denied, 'getDirectoryHandle')
      .mockRejectedValue(new DOMException('denied', 'NotAllowedError'))
    const deps = fakeDeps(records)

    await expect(migrateProjectToFolder('old-id', denied.asHandle(), deps)).rejects.toMatchObject({
      name: 'NotAllowedError',
    })
    expect(spy).toHaveBeenCalled()
    expect(records.has('old-id')).toBe(true)
    expect(records.size).toBe(1)
  })

  it('记录不存在 → reject', async () => {
    const deps = fakeDeps(new Map())
    await expect(migrateProjectToFolder('nope', new FakeDirHandle('f').asHandle(), deps)).rejects.toThrow(
      /Unknown project: nope/,
    )
  })

  it('已是目录项目（dirHandle 非空）→ reject，不做任何写入', async () => {
    const records = new Map<string, WebProjectRecord>()
    records.set('dir-id', dirRecord('dir-id', 'already-folder'))
    const deps = fakeDeps(records)
    const dir = new FakeDirHandle('target')

    await expect(migrateProjectToFolder('dir-id', dir.asHandle(), deps)).rejects.toThrow(
      /already a folder project/,
    )
    expect(dir.snapshot()).toEqual({})
    expect(records.has('dir-id')).toBe(true)
  })
})