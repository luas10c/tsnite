import { createHash } from 'node:crypto'
import { mkdir, rm, stat } from 'node:fs/promises'
import { mkdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const resolveCache = new Map<string, string | null>()

const statCache = new Map<string, { exists: boolean; mtime?: number }>()

let tsconfigPath = 'tsconfig.json'
let cacheDirEnsured = false

export function setTSConfigPath(filePath: string): void {
  tsconfigPath = filePath || 'tsconfig.json'
}

function getTranspileCacheDir(): string {
  return join(process.cwd(), 'node_modules', '.cache', 'tsnite')
}

function getTSConfigPath(): string {
  return resolve(process.cwd(), tsconfigPath)
}

function hash(value: string): string {
  return createHash('sha1').update(value).digest('hex')
}

export async function existsWithCache(filePath: string): Promise<boolean> {
  const cached = statCache.get(filePath)
  if (cached) return cached.exists

  try {
    const stats = await stat(filePath)
    const exists = stats.isFile()
    statCache.set(filePath, { exists, mtime: stats.mtimeMs })
    return exists
  } catch {
    statCache.set(filePath, { exists: false })
    return false
  }
}

export function existsWithCacheSync(filePath: string): boolean {
  const cached = statCache.get(filePath)
  if (cached) return cached.exists

  try {
    const stats = statSync(filePath)
    const exists = stats.isFile()
    statCache.set(filePath, { exists, mtime: stats.mtimeMs })
    return exists
  } catch {
    statCache.set(filePath, { exists: false })
    return false
  }
}

export function clearResolveCache(): void {
  resolveCache.clear()
}

export function invalidateStatCache(filePath: string): void {
  statCache.delete(filePath)
}

export function getTranspileCacheFile(filePath: string): string {
  return join(getTranspileCacheDir(), `${hash(filePath)}.json`)
}

export async function ensureTranspileCacheDir(): Promise<void> {
  if (cacheDirEnsured) return
  await mkdir(getTranspileCacheDir(), { recursive: true })
  cacheDirEnsured = true
}

export function ensureTranspileCacheDirSync(): void {
  if (cacheDirEnsured) return
  mkdirSync(getTranspileCacheDir(), { recursive: true })
  cacheDirEnsured = true
}

export async function clearTranspileCache(): Promise<void> {
  cacheDirEnsured = false
  await rm(getTranspileCacheDir(), { recursive: true, force: true })
}

export function clearTranspileCacheSync(): void {
  cacheDirEnsured = false
  rmSync(getTranspileCacheDir(), { recursive: true, force: true })
}

export function isTSConfigPath(filePath: string): boolean {
  return resolve(filePath) === getTSConfigPath()
}

export async function invalidateFileCaches(filePath: string): Promise<void> {
  invalidateStatCache(filePath)
  clearResolveCache()

  if (isTSConfigPath(filePath)) {
    await clearTranspileCache()
    return
  }

  try {
    await rm(getTranspileCacheFile(filePath), { force: true })
  } catch {
    return
  }
}
