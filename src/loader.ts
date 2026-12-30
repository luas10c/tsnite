import { transform, transformSync } from '@oxsun/transform'
import type { TransformDiagnostic, TransformOptions } from '@oxsun/transform'
import { fileURLToPath } from 'node:url'
import { readFile, rename, stat, writeFile } from 'node:fs/promises'
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, resolve as resolvePath } from 'node:path'
import { createHash } from 'node:crypto'

import { parse } from './json5'
import { version, transformVersion } from './metadata'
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
      sourcemap,
      tsniteVersion: version,
      transformVersion
    })
  )
  tsconfigCache.configHash = computed
  return computed
}

function isValidCacheEntryShape(value: unknown): value is TranspileCacheEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry.code === 'string'
    && typeof entry.mtimeMs === 'number'
    && typeof entry.size === 'number'
    && typeof entry.configHash === 'string'
  )
}

function isCacheEntryValid(
  entry: unknown,
  mtimeMs: number,
  size: number,
  configHash: string
): entry is TranspileCacheEntry {
  return (
    isValidCacheEntryShape(entry)
    && entry.mtimeMs === mtimeMs
    && entry.size === size
    && entry.configHash === configHash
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
    !memoryCached
    || !isCacheEntryValid(memoryCached, mtimeMs, size, configHash)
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
  cacheFile: string,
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
    const raw = await readFile(cacheFile, 'utf8')
    const diskCached: unknown = JSON.parse(raw)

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
  cacheFile: string,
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
    const raw = readFileSync(cacheFile, 'utf8')
    const diskCached: unknown = JSON.parse(raw)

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
  cacheFile: string,
  entry: TranspileCacheEntry
): Promise<void> {
  if (isCacheDisabled()) return

  setMemoryCachedTranspile(filename, entry)

  const tempFile = `${cacheFile}.${process.pid}.tmp`
  try {
    await ensureTranspileCacheDir()
    await writeFile(tempFile, JSON.stringify(entry))
    await rename(tempFile, cacheFile)
  } catch {
    return
  }
}

function writeCachedTranspileSync(
  filename: string,
  cacheFile: string,
  entry: TranspileCacheEntry
): void {
  if (isCacheDisabled()) return

  setMemoryCachedTranspile(filename, entry)

  const tempFile = `${cacheFile}.${process.pid}.tmp`
  try {
    ensureTranspileCacheDirSync()
    writeFileSync(tempFile, JSON.stringify(entry))
    renameSync(tempFile, cacheFile)
  } catch {
    return
  }
}

type RawTSConfig = {
  extends?: string
  compilerOptions?: {
    paths?: Record<string, string[]>
    baseUrl?: string
  }
}

function resolveExtendsTarget(configDir: string, extendsValue: string): string {
  const candidate = resolvePath(configDir, extendsValue)
  if (extname(candidate) === '.json') return candidate
  return `${candidate}.json`
}

function parseTSConfigData(data: string, configPath: string): {
  parsed: TSConfigPaths
  extendsPath: string | null
} {
  const raw = parse<RawTSConfig>(data)
  const paths = raw.compilerOptions?.paths ?? null
  const baseUrl = raw.compilerOptions?.baseUrl
  const configDir = dirname(configPath)

  return {
    parsed: {
      paths: paths || null,
      baseUrl: baseUrl ? resolvePath(configDir, baseUrl) : configDir
    },
    extendsPath:
      typeof raw.extends === 'string' && raw.extends.length > 0
        ? resolveExtendsTarget(configDir, raw.extends)
        : null
  }
}

async function loadTSConfigFile(
  configPath: string,
  seen: Set<string>
): Promise<TSConfigPaths> {
  if (seen.has(configPath)) {
    return { paths: null, baseUrl: dirname(configPath) }
  }
  seen.add(configPath)

  const data = await readFile(configPath, 'utf-8')
  const { parsed, extendsPath } = parseTSConfigData(data, configPath)
  if (!extendsPath) return parsed

  try {
    const parent = await loadTSConfigFile(extendsPath, seen)
    return {
      paths: parsed.paths ?? parent.paths,
      baseUrl: parsed.paths ? parsed.baseUrl : parent.baseUrl
    }
  } catch {
    return parsed
  }
}

function loadTSConfigFileSync(
  configPath: string,
  seen: Set<string>
): TSConfigPaths {
  if (seen.has(configPath)) {
    return { paths: null, baseUrl: dirname(configPath) }
  }
  seen.add(configPath)

  const data = readFileSync(configPath, 'utf-8')
  const { parsed, extendsPath } = parseTSConfigData(data, configPath)
  if (!extendsPath) return parsed

  try {
    const parent = loadTSConfigFileSync(extendsPath, seen)
    return {
      paths: parsed.paths ?? parent.paths,
      baseUrl: parsed.paths ? parsed.baseUrl : parent.baseUrl
    }
  } catch {
    return parsed
  }
}

async function loadTSConfig(): Promise<TSConfigPaths> {
  if (tsconfigCache.loaded) {
    return tsconfigCache
  }

  const configPath = getTSConfigFilePath()
  try {
    const parsed = await loadTSConfigFile(configPath, new Set())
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
    const parsed = loadTSConfigFileSync(configPath, new Set())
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
  sourcemap: boolean,
  baseUrl: string | null,
  paths: Record<string, string[]> | null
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
      ...(baseUrl ? { baseUrl } : {}),
      ...(paths ? { paths } : {}),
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
    sourcemap,
    inlineSourceMap: sourcemap
  }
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
  const cacheFile = getTranspileCacheFile(filename)
  const cachedStartNs = process.hrtime.bigint()
  const cached = await readCachedTranspile(
    filename,
    cacheFile,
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
      getTransformOptions(url, check, sourcemap, baseUrl, paths)
    )
  } catch (error) {
    handleTransformError(error, checkFormat)
  }
  const durationNs = process.hrtime.bigint() - startNs
  const code = result.code

  recordTranspileTime(durationNs, isWatch)
  if (check) reportDiagnostics(result.diagnostics, isWatch, checkFormat)

  await writeCachedTranspile(filename, cacheFile, {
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
  const cacheFile = getTranspileCacheFile(filename)
  const cachedStartNs = process.hrtime.bigint()
  const cached = readCachedTranspileSync(
    filename,
    cacheFile,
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
      getTransformOptions(url, check, sourcemap, baseUrl, paths)
    )
  } catch (error) {
    handleTransformError(error, checkFormat)
  }
  const durationNs = process.hrtime.bigint() - startNs
  const code = result.code

  recordTranspileTime(durationNs, isWatch)
  if (check) reportDiagnostics(result.diagnostics, isWatch, checkFormat)

  writeCachedTranspileSync(filename, cacheFile, {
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
