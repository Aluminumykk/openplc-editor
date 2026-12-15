/**
 * 默认 Worker 创建（单独成文件的原因：`import.meta` 只在 esnext 模块下合法）。
 *
 * webpack 的 ts-loader 对 web 构建覆盖 module=esnext，本文件随 bundle 编译为
 * ESM chunk，webpack 解析器认 `new Worker(new URL('./worker.ts', import.meta.url))`
 * 字面量并把 worker.ts 拆成独立 worker chunk。
 *
 * 根 tsconfig 是 CommonJS（与 Electron 主进程共享），tsc/ts-jest 会对此处报
 * TS1343 / 运行时报 "Cannot use 'import.meta' outside a module"——因此 client.ts
 * 经惰性动态 import() 加载本模块：jest 单测注入假 worker，永远不会加载这里；
 * 浏览器里则正常进入本工厂。
 */

export function createDefaultWorker(): Worker {
  // 注意：`new Worker` 的第一参必须是字面量 `new URL(...)` 表达式——webpack
  // WorkerPlugin 只认这种内联形态（先赋给变量会退化成普通资产 URL）。
  // @ts-expect-error -- import.meta.url 需 esnext 模块；仅 webpack（ts-loader esnext）下合法
  return new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
}