/**
 * 变量索引表 + 字节编解码单测。
 *
 * 关键契约：我们编出的字节必须被桌面的解码器（variable-sizes 的
 * parseValueByTypeName / getTypeSizeByName，即 walkDebugResponse 用的
 * 那一套）解出正确值——测试直接拿它来回解，钉死字节兼容性。
 */

import { parseValueByTypeName, getTypeSizeByName } from '@root/frontend/utils/variable-sizes'

import {
  VariableTable,
  decodeValueBufferToText,
  encodeValueToBytes,
  inferTypeFromValueText,
  normalizeStepValue,
  parseDeclaredTypes,
} from '../debug-variable-table'

describe('parseDeclaredTypes', () => {
  it('收 VAR 块里的基类型声明，剥掉 := 初值', () => {
    const source = `
      PROGRAM Main
      VAR
        Counter : DINT := 5;
        Flag : BOOL;
        Speed : REAL := 1.5;
      END_VAR
      VAR_GLOBAL
        Shared : INT;
      END_VAR
      END_PROGRAM
    `
    const declared = parseDeclaredTypes(source)
    // 键大写：rbcpp 变量名规范化为大写，声明表必须对得上。
    expect(declared.get('COUNTER')).toBe('DINT')
    expect(declared.get('FLAG')).toBe('BOOL')
    expect(declared.get('SPEED')).toBe('REAL')
    expect(declared.get('SHARED')).toBe('INT')
  })

  it('数组/FB/解析不出的声明不进表（值推断兜底）', () => {
    const source = `
      PROGRAM Main
      VAR
        Bits : ARRAY[0..9] OF INT;
        Timer1 : TON;
        Weird : NOSUCHTYPE;
        Plain : INT;
      END_VAR
      END_PROGRAM
    `
    const declared = parseDeclaredTypes(source)
    expect(declared.has('BITS')).toBe(false)
    expect(declared.has('TIMER1')).toBe(false)
    expect(declared.has('WEIRD')).toBe(false)
    expect(declared.get('PLAIN')).toBe('INT')
  })

  it('类型名大小写归一到注册表规范名', () => {
    const declared = parseDeclaredTypes('PROGRAM P VAR x : dint; END_VAR END_PROGRAM')
    expect(declared.get('X')).toBe('DINT')
  })
})

describe('inferTypeFromValueText', () => {
  it('按任务规定的值推断规则', () => {
    expect(inferTypeFromValueText('true')).toBe('BOOL')
    expect(inferTypeFromValueText('FALSE')).toBe('BOOL')
    expect(inferTypeFromValueText('TRUE')).toBe('BOOL') // ST 裸字面量
    expect(inferTypeFromValueText('42')).toBe('INT') // int16 范围内
    expect(inferTypeFromValueText('-32768')).toBe('INT')
    expect(inferTypeFromValueText('32768')).toBe('DINT')
    expect(inferTypeFromValueText('2147483648')).toBe('LINT')
    expect(inferTypeFromValueText('1.5')).toBe('REAL')
    expect(inferTypeFromValueText('-0.25')).toBe('REAL')
    expect(inferTypeFromValueText('T#1500ms')).toBe('TIME')
    expect(inferTypeFromValueText('"text"')).toBe('STRING')
    expect(inferTypeFromValueText("'text'")).toBe('STRING')
  })

  it('非标量与垃圾值推不出（null = 不进表）', () => {
    expect(inferTypeFromValueText('[1,2,3]')).toBeNull()
    expect(inferTypeFromValueText('{"a":1}')).toBeNull()
    expect(inferTypeFromValueText('null')).toBeNull()
    expect(inferTypeFromValueText('')).toBeNull()
    expect(inferTypeFromValueText('not-a-value')).toBeNull()
  })
})

describe('normalizeStepValue', () => {
  it('解析后 JSON 值归一成 JSON 文本', () => {
    expect(normalizeStepValue(42)).toBe('42')
    expect(normalizeStepValue(true)).toBe('true')
    expect(normalizeStepValue('raw')).toBe('raw')
    expect(normalizeStepValue(null)).toBe('null')
  })
})

describe('VariableTable', () => {
  it('建表：声明类型优先，值推断兜底，非标量剔除', () => {
    const declared = new Map([['TIMER', 'TIME']])
    const table = new VariableTable(declared)
    const changed = table.sync(
      new Map([
        ['FLAG', 'true'],
        ['TIMER', '1500'], // 声明 TIME → 按 TIME 编（ms→ns）
        ['COUNT', '42'],
        ['BITS', '[1,2]'], // 非标量，剔除
      ]),
    )
    expect(changed).toBe(true)
    expect(table.size).toBe(3)
    expect(table.entryAt(0)).toEqual({ name: 'FLAG', type: 'BOOL' })
    expect(table.entryAt(1)).toEqual({ name: 'TIMER', type: 'TIME' })
    expect(table.entryAt(2)).toEqual({ name: 'COUNT', type: 'INT' })
    expect(table.indexOf('BITS')).toBeUndefined()
  })

  it('变量集不变 → 只刷值，索引不动（返回 false）', () => {
    const table = new VariableTable()
    table.sync(new Map([['A', '1'], ['B', '2']]))
    const changed = table.sync(new Map([['A', '9'], ['B', '8']]))
    expect(changed).toBe(false)
    expect(table.indexOf('A')).toBe(0)
    expect(table.indexOf('B')).toBe(1)
    expect(table.valueOf('A')).toBe('9')
  })

  it('变量增删 → 整表重建（返回 true），新索引生效', () => {
    const table = new VariableTable()
    table.sync(new Map([['A', '1'], ['B', '2']]))
    const changed = table.sync(new Map([['A', '1'], ['C', '3']]))
    expect(changed).toBe(true)
    expect(table.indexOf('B')).toBeUndefined()
    expect(table.indexOf('C')).toBe(1)
  })

  it('encode：按请求序拼定长字节；表外索引消费位置但不产字节', () => {
    const table = new VariableTable()
    table.sync(
      new Map([
        ['FLAG', 'true'],
        ['COUNT', '42'],
      ]),
    )
    const { bytes, processed } = table.encode([0, 1, 7])
    expect(processed).toBe(3)
    // FLAG(bool)=1 字节 + COUNT(int16)=2 字节 + 表外 0 字节。
    expect(bytes).toEqual([1, 42, 0])
  })

  it('空集同步 → 表清空（结构变化的重建语义）', () => {
    const table = new VariableTable()
    table.sync(new Map([['COUNT', '42']]))
    const changed = table.sync(new Map())
    expect(changed).toBe(true)
    expect(table.size).toBe(0)
    expect(table.encode([0]).bytes).toEqual([])
  })
})

describe('encodeValueToBytes / decodeValueBufferToText 与桌面解码器兼容', () => {
  it('BOOL：1 字节，解码回 TRUE/FALSE', () => {
    expect(encodeValueToBytes('true', 'BOOL')).toEqual([1])
    expect(encodeValueToBytes('false', 'BOOL')).toEqual([0])
    expect(parseValueByTypeName(new Uint8Array([1]), 0, 'BOOL')).toEqual({ value: 'TRUE', bytesRead: 1 })
    expect(decodeValueBufferToText('BOOL', new Uint8Array([0]))).toBe('FALSE')
  })

  it('INT/DINT：小端定长，桌面解码器解出同值', () => {
    const intBytes = encodeValueToBytes('-2', 'INT')
    expect(intBytes).toHaveLength(getTypeSizeByName('INT'))
    expect(parseValueByTypeName(new Uint8Array(intBytes), 0, 'INT').value).toBe('-2')
    expect(decodeValueBufferToText('INT', new Uint8Array(intBytes))).toBe('-2')

    const dintBytes = encodeValueToBytes('100000', 'DINT')
    expect(dintBytes).toHaveLength(4)
    expect(parseValueByTypeName(new Uint8Array(dintBytes), 0, 'DINT').value).toBe('100000')
    expect(decodeValueBufferToText('DINT', new Uint8Array(dintBytes))).toBe('100000')
  })

  it('REAL：4 字节 IEEE754 小端，往返一致', () => {
    const bytes = encodeValueToBytes('1.5', 'REAL')
    expect(bytes).toHaveLength(4)
    expect(parseValueByTypeName(new Uint8Array(bytes), 0, 'REAL').value).toBe('1.500000')
    expect(decodeValueBufferToText('REAL', new Uint8Array(bytes))).toBe('1.5')
  })

  it('TIME：rbcpp 毫秒 → 注册表 8 字节纳秒，桌面解码器还原时长', () => {
    const bytes = encodeValueToBytes('1500', 'TIME')
    expect(bytes).toHaveLength(getTypeSizeByName('TIME')) // 8 = duration-ns-i64
    // 1500ms = 1.5e9 ns；解码器格式化为 1s500ms。
    expect(parseValueByTypeName(new Uint8Array(bytes), 0, 'TIME').value).toBe('1s500ms')
    // 回写形态：T#<ms>ms（rbcpp write 接受）。
    expect(decodeValueBufferToText('TIME', new Uint8Array(bytes))).toBe('T#1500ms')
  })

  it('TIME：T# 字面量值也能编（T#2s → 2e9 ns）', () => {
    const bytes = encodeValueToBytes('T#2s', 'TIME')
    expect(parseValueByTypeName(new Uint8Array(bytes), 0, 'TIME').value).toBe('2s')
  })

  it('STRING：len8-utf8 帧（1 长度 + 126 填充），桌面解码器还原', () => {
    const bytes = encodeValueToBytes('"hello"', 'STRING')
    expect(bytes).toHaveLength(1 + 126)
    expect(bytes[0]).toBe(5)
    expect(parseValueByTypeName(new Uint8Array(bytes), 0, 'STRING').value).toBe('"hello"')
    expect(decodeValueBufferToText('STRING', new Uint8Array(bytes))).toBe("'hello'")
  })

  it('LINT：超 Number 安全范围的整数文本走 BigInt 保真', () => {
    const big = '9007199254740993'
    const bytes = encodeValueToBytes(big, 'LINT')
    expect(bytes).toHaveLength(8)
    expect(parseValueByTypeName(new Uint8Array(bytes), 0, 'LINT').value).toBe(big)
  })

  it('值形态与类型不符 → 空字节（调用方按缺字节处理，不解出错值）', () => {
    expect(encodeValueToBytes('abc', 'INT')).toEqual([])
    expect(encodeValueToBytes('true', 'INT')).toEqual([])
  })

  it('decode：缓冲太短 → null（不猜）', () => {
    expect(decodeValueBufferToText('DINT', new Uint8Array([1, 2]))).toBeNull()
    expect(decodeValueBufferToText('NOSUCHTYPE', new Uint8Array([1]))).toBeNull()
  })

  it('批量编码 → walkDebugResponse 式逐位置解码全对', () => {
    // 模拟 getVariablesList 的批量输出：FLAG(bool) + COUNT(int) + SPEED(real) + DELAY(time)
    const table = new VariableTable(new Map([['DELAY', 'TIME']]))
    table.sync(
      new Map([
        ['FLAG', 'true'],
        ['COUNT', '7'],
        ['SPEED', '2.5'],
        ['DELAY', '250'],
      ]),
    )
    const { bytes } = table.encode([0, 1, 2, 3])
    const payload = new Uint8Array(bytes)
    let offset = 0
    const decoded: string[] = []
    for (const type of ['BOOL', 'INT', 'REAL', 'TIME']) {
      const { value, bytesRead } = parseValueByTypeName(payload, offset, type)
      decoded.push(value)
      offset += bytesRead
    }
    expect(offset).toBe(payload.length)
    expect(decoded).toEqual(['TRUE', '7', '2.500000', '250ms'])
  })
})