/**
 * 打开 PLCopen XML 文件 → 直接建工程（1e 工位 B）。
 *
 * 开始屏「打开」此前只收目录（FSA）；拿到别人的 .xml 只能新建空工程再导入。
 * 本模块补上直路：XML 文本进，IndexedDB 工程出。
 *
 * 流程与 project-adapter 的 pendingPlcopenSource 分支同构：
 * 1. 先解析——坏 XML 直接报错，不落任何记录；
 * 2. newId + putProjectRecord：files 里放 pending 标记
 *    （`.plcopen-pending.xml` = 原始 XML 文本），name 取 XML 的
 *    contentHeader 项目名，缺省 'ImportedProject'；
 * 3. 产出与 pending 分支相同的 ProjectResponse：
 *    parsePlcopenXml → buildProjectResponseFromPlcopenParse(path=/web/<id>)
 *    + wasPendingPlcopenImport: true——调用方随即保存即落成正常工程。
 *
 * 测试注入：putProjectRecord 与 newId 可经 deps 替换（参照 migrate.ts 的
 * 依赖注入风格），默认绑定真实现。
 */

import type { OpenPLCStore } from '@root/frontend/store'
import { newUuid } from '@root/frontend/utils/new-uuid'
import { buildProjectResponseFromPlcopenParse } from '@root/frontend/utils/PLC/build-plcopen-project-response'
import { parsePlcopenXml, type PlcopenParseResult } from '@root/frontend/utils/PLC/xml-parser'

import type { ProjectResponse } from '../../shared/ports/project-port'
import { t } from './i18n-web'
import { putProjectRecord, type WebProjectRecord } from './storage/idb'
import { webProjectPath, PENDING_PLCOPEN_FILE } from './storage/web-project'

/** pending 标记文件名：记录里以此保存原始 PLCopen XML（语义对应 RawProjectFiles.pendingPlcopenSource）。
 *  定义在 storage/web-project.ts（避免与其循环依赖），此处转口导出保持调用方稳定。 */
export { PENDING_PLCOPEN_FILE }

/** 测试注入口：缺省项绑定真实现。 */
export interface OpenPlcopenFileDeps {
  putProjectRecord?: (record: WebProjectRecord) => Promise<unknown>
  newId?: () => string
}

/**
 * 把一份 PLCopen XML 文本建成一个新的 IndexedDB 工程。
 *
 * 成功：记录落库（files 仅含 pending 标记），响应与 pending 导入分支同形
 * （meta.path=/web/<id>、wasPendingPlcopenImport=true），调用方保存一次即
 * 落成正常工程。坏 XML：{success:false, error}，不落记录。
 */
export async function openPlcopenFileAsProject(
  store: OpenPLCStore,
  xmlText: string,
  deps: OpenPlcopenFileDeps = {},
): Promise<ProjectResponse> {
  const put = deps.putProjectRecord ?? putProjectRecord
  const nextId = deps.newId ?? newUuid

  // 1. 先解析：坏 XML 不落记录。systemLibraries 与 project-adapter 的
  //    pending 分支同源（store 里的系统库，梯形图签名解析要用）。
  let parseResult: PlcopenParseResult
  try {
    parseResult = parsePlcopenXml(xmlText, { systemLibraries: store.getState().libraries.system })
  } catch (error) {
    return {
      success: false,
      error: {
        title: t('project.xmlImportFailed'),
        description: error instanceof Error ? error.message : String(error),
      },
    }
  }

  // 2. 落记录：pending 标记 + 项目名（XML 自带名优先，缺省 ImportedProject）。
  const id = nextId()
  const name = parseResult.projectName || 'ImportedProject'
  await put({
    id,
    name,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    files: { [PENDING_PLCOPEN_FILE]: xmlText },
    dirHandle: null,
  })

  // 3. 与 pending 分支同构的响应：meta.path=/web/<id>，
  //    wasPendingPlcopenImport 提示调用方立即保存落成正常工程。
  return {
    success: true,
    data: {
      ...buildProjectResponseFromPlcopenParse(parseResult, webProjectPath('idb', id), name),
      wasPendingPlcopenImport: true,
    },
  }
}