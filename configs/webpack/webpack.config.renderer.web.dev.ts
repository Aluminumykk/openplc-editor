/**
 * Webpack dev config for the pure-browser build.
 *
 * Usage: npx webpack serve --config configs/webpack/webpack.config.renderer.web.dev.ts
 * (or `npm run start:web` — see package.json)
 */

import 'webpack-dev-server'

import ReactRefreshWebpackPlugin from '@pmmmwh/react-refresh-webpack-plugin'
import HtmlWebpackPlugin from 'html-webpack-plugin'
import { join } from 'path'
import webpack from 'webpack'
import { merge } from 'webpack-merge'

import { webEntry, webExperiments, webModuleRules, webResolve, webSharedPlugins, webTarget } from './webpack.config.web.base'
import webpackPaths from './webpack.paths'

const port = Number(process.env.WEB_PORT || 1314)

const configuration: webpack.Configuration = {
  devtool: 'inline-source-map',

  mode: 'development',

  target: webTarget,

  experiments: webExperiments,

  entry: {
    // dev-server 而非 only-dev-server：模块无人 accept 时回退整页刷新，
    // 避免 ts-loader（无 babel react-refresh 注入）场景下热更静默失效。
    'web.dev': ['webpack/hot/dev-server', webEntry],
  },

  output: {
    path: webpackPaths.distWebPath,
    publicPath: '/',
    filename: '[name].js',
  },

  module: {
    rules: webModuleRules,
  },

  resolve: webResolve,

  plugins: [
    ...webSharedPlugins,
    new webpack.NoEmitOnErrorsPlugin(),
    new ReactRefreshWebpackPlugin({ overlay: false }),
    new HtmlWebpackPlugin({
      filename: 'index.html',
      template: join(webpackPaths.srcPath, 'index.web.ejs'),
      chunks: ['web.dev'],
      minify: {
        collapseWhitespace: true,
        removeAttributeQuotes: true,
        removeComments: true,
      },
      isDevelopment: true,
    }),
  ],

  devServer: {
    port,
    compress: true,
    hot: true,
    static: { publicPath: '/' },
    historyApiFallback: { verbose: true },
    client: {
      overlay: {
        errors: true,
        warnings: true,
        runtimeErrors: false,
      },
    },
  },
}

export default merge(configuration, {})
