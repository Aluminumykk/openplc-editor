/**
 * 调试变量索引表：rbcpp 会话的扁平变量清单 ↔ 调试协议的 number 索引空间。
 *
 * 桌面流程的索引来自编译器写的 debug-map.json（strucpp 产物）；web 独立
 * 模式没有编译产物，索引空间由本表自持：
 *
 *   - 建立：会话 snapshot()（或 step() 的 variables）给出全量变量名与值；
 *     变量集变化（增/删）时整表重建（rbcpp 的变量集在会话存活期是静态的，
 *     重建只发生在换会话/换程序时），稳定期内索引不变。
 *   - 类型：声明优先（从会话源码的 VAR 块解析 `名 : 类型`，且必须是
 *     IEC 基类型），值推断兜底（true/false→BOOL、整数按范围 INT/DINT/LINT、
 *     小数→REAL、T#→TIME、字符串→STRING）。数组/结构/FB 实例与解析不出的
 *     值不进表——字节协议只承载标量。
 *   - 编码：与桌面 debugger 线路逐字节兼容——`frontend/utils/variable-sizes`
 *     的 wireFormat 分派是唯一事实源（lookupBaseType 查 strucpp 的
 *     iec-types.json），walkDebugResponse 按类型定长消费位置。注意 TIME：
 *     注册表把 TIME 定为 duration-ns-i64（8 字节 int64 纳秒），而 rbcpp 的
 *     TIME 值是毫秒——编码时 ms×1e6 转纳秒，解码时整除回毫秒，两端都对齐
 *     注册表，解码器才能解出正确值。
 */

import type { IECTypeMetadata } from '@root/frontend/utils/iec-types-registry'
import { lookupBaseType } from '@root/frontend/utils/iec-types-registry'
import { DEBUG_STRING_CAP } from '@root/frontend/utils/variable-sizes'

/** 表内一个变量的静态信息。 */
export interface TableEntry {
  name: string
  /** 注册表可解析的 IEC 基类型名（编码/解码按它分派）。 */
  type: string
}

// ---------------------------------------------------------------------------
// 声明类型解析（源码 VAR 块）
// ---------------------------------------------------------------------------

const VAR_BLOCK_RE = /\bVAR(?:_[A-Z_]+)?\b([\s\S]*?)\bEND_VAR\b/gi
// `名 : 类型 ...`——类型段在 ':=' 或 ';' 或行尾处截断：':=' 初值天然被排除。
const DECL_LINE_RE = /^\s*([A-Za-z_]\w*)\s*:\s*([^;]+?)(?:\s*:=|;|$)/gm

/**
 * 从全量 ST 源码解析 `名 : 类型` 声明表。只收注册表可解析的基类型；
 * 数组（含 '['）、FB/结构等派生类型、解析不出的声明一律不收（值推断兜底）。
 *
 * 键统一大写：rbcpp 把标识符规范化为大写（会话里的变量名全大写），IEC
 * 标识符又大小写不敏感，大写键才能让声明类型对上快照名。同名后声明覆盖
 * 前声明。
 */
export function parseDeclaredTypes(source: string): Map<string, string> {
  const declared = new Map<string, string>()
  for (const block of source.matchAll(VAR_BLOCK_RE)) {
    for (const line of block[1].matchAll(DECL_LINE_RE)) {
      const name = line[1].toUpperCase()
      const typeText = line[2].trim()
      if (typeText.includes('[') || typeText.includes('OF')) {
        continue
      }
      if (lookupBaseType(typeText)) {
        declared.set(name, lookupBaseType(typeText)!.name)
      }
    }
  }
  return declared
}

// ---------------------------------------------------------------------------
// 值推断（无声明时的兜底）
// ---------------------------------------------------------------------------

const INT16_MIN = -32_768
const INT16_MAX = 32_767
const INT32_MIN = -2_147_483_648
const INT32_MAX = 2_147_483_647

/**
 * 从值的 JSON 文本推断 IEC 基类型。返回 null = 推不出标量类型
 *（数组/结构/null/无法解析），该变量不进索引表。
 *
 * 输入兼容两种形态：snapshot 的 JSON 文本（"42"）与 ST 裸字面量
 *（mock 会话的初值 "TRUE"、"T#1s"、"'text'"）。
 */
export function inferTypeFromValueText(valueText: string): string | null {
  const trimmed = valueText.trim()
  if (trimmed.length === 0) {
    return null
  }
  const lower = trimmed.toLowerCase()
  if (lower === 'true' || lower === 'false') {
    return 'BOOL'
  }
  if (/^t#/i.test(trimmed)) {
    return 'TIME'
  }
  if (trimmed.startsWith("'")) {
    return 'STRING'
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (typeof parsed === 'boolean') {
    return 'BOOL'
  }
  if (typeof parsed === 'string') {
    return 'STRING'
  }
  if (typeof parsed === 'number') {
    if (!Number.isInteger(parsed)) {
      return 'REAL'
    }
    if (parsed >= INT16_MIN && parsed <= INT16_MAX) {
      return 'INT'
    }
    if (parsed >= INT32_MIN && parsed <= INT32_MAX) {
      return 'DINT'
    }
    return 'LINT'
  }
  // 数组/对象/null：非标量，不进表。
  return null
}

/** 把 step() 的解析后 JSON 值归一成 JSON 文本（与 snapshot 值同形态）。 */
export function normalizeStepValue(value: string | number | boolean | null): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

// ---------------------------------------------------------------------------
// 索引表
// ---------------------------------------------------------------------------

export class VariableTable {
  private entries: TableEntry[] = []
  private byName = new Map<string, number>()
  /** 最近一次 step/snapshot 的值（name → JSON 文本）。 */
  private values = new Map<string, string>()
  private declared: Map<string, string>

  constructor(declared: Map<string, string> = new Map()) {
    this.declared = declared
  }

  get size(): number {
    return this.entries.length
  }

  entryAt(index: number): TableEntry | undefined {
    return this.entries[index]
  }

  indexOf(name: string): number | undefined {
    return this.byName.get(name)
  }

  /** 最近值（JSON 文本）；表里没有返回 undefined。 */
  valueOf(name: string): string | undefined {
    return this.values.get(name)
  }

  /** 全量清单（name/type/最近值）——readDebugFile 元信息与测试用。 */
  list(): Array<TableEntry & { value: string | undefined }> {
    return this.entries.map((entry) => ({ ...entry, value: this.values.get(entry.name) }))
  }

  /**
   * 用最新快照同步表。变量集（名字与顺序）不变 → 只刷新值缓存，返回
   * false；变了 → 整表重建（索引重新分配），返回 true。调用方据此决定
   * 是否要重建 UI 侧的索引映射（tick 变化检测）。
   */
  sync(values: Map<string, string>): boolean {
    const names = [...values.keys()]
    const unchanged =
      names.length === this.entries.length && names.every((name, index) => this.entries[index]?.name === name)
    this.values = values
    if (unchanged) {
      return false
    }
    this.entries = []
    this.byName = new Map()
    names.forEach((name) => {
      const type = this.resolveType(name, values.get(name) ?? '')
      // resolveType 判非标量（空串）的变量不进表——索引留空位会让请求序
      // 与字节位置错位，直接剔除（重建本来就是全量重分配，无稳定性损失）。
      if (type === '') {
        return
      }
      this.byName.set(name, this.entries.length)
      this.entries.push({ name, type })
    })
    return true
  }

  private resolveType(name: string, valueText: string): string {
    const declaredType = this.declared.get(name)
    if (declaredType && lookupBaseType(declaredType)) {
      return declaredType
    }
    return inferTypeFromValueText(valueText) ?? ''
  }

  /**
   * 按请求顺序把索引对应的值编码成定长字节流（walkDebugResponse 的布局：
   * 无索引、无长度、无分隔符，位置即请求序）。
   *
   * 表外索引：不产出字节但仍算"已处理"（与 walker 的"无元数据消费位置"
   * 语义一致）。返回 processed 为消费到的位置数（lastIndex = processed-1）。
   */
  encode(indexes: readonly number[]): { bytes: number[]; processed: number } {
    const bytes: number[] = []
    let processed = 0
    for (const index of indexes) {
      const entry = this.entries[index]
      processed += 1
      if (!entry) {
        continue
      }
      const valueText = this.values.get(entry.name)
      const encoded = valueText === undefined ? [] : encodeValueToBytes(valueText, entry.type)
      bytes.push(...encoded)
    }
    return { bytes, processed }
  }
}

// ---------------------------------------------------------------------------
// 值 → 字节（编码，按注册表 wireFormat）
// ---------------------------------------------------------------------------

function requireMeta(type: string): IECTypeMetadata | undefined {
  return lookupBaseType(type)
}

/** TIME 值的毫秒数：纯整数毫秒（rbcpp 形态）或 T# 字面量。 */
function timeMsFromText(valueText: string): number | null {
  const trimmed = valueText.trim()
  if (/^t#/i.test(trimmed)) {
    const body = trimmed.slice(2).toLowerCase()
    let scale = 1
    let digits = body
    if (body.endsWith('us')) {
      scale = 0.001
      digits = body.slice(0, -2)
    } else if (body.endsWith('ms')) {
      digits = body.slice(0, -2)
    } else if (body.endsWith('s')) {
      scale = 1000
      digits = body.slice(0, -1)
    } else if (body.endsWith('m')) {
      scale = 60_000
      digits = body.slice(0, -1)
    } else if (body.endsWith('h')) {
      scale = 3_600_000
      digits = body.slice(0, -1)
    }
    const value = Number(digits)
    return Number.isFinite(value) ? Math.round(value * scale) : null
  }
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : null
}

function writeUintLE(bytes: number[], value: bigint | number, size: number): void {
  let bigint = typeof value === 'bigint' ? value : BigInt(Math.trunc(value))
  for (let i = 0; i < size; i += 1) {
    bytes.push(Number(bigint & 0xffn))
    bigint >>= 8n
  }
}

/**
 * 一个值（JSON 文本）按其表内类型编码成 wireFormat 字节。
 * 编不出（值形态与类型不符）返回空数组——调用方按"该位置无字节"处理，
 * walker 会因缓冲短而停下重试，不会解出错值。
 */
export function encodeValueToBytes(valueText: string, type: string): number[] {
  const meta = requireMeta(type)
  if (!meta) {
    return []
  }
  const trimmed = valueText.trim()
  switch (meta.wireFormat) {
    case 'bool': {
      const lower = trimmed.toLowerCase()
      if (lower === 'true' || lower === '1') return [1]
      if (lower === 'false' || lower === '0') return [0]
      return []
    }
    case 'int8':
    case 'uint8': {
      const n = Number(trimmed)
      return Number.isFinite(n) ? [Math.trunc(n) & 0xff] : []
    }
    case 'int16':
    case 'uint16': {
      const n = Number(trimmed)
      if (!Number.isFinite(n)) return []
      const bytes: number[] = []
      writeUintLE(bytes, BigInt(Math.trunc(n)), 2)
      return bytes
    }
    case 'int32':
    case 'uint32': {
      const n = Number(trimmed)
      if (!Number.isFinite(n)) return []
      const bytes: number[] = []
      writeUintLE(bytes, BigInt(Math.trunc(n)), 4)
      return bytes
    }
    case 'int64':
    case 'uint64': {
      // 超 Number 安全范围的整数文本走 BigInt，保真。
      if (/^-?\d+$/.test(trimmed)) {
        const bytes: number[] = []
        writeUintLE(bytes, BigInt(trimmed), 8)
        return bytes
      }
      const n = Number(trimmed)
      if (!Number.isFinite(n)) return []
      const bytes: number[] = []
      writeUintLE(bytes, BigInt(Math.trunc(n)), 8)
      return bytes
    }
    case 'float32': {
      const n = Number(trimmed)
      if (!Number.isFinite(n)) return []
      const buffer = new ArrayBuffer(4)
      new DataView(buffer).setFloat32(0, n, true)
      return [...new Uint8Array(buffer)]
    }
    case 'float64': {
      const n = Number(trimmed)
      if (!Number.isFinite(n)) return []
      const buffer = new ArrayBuffer(8)
      new DataView(buffer).setFloat64(0, n, true)
      return [...new Uint8Array(buffer)]
    }
    case 'duration-ns-i64': {
      const ms = timeMsFromText(trimmed)
      if (ms === null) return []
      const bytes: number[] = []
      writeUintLE(bytes, BigInt(ms) * 1_000_000n, 8)
      return bytes
    }
    case 'datetime-ns-i64':
    case 'date-ns-i64':
    case 'tod-ns-i64': {
      // rbcpp 值模型没有日期/时刻类型；占位零帧保持位置对齐。
      return new Array<number>(8).fill(0)
    }
    case 'len8-utf8': {
      const text = unquoteString(trimmed)
      const raw = new TextEncoder().encode(text)
      const length = Math.min(raw.length, DEBUG_STRING_CAP)
      const bytes = [length]
      bytes.push(...raw.slice(0, length))
      while (bytes.length < 1 + DEBUG_STRING_CAP) {
        bytes.push(0)
      }
      return bytes
    }
    case 'len8-utf16le': {
      // rbcpp 没有 WSTRING 值流；占位零帧（1 长度字节 + 126×2 字节）。
      return [0, ...new Array<number>(DEBUG_STRING_CAP * 2).fill(0)]
    }
    default:
      return []
  }
}

function unquoteString(trimmed: string): string {
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1)
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed === 'string') {
      return parsed
    }
  } catch {
    // 非 JSON 文本按原样。
  }
  return trimmed
}

// ---------------------------------------------------------------------------
// 字节 → 值文本（解码，setVariable 的 valueBuffer 回转 IEC 字面量）
// ---------------------------------------------------------------------------

/**
 * 把 setVariable 收到的 wireFormat 字节解码成 rbcpp write/force 接受的
 * IEC 字面量文本（TRUE/FALSE、整数、小数、'字符串'、T#..ms）。
 * 缓冲长度与类型不符返回 null——调用方报错，不猜。
 */
export function decodeValueBufferToText(type: string, buffer: Uint8Array): string | null {
  const meta = requireMeta(type)
  if (!meta) {
    return null
  }
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  switch (meta.wireFormat) {
    case 'bool':
      return buffer.length >= 1 && view.getUint8(0) !== 0 ? 'TRUE' : buffer.length >= 1 ? 'FALSE' : null
    case 'int8':
      return buffer.length >= 1 ? String(view.getInt8(0)) : null
    case 'uint8':
      return buffer.length >= 1 ? String(view.getUint8(0)) : null
    case 'int16':
      return buffer.length >= 2 ? String(view.getInt16(0, true)) : null
    case 'uint16':
      return buffer.length >= 2 ? String(view.getUint16(0, true)) : null
    case 'int32':
      return buffer.length >= 4 ? String(view.getInt32(0, true)) : null
    case 'uint32':
      return buffer.length >= 4 ? String(view.getUint32(0, true)) : null
    case 'int64':
      return buffer.length >= 8 ? String(view.getBigInt64(0, true)) : null
    case 'uint64':
      return buffer.length >= 8 ? String(view.getBigUint64(0, true)) : null
    case 'float32':
      return buffer.length >= 4 ? String(view.getFloat32(0, true)) : null
    case 'float64':
      return buffer.length >= 8 ? String(view.getFloat64(0, true)) : null
    case 'duration-ns-i64': {
      if (buffer.length < 8) return null
      // 注册表纳秒 → rbcpp 毫秒（整除；写回 T#<ms>ms 形态，语义无损于 ms 粒度）。
      const ns = view.getBigInt64(0, true)
      const ms = ns / 1_000_000n
      return `T#${ms}ms`
    }
    case 'len8-utf8': {
      if (buffer.length < 1) return null
      const length = Math.min(view.getUint8(0), DEBUG_STRING_CAP)
      const text = new TextDecoder().decode(buffer.slice(1, 1 + length))
      return `'${text}'`
    }
    case 'len8-utf16le': {
      if (buffer.length < 1) return null
      const units = Math.min(view.getUint8(0), DEBUG_STRING_CAP)
      if (buffer.length < 1 + units * 2) return null
      let text = ''
      for (let i = 0; i < units; i += 1) {
        text += String.fromCharCode(view.getUint16(1 + i * 2, true))
      }
      return `'${text}'`
    }
    default:
      return null
  }
}