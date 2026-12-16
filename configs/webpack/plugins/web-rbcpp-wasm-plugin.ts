/**
 * Publishes the rbcpp WASM session shell (工位 A 产物) into the web build.
 *
 * Source: `robocpp/target/wasm32-unknown-unknown/release/web/` — the
 * wasm-bindgen `--target web` glue (`rbcpp_wasm.js`) plus its binary
 * (`rbcpp_wasm_bg.wasm`). Both are emitted as content-hashed assets under
 * `rbcpp-wasm/`, together with a fixed-path `manifest.json` naming them.
 *
 * Why a plugin and not a plain asset rule alone: the glue is deliberately
 * NOT imported by any bundled module — it is fetched at runtime by the
 * PLC-session Web Worker (see `src/middleware/adapters/web/wasm/worker.ts`).
 * A static or `?url` import would hard-fail the build whenever the robocpp
 * artifact directory has not been produced yet; this plugin degrades to a
 * warning instead, and the client falls back to its in-memory mock.
 *
 * Emitting through `compilation.emitAsset` keeps webpack-dev-server's
 * in-memory output working unchanged (same rationale as WebStlibsPlugin).
 */

import { createHash } from 'crypto'
import fs from 'fs'
import { join } from 'path'

import webpack from 'webpack'

import webpackPaths from '../webpack.paths'

const DEFAULT_WASM_DIR = join(
  webpackPaths.rootPath,
  '..',
  'robocpp',
  'target',
  'wasm32-unknown-unknown',
  'release',
  'web',
)

const GLUE_FILE = 'rbcpp_wasm.js'
const BINARY_FILE = 'rbcpp_wasm_bg.wasm'
const MANIFEST_FILE = 'rbcpp-wasm/manifest.json'

/**
 * 产物目录解析（先到先得）：
 *   1. `RBCPP_WASM_DIR` 环境变量——本地联调指向 robocpp 最新构建；
 *   2. 仓库旁的 robocpp checkout（`../robocpp/target/...`，本工作区形态）；
 *   3. 仓库内 vendor 副本（`vendor/rbcpp-wasm/`）——**推送/CI/任何陌生机器
 *      的兜底**：clone 即含 rbcpp wasm 产物，静态站构建不会静默降级成
 *      内存 mock。vendor 副本更新方式：robocpp 重新构建后把
 *      `target/wasm32-unknown-unknown/release/web/` 的两个产物拷回。
 * 三者皆无 → 构建警告 + 运行时降级 mock（与旧行为一致，但不沉默——
 * 警告里点名了三个候选位置）。
 */
function resolveWasmDir(): { dir: string; source: string } | null {
  const candidates: Array<{ dir: string; source: string }> = []
  if (process.env.RBCPP_WASM_DIR) {
    candidates.push({ dir: process.env.RBCPP_WASM_DIR, source: 'RBCPP_WASM_DIR' })
  }
  candidates.push({ dir: DEFAULT_WASM_DIR, source: 'robocpp checkout' })
  candidates.push({
    dir: join(webpackPaths.rootPath, 'vendor', 'rbcpp-wasm'),
    source: 'in-repo vendor',
  })
  return (
    candidates.find(
      (candidate) =>
        fs.existsSync(join(candidate.dir, GLUE_FILE)) && fs.existsSync(join(candidate.dir, BINARY_FILE)),
    ) ?? null
  )
}

function contentHash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 10)
}

export class WebRbcppWasmPlugin {
  apply(compiler: webpack.Compiler): void {
    compiler.hooks.thisCompilation.tap('WebRbcppWasmPlugin', (compilation) => {
      compilation.hooks.processAssets.tap(
        {
          name: 'WebRbcppWasmPlugin',
          stage: webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONS,
        },
        () => {
          const resolved = resolveWasmDir()
          if (resolved === null) {
            compilation.warnings.push(
              new webpack.WebpackError(
                'WebRbcppWasmPlugin: rbcpp WASM 产物缺失——试过 RBCPP_WASM_DIR、' +
                  `${DEFAULT_WASM_DIR}、vendor/rbcpp-wasm/ 均无 ${GLUE_FILE}；` +
                  'web 运行时将走内存 mock 降级（createWasmSession → isWasmRuntimeLive() === false）。',
              ),
            )
            return
          }
          const dir = resolved.dir
          if (resolved.source === 'in-repo vendor') {
            compilation.warnings.push(
              new webpack.WebpackError(
                'WebRbcppWasmPlugin: 使用仓库内 vendor/rbcpp-wasm/ 副本（非 robocpp 最新构建）。',
              ),
            )
          }
          const gluePath = join(dir, GLUE_FILE)
          const binaryPath = join(dir, BINARY_FILE)
          const glue = fs.readFileSync(gluePath)
          const binary = fs.readFileSync(binaryPath)
          const glueName = `${GLUE_FILE.replace(/\.js$/, '')}.${contentHash(glue)}.js`
          const binaryName = `${BINARY_FILE.replace(/\.wasm$/, '')}.${contentHash(binary)}.wasm`
          // manifest 存相对输出根的路径（worker 直接以脚本 URL 为基解析）。
          const glueAssetPath = `rbcpp-wasm/${glueName}`
          const binaryAssetPath = `rbcpp-wasm/${binaryName}`
          compilation.emitAsset(glueAssetPath, new webpack.sources.RawSource(glue))
          compilation.emitAsset(binaryAssetPath, new webpack.sources.RawSource(binary))
          compilation.emitAsset(
            MANIFEST_FILE,
            new webpack.sources.RawSource(Buffer.from(JSON.stringify({ glue: glueAssetPath, wasm: binaryAssetPath }), 'utf8')),
          )
        },
      )
    })
  }
}