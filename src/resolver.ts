import { fileURLToPath, pathToFileURL } from 'node:url'
import { extname, join, dirname } from 'node:path'

import { existsWithCache, existsWithCacheSync, resolveCache } from './cache'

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

export type TSConfigPaths = {
  paths: Record<string, string[]> | null
  baseUrl: string | null
}

const TS_EXTENSIONS = ['.cts', '.mts', '.tsx', '.ts']
const RELATIVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts']
const NON_TS_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx', '.json', '.node', '.wasm']

export function stripUrlQueryAndHash(value: string): string {
  const queryIndex = value.indexOf('?')
  const hashIndex = value.startsWith('#') ? value.indexOf('#', 1) : value.indexOf('#')
  let end = value.length
  if (queryIndex !== -1 && queryIndex < end) end = queryIndex
  if (hashIndex !== -1 && hashIndex < end) end = hashIndex
  return end === value.length ? value : value.slice(0, end)
}

export function hasTypeScriptExtension(value: string): boolean {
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

export async function resolveWithTSConfig(
  specifier: string,
  ctx: ResolveHookContext,
  next: (
    specifier: string,
    ctx: ResolveHookContext
  ) => Promise<ResolveHookResult> | Promise<void> | ResolveHookResult,
  loadTSConfig: () => Promise<TSConfigPaths>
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

export function resolveSyncWithTSConfig(
  specifier: string,
  ctx: ResolveHookContext,
  next: (
    specifier: string,
    ctx: ResolveHookContext
  ) => ResolveHookResult,
  loadTSConfigSync: () => TSConfigPaths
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
