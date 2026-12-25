import { transform, transformSync } from '@oxsun/transform'
import type { TransformDiagnostic, TransformOptions } from '@oxsun/transform'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, dirname, relative, resolve as resolvePath } from 'node:path'
import { createHash } from 'node:crypto'

import { parse } from './json5'
import { bold, cyan, gray, green, red, yellow } from './util'
import {
  ensureTranspileCacheDir,
  ensureTranspileCacheDirSync,
  existsWithCache,
  existsWithCacheSync,
  getTranspileCacheFile,
  resolveCache,
  setTSConfigPath
} from './cache'

export type LoaderOptions = {
  check?: boolean
  noCache?: boolean
  noSourcemap?: boolean
  watch?: boolean
  restart?: boolean
  tsconfig?: string
}

const initialParams = new URL(import.meta.url).searchParams
const loaderOptions: LoaderOptions = {
  check: initialParams.get('check') === '1',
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

export type ResolveHookContext = {
  conditions?: string[]
  importAttributes?: Record<string, string>
  parentURL?: string
}

export type ResolveHookResult = {
  format?: string | null
  importAttributes?: Record<string, string>
  shortCircuit?: boolean
  url: string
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

const tsconfigCache: {
  loaded: boolean
  paths: Record<string, string[]> | null
  baseUrl: string | null
  configHash: string | null
} = { loaded: false, paths: null, baseUrl: null, configHash: null }

const transpileCache = new Map<string, TranspileCacheEntry>()

function isCheckEnabled(): boolean {
  return loaderOptions.check === true
}

function isCacheDisabled(): boolean {
  return loaderOptions.noCache === true
}

function isSourcemapEnabled(): boolean {
  return loaderOptions.noSourcemap !== true
}

function getTSConfigFilePath(): string {
  return resolvePath(process.cwd(), loaderOptions.tsconfig || 'tsconfig.json')
}

const MAX_TRANSPILE_CACHE_ENTRIES = 256
const TS_EXTENSIONS = ['.cts', '.mts', '.tsx', '.ts']
const RELATIVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts']
const NON_TS_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx', '.json', '.node', '.wasm']

function stripUrlQueryAndHash(value: string): string {
  const queryIndex = value.indexOf('?')
  const hashIndex = value.startsWith('#') ? value.indexOf('#', 1) : value.indexOf('#')
  let end = value.length
  if (queryIndex !== -1 && queryIndex < end) end = queryIndex
  if (hashIndex !== -1 && hashIndex < end) end = hashIndex
  return end === value.length ? value : value.slice(0, end)
}

function hasTypeScriptExtension(value: string): boolean {
  const clean = stripUrlQueryAndHash(value)
  return TS_EXTENSIONS.some((extension) => clean.endsWith(extension))
}

function isInNodeModules(value: string | undefined | null): boolean {
  if (!value) return false
  return /[/\\]node_modules[/\\]/.test(value)
}

function isTypeScriptSpecifier(specifier: string): boolean {
  const extension = extname(stripUrlQueryAndHash(specifier)).toLowerCase()

  return (
    extension === '' ||
    hasTypeScriptExtension(extension) ||
    !NON_TS_EXTENSIONS.includes(extension)
  )
}

function getTypeScriptTryFiles(basePath: string): string[] {
  return [
    basePath,
    ...TS_EXTENSIONS.map((extension) => basePath + extension),
    ...TS_EXTENSIONS.map((extension) => join(basePath, 'index' + extension))
  ]
}

async function resolveTypeScriptFile(basePath: string): Promise<string | null> {
  for (const file of getTypeScriptTryFiles(basePath)) {
    if (await existsWithCache(file)) {
      return file
    }
  }

  return null
}

function resolveTypeScriptFileSync(basePath: string): string | null {
  for (const file of getTypeScriptTryFiles(basePath)) {
    if (existsWithCacheSync(file)) {
      return file
    }
  }

  return null
}

function matchPathPattern(specifier: string, pattern: string): string[] | null {
  const starIndex = pattern.indexOf('*')

  if (starIndex === -1) {
    return specifier === pattern ? [] : null
  }

  const prefix = pattern.slice(0, starIndex)
  const suffix = pattern.slice(starIndex + 1)

  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) {
    return null
  }

  return [specifier.slice(prefix.length, specifier.length - suffix.length)]
}

function applyPathMapping(target: string, matches: string[]): string {
  let mapped = target

  for (const match of matches) {
    mapped = mapped.replace('*', match)
  }

  return mapped
}

function* getTsConfigCandidates(
  specifier: string,
  paths: Record<string, string[]> | null,
  baseUrl: string | null
): Generator<string> {
  if (!paths || !baseUrl || !isTypeScriptSpecifier(specifier)) {
    return
  }

  for (const [pattern, targets] of Object.entries(paths)) {
    const matches = matchPathPattern(specifier, pattern)
    if (!matches) continue

    for (const target of targets) {
      const mappedTarget = applyPathMapping(target, matches)
      yield join(baseUrl, mappedTarget)
    }
  }
}

async function resolveTsConfigPath(
  specifier: string,
  paths: Record<string, string[]> | null,
  baseUrl: string | null
): Promise<string | null> {
  for (const candidate of getTsConfigCandidates(specifier, paths, baseUrl)) {
    const resolved = await resolveTypeScriptFile(candidate)
    if (resolved) return resolved
  }

  return null
}

function resolveTsConfigPathSync(
  specifier: string,
  paths: Record<string, string[]> | null,
  baseUrl: string | null
): string | null {
  for (const candidate of getTsConfigCandidates(specifier, paths, baseUrl)) {
    const resolved = resolveTypeScriptFileSync(candidate)
    if (resolved) return resolved
  }

  return null
}

function getParentDir(parentURL?: string): string {
  if (parentURL && parentURL.startsWith('file://')) {
    return dirname(fileURLToPath(parentURL))
  }

  return process.cwd()
}

function getRelativeTryFiles(
  parentURL: string | undefined,
  specifier: string
): string[] {
  const parentDir = getParentDir(parentURL)
  const basePath =
    specifier.startsWith('/') ? specifier : join(parentDir, specifier)

  if (hasTypeScriptExtension(specifier)) {
    return [basePath]
  }

  return [
    basePath,
    ...RELATIVE_EXTENSIONS.map((extension) => basePath + extension),
    ...RELATIVE_EXTENSIONS.map((extension) =>
      join(basePath, 'index' + extension)
    )
  ]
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

function formatDiagnostic(diagnostic: TransformDiagnostic): string {
  const file = relative(process.cwd(), diagnostic.filename) || diagnostic.filename
  const location = `${cyan(file)}${gray(`:${diagnostic.line}:${diagnostic.column}`)}`
  const severity =
    diagnostic.severity === 'err' ? red('error')
      : diagnostic.severity === 'warn' ? yellow('warning')
        : gray('hint')

  return `${location} - ${severity}: ${diagnostic.message}`
}

function reportDiagnostics(diagnostics: TransformDiagnostic[] | undefined): void {
  if (!diagnostics || diagnostics.length === 0) return

  let hasError = false
  for (const diagnostic of diagnostics) {
    process.stderr.write(`${formatDiagnostic(diagnostic)}\n`)
    if (diagnostic.severity === 'err') {
      hasError = true
    }
  }

  if (hasError && loaderOptions.watch !== true) {
    process.exitCode = 1
  }
}

const TRANSPILE_FLUSH_DELAY_MS = 50
const FLUSH_SUMMARY_SYMBOL = Symbol.for('tsnite.flushTranspileSummary')
const FLUSH_SUMMARY_INJECTION =
  'globalThis[Symbol.for("tsnite.flushTranspileSummary")]?.();'
let batchFileCount = 0
let batchTotalNs = 0n
let batchFlushTimer: NodeJS.Timeout | null = null
let exitFlushRegistered = false

function injectFlushBeforeEvaluate(code: string): string {
  if (loaderOptions.watch !== true) return code

  if (code.startsWith('#!')) {
    const newlineIndex = code.indexOf('\n')
    if (newlineIndex === -1) return code
    return (
      code.slice(0, newlineIndex + 1) +
      FLUSH_SUMMARY_INJECTION +
      code.slice(newlineIndex + 1)
    )
  }

  return FLUSH_SUMMARY_INJECTION + code
}

export function formatDurationNs(ns: bigint): string {
  if (ns >= 1_000_000_000n) {
    const wholeS = ns / 1_000_000_000n
    const hundredths = ((ns % 1_000_000_000n) + 5_000_000n) / 10_000_000n
    const adjWhole = hundredths === 100n ? wholeS + 1n : wholeS
    const adjHundredths = hundredths === 100n ? 0n : hundredths
    return `${adjWhole}.${adjHundredths.toString().padStart(2, '0')}s`
  }

  const wholeMs = ns / 1_000_000n
  const fracNs = ns % 1_000_000n

  if (wholeMs >= 1n) {
    const tenths = (fracNs + 50_000n) / 100_000n
    const adjWhole = tenths === 10n ? wholeMs + 1n : wholeMs
    const adjTenths = tenths === 10n ? 0n : tenths
    return `${adjWhole}.${adjTenths}ms`
  }

  const hundredths = (fracNs + 5_000n) / 10_000n
  if (hundredths >= 100n) {
    return '1.0ms'
  }

  return `0.${hundredths.toString().padStart(2, '0')}ms`
}

export function flushTranspileSummary(): void {
  if (batchFlushTimer !== null) {
    clearTimeout(batchFlushTimer)
    batchFlushTimer = null
  }

  if (batchFileCount === 0) return

  const count = batchFileCount
  const totalNs = batchTotalNs
  batchFileCount = 0
  batchTotalNs = 0n

  const label = count === 1 ? 'file' : 'files'
  process.stdout.write(
    `${bold(green('✓'))} Compiled Successfully in ${formatDurationNs(totalNs)} ${gray(`(${count} ${label})`)}\n`
  )
}

function recordTranspileTime(durationNs: bigint): void {
  if (loaderOptions.watch !== true) return

  batchFileCount += 1
  batchTotalNs += durationNs

  if (!exitFlushRegistered) {
    exitFlushRegistered = true
    ;(globalThis as Record<symbol, unknown>)[FLUSH_SUMMARY_SYMBOL] =
      flushTranspileSummary
    process.once('exit', flushTranspileSummary)
  }

  if (batchFlushTimer !== null) {
    clearTimeout(batchFlushTimer)
  }

  batchFlushTimer = setTimeout(flushTranspileSummary, TRANSPILE_FLUSH_DELAY_MS)
  batchFlushTimer.unref()
}

function handleTransformError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`${message}\n`)
  process.exit(1)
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

function parseTSConfigData(data: string, configPath: string): {
  paths: Record<string, string[]> | null
  baseUrl: string | null
} {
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

async function loadTSConfig(): Promise<{
  paths: Record<string, string[]> | null
  baseUrl: string | null
}> {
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

function loadTSConfigSync(): {
  paths: Record<string, string[]> | null
  baseUrl: string | null
} {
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
  if (isInNodeModules(ctx?.parentURL)) {
    return next(specifier, ctx)
  }

  const cacheKey = ctx?.parentURL ? `${ctx.parentURL}::${specifier}` : null
  if (cacheKey) {
    const cached = resolveCache.get(cacheKey)
    if (cached !== undefined) {
      if (cached === null) {
        return next(specifier, ctx)
      }

      return {
        url: cached,
        format: hasTypeScriptExtension(cached) ? 'module' : undefined,
        shortCircuit: true
      }
    }
  }

  const { paths, baseUrl } = await loadTSConfig()
  if (paths) {
    const resolvedTsConfigPath = await resolveTsConfigPath(
      specifier,
      paths,
      baseUrl
    )

    if (resolvedTsConfigPath) {
      const url = pathToFileURL(resolvedTsConfigPath).href
      if (cacheKey) {
        resolveCache.set(cacheKey, url)
      }
      return {
        url,
        format: 'module',
        shortCircuit: true
      }
    }
  }

  if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
    return next(specifier, ctx)
  }

  if (!isTypeScriptSpecifier(specifier)) {
    return next(specifier, ctx)
  }

  const tryFiles = getRelativeTryFiles(ctx?.parentURL, specifier)

  for (const file of tryFiles) {
    if (await existsWithCache(file)) {
      const url = pathToFileURL(file).href
      if (cacheKey) {
        resolveCache.set(cacheKey, url)
      }
      return {
        url,
        format: hasTypeScriptExtension(file) ? 'module' : undefined,
        shortCircuit: true
      }
    }
  }

  if (cacheKey) {
    resolveCache.set(cacheKey, null)
  }

  return next(specifier, ctx)
}

export function resolveSync(
  specifier: string,
  ctx: ResolveHookContext,
  next: (
    specifier: string,
    ctx: ResolveHookContext
  ) => ResolveHookResult
): ResolveHookResult {
  if (isInNodeModules(ctx?.parentURL)) {
    return next(specifier, ctx)
  }

  const cacheKey = ctx?.parentURL ? `${ctx.parentURL}::${specifier}` : null
  if (cacheKey) {
    const cached = resolveCache.get(cacheKey)
    if (cached !== undefined) {
      if (cached === null) {
        return next(specifier, ctx)
      }

      return {
        url: cached,
        format: hasTypeScriptExtension(cached) ? 'module' : undefined,
        shortCircuit: true
      }
    }
  }

  const { paths, baseUrl } = loadTSConfigSync()
  if (paths) {
    const resolvedTsConfigPath = resolveTsConfigPathSync(
      specifier,
      paths,
      baseUrl
    )

    if (resolvedTsConfigPath) {
      const url = pathToFileURL(resolvedTsConfigPath).href
      if (cacheKey) {
        resolveCache.set(cacheKey, url)
      }
      return {
        url,
        format: 'module',
        shortCircuit: true
      }
    }
  }

  if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
    return next(specifier, ctx)
  }

  if (!isTypeScriptSpecifier(specifier)) {
    return next(specifier, ctx)
  }

  const tryFiles = getRelativeTryFiles(ctx?.parentURL, specifier)

  for (const file of tryFiles) {
    if (existsWithCacheSync(file)) {
      const url = pathToFileURL(file).href
      if (cacheKey) {
        resolveCache.set(cacheKey, url)
      }
      return {
        url,
        format: hasTypeScriptExtension(file) ? 'module' : undefined,
        shortCircuit: true
      }
    }
  }

  if (cacheKey) {
    resolveCache.set(cacheKey, null)
  }

  return next(specifier, ctx)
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
  const sourcemap = isSourcemapEnabled()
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
      recordTranspileTime(process.hrtime.bigint() - cachedStartNs)
    }
    if (check) reportDiagnostics(cached.diagnostics)
    return {
      format: 'module',
      source: injectFlushBeforeEvaluate(cached.code),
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
    handleTransformError(error)
  }
  const durationNs = process.hrtime.bigint() - startNs
  const code = sourcemap ? appendInlineSourceMap(result.code, result.map) : result.code

  recordTranspileTime(durationNs)
  if (check) reportDiagnostics(result.diagnostics)

  await writeCachedTranspile(filename, {
    code,
    diagnostics: check ? result.diagnostics : undefined,
    mtimeMs: fileStats.mtimeMs,
    size: fileStats.size,
    configHash
  })

  return {
    format: 'module',
    source: injectFlushBeforeEvaluate(code),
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
  const sourcemap = isSourcemapEnabled()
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
      recordTranspileTime(process.hrtime.bigint() - cachedStartNs)
    }
    if (check) reportDiagnostics(cached.diagnostics)
    return {
      format: 'module',
      source: injectFlushBeforeEvaluate(cached.code),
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
    handleTransformError(error)
  }
  const durationNs = process.hrtime.bigint() - startNs
  const code = sourcemap ? appendInlineSourceMap(result.code, result.map) : result.code

  recordTranspileTime(durationNs)
  if (check) reportDiagnostics(result.diagnostics)

  writeCachedTranspileSync(filename, {
    code,
    diagnostics: check ? result.diagnostics : undefined,
    mtimeMs: fileStats.mtimeMs,
    size: fileStats.size,
    configHash
  })

  return {
    format: 'module',
    source: injectFlushBeforeEvaluate(code),
    shortCircuit: true
  }
}
