/**
 * File System Access API 的最小环境类型声明。
 *
 * TS 的 lib.dom 自带 FileSystemDirectoryHandle / FileSystemFileHandle，
 * 但不带入口函数 showDirectoryPicker 与 showSaveFilePicker——官方
 * 类型在 @types/wicg-file-system-access 包里。为避免新增依赖，
 * 这里只声明我们用到的最小接口。
 */

interface OpenDirectoryOptions {
  id?: string
  mode?: 'read' | 'readwrite'
}

interface SaveFilePickerOptions {
  suggestedName?: string
}

interface Window {
  showDirectoryPicker?(options?: OpenDirectoryOptions): Promise<FileSystemDirectoryHandle>
  showSaveFilePicker?(options?: SaveFilePickerOptions): Promise<FileSystemFileHandle>
}

/** TS lib.dom 在此版本未声明目录句柄的异步迭代器，按 File System Access 标准补齐。 */
interface FileSystemDirectoryHandle {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>
  values(): AsyncIterableIterator<FileSystemHandle>
  [Symbol.asyncIterator](): AsyncIterableIterator<[string, FileSystemHandle]>
}
