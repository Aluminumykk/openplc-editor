import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { CloudUpload } from 'lucide-react'
import { ComponentProps, useEffect, useMemo, useRef, useState } from 'react'

import type { CloudProjectSummary } from '../../../../middleware/shared/ports/project-port'
import { useCapabilities, useEdgeAccountPort, useProject } from '../../../../middleware/shared/providers'
import { useEdgeAccount } from '../../../hooks/use-edge-account'
import { i18n } from '../../../locales/i18n'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../store'
import { cn } from '../../../utils/cn'
import { File } from '../../_atoms/file'
import { toast } from '../../_features/[app]/toast/use-toast'
import { CloudProjectCard, CloudProjectPlaceholder } from '../../_features/[start]/cloud-projects'
import type { RecentCloudProjects } from '../../_features/[start]/cloud-projects/use-recent-cloud-projects'
import { UploadToCloudModal } from '../../_features/[start]/upload-to-cloud'
import type { ProjectOrder } from '../project-filter-bar'

export type IDisplayRecentProjectProps = ComponentProps<'section'> & {
  searchNameFilterValue: string
  orderBy?: ProjectOrder
  cloud?: RecentCloudProjects
  onProjectUploaded?: () => void
}

type LocalProject = { name: string; path: string; lastOpenedAt: string }

type GridEntry =
  | { kind: 'local'; key: string; name: string; time: number; project: LocalProject }
  | { kind: 'cloud'; key: string; name: string; time: number; summary: CloudProjectSummary }

const DisplayRecentProjects = ({
  searchNameFilterValue,
  orderBy = 'Recent',
  cloud,
  onProjectUploaded,
  ...props
}: IDisplayRecentProjectProps) => {
  const {
    workspace: { recent },
    workspaceActions: { setRecent },
    modalActions: { openModal },
    sharedWorkspaceActions: { handleOpenProjectResponse },
  } = useOpenPLCStore()

  const project = useProject()
  const caps = useCapabilities()
  const store = useOpenPLCStoreApi()
  const edgeAccount = useEdgeAccountPort()

  // canPublish also requires the platform to implement the call: the web build has no local projects to publish.
  const { status: accountStatus } = useEdgeAccount(caps.hasEdgeAccount, edgeAccount)
  const canPublish = accountStatus === 'signed-in' && project.uploadProjectToCloud !== undefined

  const [projectToUpload, setProjectToUpload] = useState<{ name: string; path: string } | null>(null)

  const [recentProjects, setRecentProjects] = useState(recent)
  const [projectTimes, setProjectTimes] = useState<{ [key: string]: string }>({})
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    setRecentProjects(recent)
  }, [recent])

  useEffect(() => {
    const filtered =
      searchNameFilterValue.length === 0
        ? recent
        : recent.filter((proj) => proj.name?.toLowerCase().includes(searchNameFilterValue.toLowerCase()))

    setRecentProjects(filtered)
  }, [searchNameFilterValue, recent])

  const compareLastOpened = (lastOpenedAt: string) => {
    const currentTime = new Date()
    const lastOpenedDate = new Date(lastOpenedAt)

    const differenceInMs = currentTime.getTime() - lastOpenedDate.getTime()

    const differenceInMinutes = Math.floor(differenceInMs / (1000 * 60))
    const differenceInHours = Math.floor(differenceInMs / (1000 * 60 * 60))
    const differenceInDays = Math.floor(differenceInMs / (1000 * 60 * 60 * 24))

    if (differenceInMinutes < 60) {
      return differenceInMinutes === 1
        ? `modified ${differenceInMinutes} minute ago`
        : `modified ${differenceInMinutes} minutes ago`
    } else if (differenceInHours < 24) {
      return differenceInHours === 1
        ? `modified ${differenceInHours} hour ago`
        : `modified ${differenceInHours} hours ago`
    } else {
      return differenceInDays === 1 ? `modified ${differenceInDays} day ago` : `modified ${differenceInDays} days ago`
    }
  }

  const updateProjectTimes = () => {
    const updatedTimes = recent.reduce(
      (acc, proj) => {
        acc[proj.path] = compareLastOpened(proj.lastOpenedAt)
        return acc
      },
      {} as { [key: string]: string },
    )

    if (JSON.stringify(updatedTimes) !== JSON.stringify(projectTimes)) {
      setProjectTimes(updatedTimes)
    }
  }

  useEffect(() => {
    updateProjectTimes()

    intervalRef.current = setInterval(() => {
      updateProjectTimes()
    }, 60000)

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current)
    }
  }, [])

  // Refetch from projects.json (the same source as the initial hydration).
  // The project service evicts the dead entry on ENOENT before returning,
  // so this read shows the post-eviction list.
  const updateUserRecentProjects = async () => {
    const recentList = await project.getRecentProjects()
    setRecent(recentList)
  }

  const handleOpenProjectByPath = async (projectPath: string) => {
    const result = await project.openProjectByPath(projectPath)
    if (result.success && result.data) {
      handleOpenProjectResponse(result.data)
      return
    }
    void updateUserRecentProjects()
    toast({
      title: i18n.t('workspace:recentProjects.cannotOpenTitle'),
      description:
        result.error?.description ??
        i18n.t('workspace:recentProjects.pathMissing', { path: projectPath }),
      variant: 'fail',
    })
  }

  // Disk untouched, fires immediately: re-opening the project re-adds it to recents.
  // "Delete project" routes through a confirm modal instead, since its blast radius is rm -rf.
  const handleRemoveFromList = async (projectPath: string) => {
    const result = await project.removeRecentProject(projectPath)
    if (!result.success) {
      toast({
        title: i18n.t('workspace:recentProjects.removeFailedTitle'),
        description: result.error ?? i18n.t('workspace:recentProjects.unexpectedError'),
        variant: 'fail',
      })
    }
    const refreshed = await project.getRecentProjects()
    setRecent(refreshed)
  }

  const handleDeleteProjectRequest = (projectName: string, projectPath: string) => {
    openModal('confirm-delete-project', { projectName, projectPath })
  }

  /** web 形态：把浏览器内工程迁移到用户选择的本地文件夹（动态 import，桌面不加载 web 模块）。 */
  const handleMigrateToFolder = async (_projectName: string, projectPath: string) => {
    if (typeof window.showDirectoryPicker !== 'function') return
    const [{ migrateProjectToFolder }, { t }] = await Promise.all([
      import('../../../../middleware/adapters/web/migrate'),
      import('../../../../middleware/adapters/web/i18n-web'),
    ])
    let handle: FileSystemDirectoryHandle
    try {
      handle = await window.showDirectoryPicker({ mode: 'readwrite' })
    } catch {
      return // 用户取消
    }
    try {
      const recordId = projectPath.replace('/web/', '')
      const newPath = await migrateProjectToFolder(recordId, handle)
      // 当前正开着这个工程则就地切换路径；最近列表同步新旧。
      if (store.getState().project.meta.path === projectPath) {
        store.getState().projectActions.updateMetaPath(newPath)
      }
      await project.removeRecentProject(projectPath).catch(() => ({ success: true }))
      const refreshed = await project.getRecentProjects()
      setRecent(refreshed)
      setRecentProjects(refreshed)
      toast({ title: t('migrate.success'), description: handle.name, variant: 'default' })
    } catch (error) {
      const denied = error instanceof DOMException && error.name === 'NotAllowedError'
      toast({
        title: denied ? t('migrate.permissionDenied') : t('migrate.failed'),
        description: denied ? undefined : error instanceof Error ? error.message : String(error),
        variant: 'fail',
      })
    }
  }

  const entries = useMemo(() => {
    const filter = searchNameFilterValue.trim().toLowerCase()
    const cloudProjects = cloud?.status === 'ok' ? cloud.projects : []

    const all: GridEntry[] = [
      ...recentProjects.map(
        (proj): GridEntry => ({
          kind: 'local',
          key: `local:${proj.path}`,
          name: proj.name ?? '',
          time: new Date(proj.lastOpenedAt).getTime(),
          project: proj,
        }),
      ),
      ...cloudProjects
        .filter((summary) => !filter || summary.name.toLowerCase().includes(filter))
        .map(
          (summary): GridEntry => ({
            kind: 'cloud',
            key: `cloud:${summary.id}`,
            name: summary.name,
            time: new Date(summary.updatedAt).getTime(),
            summary,
          }),
        ),
    ]

    return all.sort((a, b) => (orderBy === 'Name' ? a.name.localeCompare(b.name) : b.time - a.time))
  }, [recentProjects, cloud, searchNameFilterValue, orderBy])

  return (
    <section
      // `flex-1 min-h-0`, not a percentage: the cloud section above is as tall as its rows, and a
      // fixed share of the column pushed this one past the `overflow-hidden` main, clipping the
      // last row even with its own scroll at the end.
      className='flex min-h-0 w-full flex-1 select-none flex-col pr-9 4xl:pr-0'
      {...props}
    >
      <h2 className='mb-6 flex  cursor-default justify-start font-caption text-xl font-medium text-neutral-1000 dark:text-white'>
        {i18n.t('workspace:recentProjects.heading')}
      </h2>
      <div className='scroll-area flex min-h-0 w-full flex-1 flex-wrap content-start gap-[25px] overflow-y-auto pb-2'>
        {entries.map((entry) => {
          if (entry.kind === 'cloud') {
            return <CloudProjectCard key={entry.key} summary={entry.summary} />
          }

          const proj = entry.project

          return (
            <div key={entry.key} className='group relative'>
              <File
                onClick={() => void handleOpenProjectByPath(proj.path)}
                className='overflow-hidden'
                projectName={proj.name}
                projectPath={proj.path}
                lastModified={projectTimes[proj.path]}
              />
              {/* top-7 sits just inside the folder body's SVG shape, clear of the tab above it.
                Stops click propagation so opening the menu doesn't also fire the card's onClick. */}
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    aria-label={i18n.t('workspace:recentProjects.projectActions')}
                    onClick={(e) => e.stopPropagation()}
                    className='absolute right-2 top-7 rounded p-1 hover:bg-black/20 focus:outline-none dark:hover:bg-black/40'
                    title={i18n.t('workspace:recentProjects.moreActions')}
                  >
                    <svg className='h-4 w-4 text-white' viewBox='0 0 16 16' fill='currentColor' aria-hidden='true'>
                      <path d='M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM1.5 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm13 0a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z' />
                    </svg>
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    side='bottom'
                    align='end'
                    sideOffset={4}
                    onCloseAutoFocus={(e) => e.preventDefault()}
                    className='z-[60] min-w-[180px] overflow-hidden rounded-md border border-neutral-200 bg-white py-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900'
                  >
                    {canPublish && (
                      <DropdownMenu.Item
                        onSelect={() => setProjectToUpload({ name: proj.name, path: proj.path })}
                        className={cn(
                          'flex cursor-pointer select-none items-center gap-2 px-3 py-1.5 text-xs outline-none',
                          // blue-500 for the hover tint: text-brand's var() can't take Tailwind's /5 opacity modifier.
                          'text-brand hover:bg-blue-500/5 dark:hover:bg-blue-500/10',
                        )}
                      >
                        <CloudUpload className='h-3.5 w-3.5 text-brand' />
                        {i18n.t('workspace:recentProjects.uploadToCloud')}
                      </DropdownMenu.Item>
                    )}
                    <DropdownMenu.Item
                      onSelect={() => void handleRemoveFromList(proj.path)}
                      className={cn(
                        'flex cursor-pointer select-none items-center gap-2 px-3 py-1.5 text-xs outline-none',
                        'text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800',
                      )}
                    >
                      <svg className='h-3.5 w-3.5 text-neutral-500' viewBox='0 0 16 16' fill='currentColor'>
                        <path d='M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.75.75 0 1 1 1.06 1.06L9.06 8l3.22 3.22a.75.75 0 1 1-1.06 1.06L8 9.06l-3.22 3.22a.75.75 0 0 1-1.06-1.06L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z' />
                      </svg>
                      {i18n.t('workspace:recentProjects.removeFromList')}
                    </DropdownMenu.Item>
                    {/* web 形态：浏览器内（/web/<id>）工程可一键迁移成真实文件夹工程。
                        桌面路径永不起 /web 前缀，此条自然只在 web 出现。 */}
                    {proj.path.startsWith('/web/') && (
                      <DropdownMenu.Item
                        onSelect={() => void handleMigrateToFolder(proj.name, proj.path)}
                        className={cn(
                          'flex cursor-pointer select-none items-center gap-2 px-3 py-1.5 text-xs outline-none',
                          'text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800',
                        )}
                      >
                        <svg className='h-3.5 w-3.5 text-neutral-500' viewBox='0 0 16 16' fill='currentColor'>
                          <path d='M1.5 3.25a.75.75 0 0 1 .75-.75h3.18l.9.9h6.42a.75.75 0 0 1 .75.75v7.5a.75.75 0 0 1-.75.75H2.25a.75.75 0 0 1-.75-.75v-7.5Zm1.5 3v4.5h9.5v-5H7.02l-.9-.9H3v1.4Z' />
                        </svg>
                        {i18n.t('web:migrate.toFolder')}
                      </DropdownMenu.Item>
                    )}
                    <DropdownMenu.Item
                      onSelect={() => handleDeleteProjectRequest(proj.name, proj.path)}
                      className={cn(
                        'flex cursor-pointer select-none items-center gap-2 px-3 py-1.5 text-xs outline-none',
                        'text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40',
                      )}
                    >
                      <svg className='h-3.5 w-3.5' viewBox='0 0 16 16' fill='currentColor'>
                        <path d='M11 1.75V3h2.25a.75.75 0 0 1 0 1.5H2.75a.75.75 0 0 1 0-1.5H5V1.75C5 .784 5.784 0 6.75 0h2.5C10.216 0 11 .784 11 1.75ZM6.5 1.75V3h3V1.75a.25.25 0 0 0-.25-.25h-2.5a.25.25 0 0 0-.25.25ZM4.005 5.073a.75.75 0 0 1 .673.627l.79 5.532a.75.75 0 0 0 .742.643h3.58a.75.75 0 0 0 .742-.643l.79-5.532a.75.75 0 0 1 1.49.214l-.79 5.532A2.25 2.25 0 0 1 9.79 13.5H6.21a2.25 2.25 0 0 1-2.23-1.928l-.79-5.532a.75.75 0 0 1 .626-.867Z' />
                      </svg>
                      {i18n.t('workspace:recentProjects.deleteProject')}
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>
          )
        })}
        {cloud === null ? (
          <div role='status' aria-label={i18n.t('workspace:recentProjects.loadingCloud')} className='contents'>
            {[0, 1, 2].map((index) => (
              <CloudProjectPlaceholder key={index} />
            ))}
          </div>
        ) : null}
      </div>

      {/* One dialog for the whole list rather than one per card: only a single upload can
          be in flight, and mounting a modal per project would have every card ask Edge for
          the folder list. */}
      {projectToUpload && (
        <UploadToCloudModal
          open
          onOpenChange={(next) => {
            if (!next) setProjectToUpload(null)
          }}
          projectPath={projectToUpload.path}
          projectName={projectToUpload.name}
          onUploaded={() => {
            toast({
              title: i18n.t('workspace:recentProjects.uploadedTitle'),
              description: i18n.t('workspace:recentProjects.uploadedDesc', { name: projectToUpload.name }),
              variant: 'default',
            })
            setProjectToUpload(null)
            // Before the toast is even read: the project belongs at the top of the cloud
            // list, and seeing it land there is the confirmation that matters.
            onProjectUploaded?.()
          }}
        />
      )}
    </section>
  )
}

export default DisplayRecentProjects

export type DisplayRecentProjectsComponent = typeof DisplayRecentProjects
