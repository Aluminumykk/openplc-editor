/**
 * 工程上下文解析单测：T# 间隔解析 + 入口/周期推导 + 转译包装。
 */

import type { PLCProjectData } from '../../../shared/ports/types'
import { deriveEntryAndCycle, parseTaskIntervalMs, resolveProjectContext } from '../plc-project-context'

function projectData(): PLCProjectData {
  return {
    dataTypes: [],
    pous: [
      {
        name: 'Main',
        pouType: 'program',
        interface: {
          variables: [{ name: 'Counter', type: { definition: 'base-type', value: 'INT' }, location: '', documentation: '' }],
        },
        body: { language: 'st', value: 'Counter := Counter + 1;' },
      },
    ],
    configurations: {
      resource: {
        tasks: [{ name: 'MainTask', triggering: 'Cyclic', interval: 'T#20ms', priority: 1 }],
        instances: [{ name: 'MainInstance', task: 'MainTask', program: 'Main' }],
        globalVariables: [],
      },
    },
  }
}

describe('parseTaskIntervalMs', () => {
  it('解析常见 T# 字面量（与 UE 侧 ParseTaskIntervalSeconds 同构）', () => {
    expect(parseTaskIntervalMs('T#20ms')).toBe(20)
    expect(parseTaskIntervalMs('T#1.5s')).toBe(1500)
    expect(parseTaskIntervalMs('T#2m')).toBe(120_000)
    expect(parseTaskIntervalMs('T#1h')).toBe(3_600_000)
    expect(parseTaskIntervalMs('t#500MS')).toBe(500)
  })

  it('微秒向上取整到 1ms（rbcpp 时钟最小 1ms）', () => {
    expect(parseTaskIntervalMs('T#500us')).toBe(1)
    expect(parseTaskIntervalMs('T#100us')).toBe(1)
  })

  it('不识别 → null', () => {
    expect(parseTaskIntervalMs(undefined)).toBeNull()
    expect(parseTaskIntervalMs('')).toBeNull()
    expect(parseTaskIntervalMs('20ms')).toBeNull() // 缺 T# 前缀
    expect(parseTaskIntervalMs('T#abc')).toBeNull()
    expect(parseTaskIntervalMs('T#0ms')).toBeNull()
    expect(parseTaskIntervalMs('T#-5s')).toBeNull()
  })
})

describe('deriveEntryAndCycle', () => {
  it('入口 = instances[0].program；周期 = 命中 task 的 interval', () => {
    const data = projectData()
    data.configurations.resource.instances.push({ name: 'Other', task: 'Fast', program: 'Other' })
    data.configurations.resource.tasks.push({ name: 'Fast', triggering: 'Cyclic', interval: 'T#5ms', priority: 0 })
    expect(deriveEntryAndCycle(data)).toEqual({ entry: 'Main', cycleTimeMs: 20 })
  })

  it('实例无 task 字段 → 退到 tasks[0]', () => {
    const data = projectData()
    data.configurations.resource.instances = [{ name: 'I', task: '', program: 'Main' }]
    expect(deriveEntryAndCycle(data).cycleTimeMs).toBe(20)
  })

  it('无实例/无任务 → 双 null', () => {
    const data = projectData()
    data.configurations.resource.instances = []
    data.configurations.resource.tasks = []
    expect(deriveEntryAndCycle(data)).toEqual({ entry: null, cycleTimeMs: null })
  })
})

describe('resolveProjectContext', () => {
  it('转译成功：全量 ST + 入口 + 周期 + 实例名', () => {
    const context = resolveProjectContext(projectData())
    expect(context.errors).toEqual([])
    expect(context.source).toContain('PROGRAM Main')
    expect(context.source).toContain('Counter := Counter + 1;')
    expect(context.entry).toBe('Main')
    expect(context.cycleTimeMs).toBe(20)
    expect(context.instanceName).toBe('MainInstance')
  })

  it('实例名：entry 命中的实例（entry 由 instances[0].program 派生，即 instances[0]）；无实例 → null', () => {
    const data = projectData()
    data.configurations.resource.instances = [
      { name: 'First', task: 'MainTask', program: 'Main' },
      { name: 'Second', task: 'MainTask', program: 'Other' },
    ]
    expect(resolveProjectContext(data).instanceName).toBe('First')

    data.configurations.resource.instances = []
    expect(resolveProjectContext(data).instanceName).toBeNull()
  })

  it('转译失败：source=null + errors 带原因（Interrupt 任务缺信号源，配置段抛错）', () => {
    const data = projectData()
    // 确定性的失败在配置段：Interrupt 任务的信号源（single）为空 →
    // generateConfigurations 抛（projectTask 把 interval 映到 single）。
    data.configurations.resource.tasks = [
      { name: 'Odd', triggering: 'Interrupt', interval: '', priority: 0 },
    ]
    const context = resolveProjectContext(data)
    expect(context.source).toBeNull()
    expect(context.errors.length).toBeGreaterThan(0)
  })
})