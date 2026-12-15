import { HTMLAttributes, ReactElement } from 'react'

import { i18n } from '../../../locales/i18n'
import type { LabelProps as PrimitiveLabelProps } from '../../_atoms/label'
import { Label as PrimitiveLabel } from '../../_atoms/label'

type FolderLabelProps = HTMLAttributes<HTMLParagraphElement> & {
  projectName?: string
  projectPath?: string
  lastModified?: string
}

const FileLabel = (props: PrimitiveLabelProps) => {
  return <PrimitiveLabel className='w-full overflow-hidden text-ellipsis whitespace-nowrap' {...props} />
}

export default function Label({ projectName, projectPath, lastModified, ...props }: FolderLabelProps): ReactElement {
  const truncateStart = (str: string | undefined, maxLength: number): string => {
    if (!str) return ''
    const strNoProjectJson = str.replace('/project.json', '')
    return strNoProjectJson.length > maxLength ? '...' + strNoProjectJson.slice(-maxLength) : strNoProjectJson
  }

  // /web/<id> = 浏览器 IndexedDB 存储，/webdir/<id> = 本地文件夹（id 为目录句柄名）。
  // 裸 id 对用户无意义，副标题换成可读的位置说明，原始路径保留在悬停 title 里。
  const isBrowserStorage = projectPath?.startsWith('/web/') ?? false
  const isFolderStorage = projectPath?.startsWith('/webdir/') ?? false
  const locationTitle = isBrowserStorage || isFolderStorage ? projectPath : undefined
  const subtitle = isBrowserStorage
    ? i18n.t('web:project.storage.browser')
    : isFolderStorage
      ? projectName
        ? `📁 ${projectName}`
        : i18n.t('web:project.storage.folderPrefix')
      : truncateStart(projectPath, 30)

  return (
    <p
      id={projectName}
      className='absolute bottom-4 flex w-full cursor-pointer flex-col gap-[1px] overflow-hidden px-3 text-white'
      {...props}
    >
      <FileLabel className='font-bold'>{projectName}</FileLabel>
      <FileLabel className='text-[0.6rem]' title={locationTitle}>
        {subtitle}
      </FileLabel>
      <FileLabel className='text-[0.625rem] opacity-40'>{lastModified}</FileLabel>
    </p>
  )
}
