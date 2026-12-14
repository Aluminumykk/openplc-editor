/**
 * Emits the bundled IEC 61131-3 system libraries (the .stlib archives
 * strucpp ships in `node_modules/strucpp/libs/`) into the web build as
 * static assets under `libs/`, plus a `libs/index.json` manifest the
 * web library/stlib-source adapters fetch.
 *
 * Emitting through `compilation.emitAsset` (instead of copying to disk)
 * keeps webpack-dev-server's in-memory output working unchanged, so the
 * same plugin serves both `webpack serve` and the production build.
 */

import fs from 'fs'
import { join } from 'path'

import webpack from 'webpack'

const STLIBS_DIR = join(__dirname, '../../../node_modules/strucpp/libs')

export class WebStlibsPlugin {
  apply(compiler: webpack.Compiler): void {
    compiler.hooks.thisCompilation.tap('WebStlibsPlugin', (compilation) => {
      compilation.hooks.processAssets.tap(
        {
          name: 'WebStlibsPlugin',
          stage: webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONS,
        },
        () => {
          let files: string[] = []
          try {
            files = fs
              .readdirSync(STLIBS_DIR)
              .filter((name) => name.endsWith('.stlib'))
              .sort((a, b) => a.localeCompare(b))
          } catch {
            compilation.warnings.push(
              new webpack.WebpackError(`WebStlibsPlugin: ${STLIBS_DIR} not found — no system libraries emitted`),
            )
            return
          }
          const names: string[] = []
          for (const file of files) {
            const content = fs.readFileSync(join(STLIBS_DIR, file))
            compilation.emitAsset(`libs/${file}`, new webpack.sources.RawSource(content))
            names.push(file.replace(/\.stlib$/, ''))
          }
          compilation.emitAsset('libs/index.json', new webpack.sources.RawSource(JSON.stringify({ libraries: names })))
        },
      )
    })
  }
}
