/**
 * xml-open.ts 单测：假 idb（deps 注入）+ 最小假 store。
 *
 * 覆盖：有名/无名 XML 建工程、坏 XML 不落记录、systemLibraries 透传。
 */

import type { OpenPLCStore } from '@root/frontend/store'
import * as xmlParser from '@root/frontend/utils/PLC/xml-parser'

import type { WebProjectRecord } from '../storage/idb'
import { openPlcopenFileAsProject, PENDING_PLCOPEN_FILE, type OpenPlcopenFileDeps } from '../xml-open'

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

const NAMED_XML = `<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201">
  <contentHeader name="MyTank"/>
  <types>
    <dataTypes/>
    <pous/>
  </types>
  <instances>
    <configurations>
      <configuration>
        <resource/>
      </configuration>
    </configurations>
  </instances>
</project>`

const NAMELESS_XML = `<?xml version="1.0"?><project><contentHeader/><types><dataTypes/><pous/></types><instances/></project>`

function fakeStore(systemLibraries: unknown[] = []): OpenPLCStore {
  return { getState: () => ({ libraries: { system: systemLibraries } }) } as unknown as OpenPLCStore
}

interface Captured {
  records: Map<string, WebProjectRecord>
  putCount: number
}

function makeDeps(): { captured: Captured; deps: OpenPlcopenFileDeps } {
  const captured: Captured = { records: new Map(), putCount: 0 }
  let counter = 0
  const deps: OpenPlcopenFileDeps = {
    putProjectRecord: async (record) => {
      captured.putCount += 1
      captured.records.set(record.id, record)
      return record.id
    },
    newId: () => `test-id-${(counter += 1)}`,
  }
  return { captured, deps }
}

// ---------------------------------------------------------------------------
// 成功路径
// ---------------------------------------------------------------------------

describe('openPlcopenFileAsProject — 成功', () => {
  it('有名 XML：记录带 pending 标记与 XML 项目名，响应与 pending 分支同形', async () => {
    const { captured, deps } = makeDeps()
    const response = await openPlcopenFileAsProject(fakeStore(), NAMED_XML, deps)

    expect(response.success).toBe(true)
    expect(response.data?.meta).toEqual({ name: 'MyTank', type: 'plc-project', path: '/web/test-id-1' })
    expect(response.data?.wasPendingPlcopenImport).toBe(true)
    expect(response.data?.projectData).toBeDefined()
    expect(response.data?.warnings).toEqual([])

    expect(captured.putCount).toBe(1)
    const record = captured.records.get('test-id-1')
    expect(record).toBeDefined()
    expect(record?.name).toBe('MyTank')
    expect(record?.files).toEqual({ [PENDING_PLCOPEN_FILE]: NAMED_XML })
    expect(record?.dirHandle).toBeNull()
    expect(Number.isNaN(Date.parse(record?.createdAt ?? ''))).toBe(false)
    expect(Number.isNaN(Date.parse(record?.updatedAt ?? ''))).toBe(false)
  })

  it('无名 XML：记录名与 meta.name 都落到 ImportedProject', async () => {
    const { captured, deps } = makeDeps()
    const response = await openPlcopenFileAsProject(fakeStore(), NAMELESS_XML, deps)

    expect(response.success).toBe(true)
    expect(response.data?.meta.name).toBe('ImportedProject')
    expect(captured.records.get('test-id-1')?.name).toBe('ImportedProject')
  })

  it('store 的系统库透传给解析器（梯形图签名解析要用）', async () => {
    const system = [{ name: 'Standard', pous: [] }]
    const spy = jest.spyOn(xmlParser, 'parsePlcopenXml')
    try {
      await openPlcopenFileAsProject(fakeStore(system), NAMED_XML, makeDeps().deps)
      expect(spy).toHaveBeenCalledWith(NAMED_XML, { systemLibraries: system })
    } finally {
      spy.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// 失败路径
// ---------------------------------------------------------------------------

describe('openPlcopenFileAsProject — 坏 XML', () => {
  it('非 XML 文本：报错且不落记录', async () => {
    const { captured, deps } = makeDeps()
    const response = await openPlcopenFileAsProject(fakeStore(), 'not xml at all', deps)

    expect(response.success).toBe(false)
    expect(typeof response.error?.title).toBe('string')
    expect(response.error?.title.length).toBeGreaterThan(0)
    expect(typeof response.error?.description).toBe('string')
    expect(captured.putCount).toBe(0)
    expect(captured.records.size).toBe(0)
  })

  it('空文本：报错且不落记录', async () => {
    const { captured, deps } = makeDeps()
    const response = await openPlcopenFileAsProject(fakeStore(), '', deps)

    expect(response.success).toBe(false)
    expect(captured.putCount).toBe(0)
  })
})