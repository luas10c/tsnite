import { transform, transformSync } from '@oxsun/transform'
import type { TransformDiagnostic, TransformOptions } from '@oxsun/transform'
import { fileURLToPath } from 'node:url'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve as resolvePath } from 'node:path'
import { createHash } from 'node:crypto'

import { parse } from './json5'
import {
  ensureTranspileCacheDir,
  ensureTranspileCacheDirSync,
  getTranspileCacheFile,
  setTSConfigPath
} from './cache'
import {
  flushTranspileSummary,
  formatDurationNs,
  handleTransformError,
  injectFlushBeforeEvaluate,
  recordTranspileTime,
  reportDiagnostics
} from './reporter'
import type { CheckFormat } from './reporter'
import {
  hasTypeScriptExtension,
  resolveSyncWithTSConfig,
  resolveWithTSConfig,
  stripUrlQueryAndHash
} from './resolver'
import type {
  ResolveHookContext,
  ResolveHookResult,
  TSConfigPaths
} from './resolver'

export { flushTranspileSummary, formatDurationNs }
export type { CheckFormat, ResolveHookContext, ResolveHookResult }

export type LoaderOptions = {
  check?: boolean
  checkFormat?: CheckFormat
  verbose?: boolean
  noCache?: boolean
  noSourcemap?: boolean
  watch?: boolean
  restart?: boolean
  tsconfig?: string
}

function parseCheckFormatParam(value: string | null): CheckFormat | undefined {
  if (value === 'compact' || value === 'full') return value
  return undefined
}

const initialParams = new URL(import.meta.url).searchParams
const loaderOptions: LoaderOptions = {
  check: initialParams.get('check') === '1',
  checkFormat: parseCheckFormatParam(initialParams.get('checkFormat')),
  verbose: initialParams.get('verbose') === '1',
  noCache: initialParams.get('noCache') === '1',
  noSourcemap: initialParams.get('noSourcemap') === '1',
  watch: initialParams.get('watch') === '1',
  restart: initialParams.get('restart') === '1',
  tsconfig: initialParams.get('tsconfig') || undefined
}

if (loaderOptions.tsconfig !== undefined) {
  setTSConfigPath(loaderOptions.tsconfig)
}

export function setLoaderOptions(options: LoaderOptions): void {
  Object.assign(loaderOptions, options)
  tsconfigCache.loaded = false
  tsconfigCache.configHash = null
  if (options.tsconfig !== undefined) {
    setTSConfigPath(options.tsconfig)
  }
}

export type LoadHookContext = {
  conditions?: string[]
  format?: string | null
  importAttributes?: Record<string, string>
}

export type LoadHookResult = {
  format: string | null
  shortCircuit?: boolean
  source?: string | ArrayBuffer | SharedArrayBuffer | Uint8Array
}

const tsconfigCache: TSConfigPaths & {
  loaded: boolean
  configHash: string | null
} = { loaded: false, paths: null, baseUrl: null, configHash: null }

const transpileCache = new Map<string, TranspileCacheEntry>()

const MAX_TRANSPILE_CACHE_ENTRIES = 256

function isCheckEnabled(): boolean {
  return loaderOptions.check === true
}

function getCheckFormat(): CheckFormat {
  if (loaderOptions.checkFormat === 'compact' || loaderOptions.checkFormat === 'full') {
    return loaderOptions.checkFormat
  }
  return loaderOptions.verbose === true ? 'full' : 'compact'
}

function isCacheDisabled(): boolean {
  return loaderOptions.noCache === true
}

function isSourcemapEnabled(): boolean {
  return loaderOptions.noSourcemap !== true
}

function isWatchEnabled(): boolean {
  return loaderOptions.watch === true
}

function getTSConfigFilePath(): string {
  return resolvePath(process.cwd(), loaderOptions.tsconfig || 'tsconfig.json')
}

type TranspileCacheEntry = {
  code: string
  diagnostics?: TransformDiagnostic[]
  mtimeMs: number
  size: number
  configHash: string
}

function hash(value: string): string {
  return createHash('sha1').update(value).digest('hex')
}

function getConfigHash(
  baseUrl: string | null,
  paths: Record<string, string[]> | null,
  check: boolean,
  sourcemap: boolean
): string {
  if (tsconfigCache.configHash !== null) {
    return tsconfigCache.configHash
  }

  const computed = hash(
    JSON.stringify({
      baseUrl: baseUrl || process.cwd(),
      paths: paths ?? {},
      check,
      sourcemap
    })
  )
  tsconfigCache.configHash = computed
  return computed
}

function isCacheEntryValid(
  entry: TranspileCacheEntry,
  mtimeMs: number,
  size: number,
  configHash: string
): boolean {
  return (
    entry.mtimeMs === mtimeMs &&
    entry.size === size &&
    entry.configHash === configHash
  )
}

function getMemoryCachedTranspile(
  filename: string,
  mtimeMs: number,
  size: number,
  configHash: string
): TranspileCacheEntry | null {
  const memoryCached = transpileCache.get(filename)

  if (
    !memoryCached ||
    !isCacheEntryValid(memoryCached, mtimeMs, size, configHash)
  ) {
    return null
  }

  transpileCache.delete(filename)
  transpileCache.set(filename, memoryCached)
  return memoryCached
}

function setMemoryCachedTranspile(
  filename: string,
  entry: TranspileCacheEntry
): void {
  if (transpileCache.has(filename)) {
    transpileCache.delete(filename)
  }

  transpileCache.set(filename, entry)

  if (transpileCache.size <= MAX_TRANSPILE_CACHE_ENTRIES) return

  const oldestKey = transpileCache.keys().next().value
  if (oldestKey) transpileCache.delete(oldestKey)
}

async function readCachedTranspile(
  filename: string,
  mtimeMs: number,
  size: number,
  configHash: string
): Promise<TranspileCacheEntry | null> {
  if (isCacheDisabled()) return null

  const memoryCached = getMemoryCachedTranspile(
    filename,
    mtimeMs,
    size,
    configHash
  )
  if (memoryCached !== null) return memoryCached

  try {
    const raw = await readFile(getTranspileCacheFile(filename), 'utf8')
    const diskCached = JSON.parse(raw) as TranspileCacheEntry

    if (!isCacheEntryValid(diskCached, mtimeMs, size, configHash)) {
      return null
    }

    setMemoryCachedTranspile(filename, diskCached)
    return diskCached
  } catch {
    return null
  }
}

function readCachedTranspileSync(
  filename: string,
  mtimeMs: number,
  size: number,
  configHash: string
): TranspileCacheEntry | null {
  if (isCacheDisabled()) return null

  const memoryCached = getMemoryCachedTranspile(
    filename,
    mtimeMs,
    size,
    configHash
  )
  if (memoryCached !== null) return memoryCached

  try {
    const raw = readFileSync(getTranspileCacheFile(filename), 'utf8')
    const diskCached = JSON.parse(raw) as TranspileCacheEntry

    if (!isCacheEntryValid(diskCached, mtimeMs, size, configHash)) {
      return null
    }

    setMemoryCachedTranspile(filename, diskCached)
    return diskCached
  } catch {
    return null
  }
}

async function writeCachedTranspile(
  filename: string,
  entry: TranspileCacheEntry
): Promise<void> {
  if (isCacheDisabled()) return

  setMemoryCachedTranspile(filename, entry)

  try {
    await ensureTranspileCacheDir()
    await writeFile(getTranspileCacheFile(filename), JSON.stringify(entry))
  } catch {
    return
  }
}

function writeCachedTranspileSync(
  filename: string,
  entry: TranspileCacheEntry
): void {
  if (isCacheDisabled()) return

  setMemoryCachedTranspile(filename, entry)

  try {
    ensureTranspileCacheDirSync()
    writeFileSync(getTranspileCacheFile(filename), JSON.stringify(entry))
  } catch {
    return
  }
}

function parseTSConfigData(data: string, configPath: string): TSConfigPaths {
  const { compilerOptions } = parse<{
    compilerOptions?: {
      paths?: Record<string, string[]>
      baseUrl?: string
    }
  }>(data)

  const paths = compilerOptions?.paths ?? null
  const baseUrl = compilerOptions?.baseUrl
  const configDir = dirname(configPath)

  return {
    paths: paths || null,
    baseUrl: baseUrl ? resolvePath(configDir, baseUrl) : configDir
  }
}

async function loadTSConfig(): Promise<TSConfigPaths> {
  if (tsconfigCache.loaded) {
    return tsconfigCache
  }

  const configPath = getTSConfigFilePath()
  try {
    const data = await readFile(configPath, 'utf-8')
    const parsed = parseTSConfigData(data, configPath)
    tsconfigCache.paths = parsed.paths
    tsconfigCache.baseUrl = parsed.baseUrl
  } catch {
    tsconfigCache.paths = null
    tsconfigCache.baseUrl = process.cwd()
  }

  tsconfigCache.configHash = null
  tsconfigCache.loaded = true
  return tsconfigCache
}

function loadTSConfigSync(): TSConfigPaths {
  if (tsconfigCache.loaded) {
    return tsconfigCache
  }

  const configPath = getTSConfigFilePath()
  try {
    const data = readFileSync(configPath, 'utf-8')
    const parsed = parseTSConfigData(data, configPath)
    tsconfigCache.paths = parsed.paths
    tsconfigCache.baseUrl = parsed.baseUrl
  } catch {
    tsconfigCache.paths = null
    tsconfigCache.baseUrl = process.cwd()
  }

  tsconfigCache.configHash = null
  tsconfigCache.loaded = true
  return tsconfigCache
}

function getTransformOptions(
  url: string,
  check: boolean,
  sourcemap: boolean
): TransformOptions {
  return {
    jsc: {
      parser: {
        syntax: 'typescript',
        tsx: stripUrlQueryAndHash(url).endsWith('.tsx'),
        decorators: true
      },
      target: 'es2022',
      keepClassNames: true,
      check,
      transform: {
        treatConstEnumAsEnum: true,
        decoratorMetadata: true,
        legacyDecorator: true,
        react: {
          runtime: 'automatic'
        }
      }
    },
    module: {
      type: 'esm',
      strict: true
    },
    sourcemap
  }
}

function appendInlineSourceMap(code: string, map: string | null): string {
  if (!map) return code

  const base64 = Buffer.from(map, 'utf8').toString('base64')
  return `${code}\n//# sourceMappingURL=data:application/json;base64,${base64}\n`
}

export async function resolve(
  specifier: string,
  ctx: ResolveHookContext,
  next: (
    specifier: string,
    ctx: ResolveHookContext
  ) => Promise<ResolveHookResult> | Promise<void> | ResolveHookResult
) {
  return resolveWithTSConfig(specifier, ctx, next, loadTSConfig)
}

export function resolveSync(
  specifier: string,
  ctx: ResolveHookContext,
  next: (
    specifier: string,
    ctx: ResolveHookContext
  ) => ResolveHookResult
): ResolveHookResult {
  return resolveSyncWithTSConfig(specifier, ctx, next, loadTSConfigSync)
}

export async function load(
  url: string,
  ctx: unknown,
  next: (url: string, ctx: unknown) => Promise<unknown> | unknown
) {
  if (!url.startsWith('file://') || !hasTypeScriptExtension(url)) {
    return next(url, ctx)
  }

  const { paths, baseUrl } = await loadTSConfig()
  const filename = fileURLToPath(stripUrlQueryAndHash(url))
  const fileStats = await stat(filename)
  const check = isCheckEnabled()
  const checkFormat = getCheckFormat()
  const sourcemap = isSourcemapEnabled()
  const isWatch = isWatchEnabled()
  const configHash = getConfigHash(baseUrl, paths, check, sourcemap)
  const cachedStartNs = process.hrtime.bigint()
  const cached = await readCachedTranspile(
    filename,
    fileStats.mtimeMs,
    fileStats.size,
    configHash
  )

  if (cached !== null) {
    if (loaderOptions.restart !== true) {
      recordTranspileTime(process.hrtime.bigint() - cachedStartNs, isWatch)
    }
    if (check) reportDiagnostics(cached.diagnostics, isWatch, checkFormat)
    return {
      format: 'module',
      source: injectFlushBeforeEvaluate(cached.code, isWatch),
      shortCircuit: true
    }
  }

  const source = await readFile(filename, 'utf8')
  const startNs = process.hrtime.bigint()
  let result
  try {
    result = await transform(
      filename,
      source,
      getTransformOptions(url, check, sourcemap)
    )
  } catch (error) {
    handleTransformError(error, checkFormat)
  }
  const durationNs = process.hrtime.bigint() - startNs
  const code = sourcemap ? appendInlineSourceMap(result.code, result.map) : result.code

  recordTranspileTime(durationNs, isWatch)
  if (check) reportDiagnostics(result.diagnostics, isWatch, checkFormat)

  await writeCachedTranspile(filename, {
    code,
    diagnostics: check ? result.diagnostics : undefined,
    mtimeMs: fileStats.mtimeMs,
    size: fileStats.size,
    configHash
  })

  return {
    format: 'module',
    source: injectFlushBeforeEvaluate(code, isWatch),
    shortCircuit: true
  }
}

export function loadSync(
  url: string,
  ctx: unknown,
  next: (url: string, ctx: unknown) => unknown
) {
  if (!url.startsWith('file://') || !hasTypeScriptExtension(url)) {
    return next(url, ctx)
  }

  const { paths, baseUrl } = loadTSConfigSync()
  const filename = fileURLToPath(stripUrlQueryAndHash(url))
  const fileStats = statSync(filename)
  const check = isCheckEnabled()
  const checkFormat = getCheckFormat()
  const sourcemap = isSourcemapEnabled()
  const isWatch = isWatchEnabled()
  const configHash = getConfigHash(baseUrl, paths, check, sourcemap)
  const cachedStartNs = process.hrtime.bigint()
  const cached = readCachedTranspileSync(
    filename,
    fileStats.mtimeMs,
    fileStats.size,
    configHash
  )

  if (cached !== null) {
    if (loaderOptions.restart !== true) {
      recordTranspileTime(process.hrtime.bigint() - cachedStartNs, isWatch)
    }
    if (check) reportDiagnostics(cached.diagnostics, isWatch, checkFormat)
    return {
      format: 'module',
      source: injectFlushBeforeEvaluate(cached.code, isWatch),
      shortCircuit: true
    }
  }

  const source = readFileSync(filename, 'utf8')
  const startNs = process.hrtime.bigint()
  let result
  try {
    result = transformSync(
      filename,
      source,
      getTransformOptions(url, check, sourcemap)
    )
  } catch (error) {
    handleTransformError(error, checkFormat)
  }
  const durationNs = process.hrtime.bigint() - startNs
  const code = sourcemap ? appendInlineSourceMap(result.code, result.map) : result.code

  recordTranspileTime(durationNs, isWatch)
  if (check) reportDiagnostics(result.diagnostics, isWatch, checkFormat)

  writeCachedTranspileSync(filename, {
    code,
    diagnostics: check ? result.diagnostics : undefined,
    mtimeMs: fileStats.mtimeMs,
    size: fileStats.size,
    configHash
  })

  return {
    format: 'module',
    source: injectFlushBeforeEvaluate(code, isWatch),
    shortCircuit: true
  }
}
