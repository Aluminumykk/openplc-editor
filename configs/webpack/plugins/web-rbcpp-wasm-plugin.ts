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
          const dir = process.env.RBCPP_WASM_DIR || DEFAULT_WASM_DIR
          const gluePath = join(dir, GLUE_FILE)
          const binaryPath = join(dir, BINARY_FILE)
          if (!fs.existsSync(gluePath) || !fs.existsSync(binaryPath)) {
            compilation.warnings.push(
              new webpack.WebpackError(
                `WebRbcppWasmPlugin: ${dir} — rbcpp WASM 胶水/二进制缺失，跳过发布；` +
                  'web 运行时将走内存 mock 降级（createWasmSession → isWasmRuntimeLive() === false）。',
              ),
            )
            return
          }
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