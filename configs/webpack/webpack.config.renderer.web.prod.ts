/**
 * Production build for the pure-browser (static SPA) build.
 *
 * Usage: npx webpack --config configs/webpack/webpack.config.renderer.web.prod.ts
 * (or `npm run build:web` — see package.json)
 *
 * `WEB_PUBLIC_PATH` overrides output.publicPath for subdirectory hosting
 * (e.g. GitHub Pages project sites at /<repo>/).
 */

import CssMinimizerPlugin from 'css-minimizer-webpack-plugin'
import HtmlWebpackPlugin from 'html-webpack-plugin'
import MiniCssExtractPlugin from 'mini-css-extract-plugin'
import { join } from 'path'
import TerserPlugin from 'terser-webpack-plugin'
import webpack from 'webpack'
import { BundleAnalyzerPlugin } from 'webpack-bundle-analyzer'
import { merge } from 'webpack-merge'

import checkNodeEnv from '../../scripts/check-node-env'
import { webEntry, webExperiments, webModuleRules, webResolve, webSharedPlugins, webTarget } from './webpack.config.web.base'
import webpackPaths from './webpack.paths'

checkNodeEnv('production')

const configuration: webpack.Configuration = {
  devtool: 'source-map',

  mode: 'production',

  target: webTarget,

  experiments: webExperiments,

  entry: {
    web: webEntry,
  },

  output: {
    path: webpackPaths.distWebPath,
    publicPath: process.env.WEB_PUBLIC_PATH || './',
    filename: '[name].[contenthash].js',
    clean: true,
  },

  module: {
    rules: webModuleRules.map((rule) => {
      // Swap style-loader for the extracted-CSS loader in production.
      const use = Array.isArray(rule.use) ? rule.use : rule.use ? [rule.use] : []
      if (use.includes('style-loader')) {
        return {
          ...rule,
          use: use.map((loader) => (loader === 'style-loader' ? MiniCssExtractPlugin.loader : loader)),
        }
      }
      return rule
    }),
  },

  resolve: webResolve,

  optimization: {
    minimize: true,
    minimizer: [new TerserPlugin(), new CssMinimizerPlugin()],
  },

  plugins: [
    ...webSharedPlugins,
    new MiniCssExtractPlugin({
      filename: 'style.[contenthash].css',
    }),
    new BundleAnalyzerPlugin({
      analyzerMode: process.env.ANALYZE === 'true' ? 'server' : 'disabled',
      analyzerPort: 8890,
    }),
    new HtmlWebpackPlugin({
      filename: 'index.html',
      template: join(webpackPaths.srcPath, 'index.web.ejs'),
      chunks: ['web'],
      minify: {
        collapseWhitespace: true,
        removeAttributeQuotes: true,
        removeComments: true,
      },
      isDevelopment: false,
    }),
  ],
}

export default merge(configuration, {})
