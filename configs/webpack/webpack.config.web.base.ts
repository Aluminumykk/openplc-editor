/**
 * Shared webpack partial for the pure-browser (no Electron) build.
 *
 * Deliberately does NOT merge `webpack.config.base.ts`: that base carries
 * the desktop externals (serialport, ssh2, socket.io-client) and a
 * CommonJS output library — both wrong for a static SPA. Everything the
 * web build needs is declared here.
 */

import autoprefixer from 'autoprefixer'
import MonacoEditorWebpackPlugin from 'monaco-editor-webpack-plugin'
import { join } from 'path'
import tailwindcss from 'tailwindcss'
import webpack from 'webpack'
import TsconfigPathsPlugins from 'tsconfig-paths-webpack-plugin'

import { getAppInfoDefines } from './webpack.app-info'
import { WebRbcppWasmPlugin } from './plugins/web-rbcpp-wasm-plugin'
import { WebStlibsPlugin } from './plugins/web-stlibs-plugin'
import webpackPaths from './webpack.paths'

const srcPath = webpackPaths.srcPath

export const webEntry = join(srcPath, 'main.web.tsx')

export const webModuleRules: webpack.RuleSetRule[] = [
  {
    test: /\.[jt]sx?$/,
    exclude: /node_modules/,
    use: {
      loader: 'ts-loader',
      options: {
        transpileOnly: true,
        compilerOptions: {
          module: 'esnext',
        },
      },
    },
  },
  {
    test: /\.s?(c|a)ss$/,
    use: [
      'style-loader',
      {
        loader: 'css-loader',
        options: {
          modules: true,
          sourceMap: true,
          importLoaders: 1,
        },
      },
      'sass-loader',
    ],
    include: /\.module\.s?(c|a)ss$/,
  },
  {
    test: /\.s?css$/,
    use: [
      'style-loader',
      'css-loader',
      'sass-loader',
      {
        loader: 'postcss-loader',
        options: {
          postcssOptions: {
            plugins: [tailwindcss, autoprefixer],
          },
        },
      },
    ],
    exclude: /\.module\.s?(c|a)ss$/,
  },
  {
    test: /\.(woff|woff2|eot|ttf|otf)$/i,
    type: 'asset/resource',
  },
  // rbcpp WASM 会话壳（工位 A 产物）：任何经 `?url` 或裸模块引入的 .wasm
  // 都按内容 hash 发布为独立资产，绝不内联进 JS。胶水本体由
  // WebRbcppWasmPlugin 发布到 rbcpp-wasm/（运行时由 Worker 按 manifest 取，
  // 不参与静态打包——robocpp 产物目录缺失时构建不得失败）。
  {
    test: /\.wasm$/,
    type: 'asset/resource',
    generator: {
      filename: 'wasm/[name].[contenthash][ext]',
    },
  },
  // Static JS assets — used by the STruC++ LSP worker and the basedpyright
  // worker. Both are pre-built bundles that webpack must NOT re-bundle;
  // importing them with `?url` returns the emitted asset's URL.
  {
    resourceQuery: /^\?url$/,
    type: 'asset/resource',
  },
  {
    test: /\.(png|jpg|jpeg|gif)$/i,
    type: 'asset/resource',
  },
  {
    test: /\.svg$/,
    use: [
      {
        loader: '@svgr/webpack',
        options: {
          prettier: false,
          svgo: false,
          svgoConfig: {
            plugins: [{ removeViewBox: false }],
          },
          titleProp: true,
          ref: true,
        },
      },
      'file-loader',
    ],
  },
]

export const webResolve: webpack.ResolveOptions = {
  extensions: ['.js', '.jsx', '.json', '.ts', '.tsx'],
  modules: [srcPath, 'node_modules'],
  plugins: [
    new TsconfigPathsPlugins({
      configFile: join(__dirname, '../../tsconfig.json'),
    }),
  ],
}

export const webTarget = 'web'

/**
 * dev/prod 一致的 experiments：asyncWebAssembly 让 webpack 5 能处理
 * .wasm 模块（当前 web 构建没有静态 wasm 导入，为 rbcpp 运行时与
 * 未来依赖铺路；与上面的 .wasm asset/resource 规则配套）。
 */
export const webExperiments: webpack.Configuration['experiments'] = {
  asyncWebAssembly: true,
}

export const webSharedPlugins = [
  new webpack.EnvironmentPlugin({
    NODE_ENV: 'production',
    OPENPLC_E2E_DEBUG_SEAM: '',
  }),
  new webpack.DefinePlugin({
    ...getAppInfoDefines(),
  }),
  new MonacoEditorWebpackPlugin({
    // Same language set as the desktop renderer build — see
    // webpack.config.renderer.prod.ts for the rationale.
    languages: ['python', 'json'],
  }),
  new WebStlibsPlugin(),
  new WebRbcppWasmPlugin(),
]
