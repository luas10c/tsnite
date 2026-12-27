import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as moduleApi from 'node:module'

import { resolveSync, loadSync, setLoaderOptions } from './loader.js'
import type { CheckFormat } from './loader.js'

const { register, registerHooks } = moduleApi as unknown as {
  register?: (
    specifier: string | URL,
    parentURL?: string | URL,
    options?: unknown
  ) => void
  registerHooks?: (hooks: {
    resolve?: typeof resolveSync
    load?: typeof loadSync
  }) => unknown
}

const params = new URL(import.meta.url).searchParams
const checkFormatParam = params.get('checkFormat')
const checkFormat: CheckFormat | undefined =
  checkFormatParam === 'compact' || checkFormatParam === 'full' ? checkFormatParam : undefined

const options = {
  check: params.get('check') === '1',
  checkFormat,
  verbose: params.get('verbose') === '1',
  noCache: params.get('noCache') === '1',
  noSourcemap: params.get('noSourcemap') === '1',
  watch: params.get('watch') === '1',
  restart: params.get('restart') === '1',
  tsconfig: params.get('tsconfig') || undefined
}

setLoaderOptions(options)

if (typeof registerHooks === 'function') {
  registerHooks({
    resolve: resolveSync,
    load: loadSync
  })
} else if (typeof register === 'function') {
  const currentDir =
    import.meta.dirname ?? dirname(fileURLToPath(import.meta.url))
  const loaderUrl = pathToFileURL(join(currentDir, 'loader.js'))
  loaderUrl.search = params.toString()

  register(loaderUrl.href)
} else {
  throw new Error('Unsupported Node.js version: module hooks are not available!')
}
