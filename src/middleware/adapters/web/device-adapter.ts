/**
 * Web DevicePort adapter — 板卡目录走共享的 hals.json（打进 bundle），
 * 串口/连接能力浏览器没有，一律明确拒绝（UI 已按 capabilities 隐藏入口）。
 */

import { readHalsFile } from '@root/backend/shared/firmware/hals-loader'

import type {
  DeviceConnectionStatusPayload,
  DeviceConnectResult,
  DevicePort,
} from '../../shared/ports/device-port'
import type { BoardInfo, CommunicationPort, DebugConnectionConfig } from '../../shared/ports/types'
import { boardPictures } from '../../shared/utils/board-hardware/board-pictures'
import { t } from './i18n-web'

interface HalsBoardData {
  compiler: string
  core: string
  platform?: string
  specs: BoardInfo['specs']
  default_ain?: string
  default_aout?: string
  default_din?: string
  default_dout?: string
  debug?: BoardInfo['debug']
  [key: string]: unknown
}

type HalsFile = Record<string, HalsBoardData>

const NOT_SUPPORTED = (): DeviceConnectResult => ({
  status: 'error',
  error: t('device.notSupported'),
})

export function createWebDeviceAdapter(): DevicePort {
  const splitPins = (value?: string): string[] =>
    value
      ?.split(',')
      .map((pin) => pin.trim())
      .filter(Boolean) ?? []

  return {
    async getAvailableBoards(): Promise<Map<string, BoardInfo>> {
      const hals = await readHalsFile<HalsFile>()
      const boards = new Map<string, BoardInfo>()
      for (const [board, data] of Object.entries(hals)) {
        boards.set(board, {
          compiler: data.compiler,
          core: data.core,
          ...(data.platform ? { platform: data.platform } : {}),
          ...boardPictures({ preview: data['preview'], previewDark: data['previewDark'] }),
          specs: data.specs,
          pins: {
            defaultAin: splitPins(data.default_ain),
            defaultAout: splitPins(data.default_aout),
            defaultDin: splitPins(data.default_din),
            defaultDout: splitPins(data.default_dout),
          },
          ...(data.debug ? { debug: data.debug } : {}),
          // USCADA 形态：没有真实 runtime/设备连接，主动声明能力关闭——
          // resolveTargetCapabilities 以声明块为准（缺省字段才回退预设），
          // 关闭后 Remote Devices 入口、EtherCAT 协议项等被上游自身门控隐藏。
          capabilities: {
            ethercat: false,
            modbusTcpMaster: false,
            modbusRtuMaster: false,
            hmi: null,
            hmiDataWidgets: false,
          },
        })
      }
      return boards
    },

    async getCommunicationPorts(): Promise<CommunicationPort[]> {
      return []
    },

    async refreshBoards(): Promise<Array<{ board: string; version: string }>> {
      return []
    },

    async refreshCommunicationPorts(): Promise<CommunicationPort[]> {
      return []
    },

    async getPreviewImage(): Promise<string> {
      // 板卡预览图是桌面 resources 资源；浏览器无图返回空串，UI 有兜底。
      return ''
    },

    getVendorDocumentUrl(): string | null {
      return null
    },

    async connect(_candidates: DebugConnectionConfig[]): Promise<DeviceConnectResult> {
      return NOT_SUPPORTED()
    },

    releaseSerialPort(): Promise<boolean> {
      return Promise.resolve(false)
    },

    async disconnect(): Promise<{ success: boolean }> {
      return { success: true }
    },

    onConnectionStatus(_callback: (payload: DeviceConnectionStatusPayload) => void): () => void {
      return () => {}
    },
  }
}
