import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { resolveCache } from '#/cache'
import type { LoaderOptions, ResolveHookContext, ResolveHookResult } from '#/loader'

const mockTransform = jest.fn()
const mockTransformSync = jest.fn()

jest.mock(
  '@oxsun/transform',
  function () {
    return {
      transform: mockTransform,
      transformSync: mockTransformSync
    }
  },
  { virtual: true }
)

type ResolveFn = (
  specifier: string,
  ctx: ResolveHookContext,
  next: (specifier: string, ctx: ResolveHookContext) => Promise<ResolveHookResult> | Promise<void> | ResolveHookResult
) => Promise<ResolveHookResult | void>

type ResolveSyncFn = (
  specifier: string,
  ctx: ResolveHookContext,
  next: (specifier: string, ctx: ResolveHookContext) => ResolveHookResult
) => ResolveHookResult

type LoadSyncFn = (
  url: string,
  ctx: unknown,
  next: (url: string, ctx: unknown) => unknown
) => unknown

describe('loader', function () {
  let resolve: ResolveFn
  let resolveSync: ResolveSyncFn
  let loadSync: LoadSyncFn
  let formatDurationNs: (ns: bigint) => string
  let flushTranspileSummary: () => void
  let setLoaderOptions: (options: LoaderOptions) => void
  let tempDir: string
  let parentURL: string

  beforeAll(async function () {
    const loader = await import('#/loader')
    resolve = loader.resolve
    resolveSync = loader.resolveSync
    loadSync = loader.loadSync
    formatDurationNs = loader.formatDurationNs
    flushTranspileSummary = loader.flushTranspileSummary
    setLoaderOptions = loader.setLoaderOptions
  })

  beforeEach(function () {
    tempDir = mkdtempSync(join(tmpdir(), 'tsnite-loader-'))
    const srcDir = join(tempDir, 'src')
    mkdirSync(srcDir, { recursive: true })

    writeFileSync(
      join(tempDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '#/*': ['src/*']
          }
        }
      })
    )

    writeFileSync(join(srcDir, 'foo.validator.ts'), 'export const valid = true\n')
    writeFileSync(join(srcDir, 'foo.command.ts'), 'export const command = true\n')

    parentURL = pathToFileURL(join(srcDir, 'entry.ts')).href
    resolveCache.clear()
    setLoaderOptions({ tsconfig: join(tempDir, 'tsconfig.json') })
  })

  afterEach(function () {
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('resolve resolves relative imports with dots in filename', async function () {
    const next = jest.fn(async (specifier: string): Promise<ResolveHookResult> => ({
      url: `next:${specifier}`
    }))

    const result = await resolve('./foo.validator', { parentURL }, next)

    expect(result).toEqual({
      url: pathToFileURL(join(tempDir, 'src', 'foo.validator.ts')).href,
      format: 'module',
      shortCircuit: true
    })
    expect(next).not.toHaveBeenCalled()
  })

  test('resolveSync resolves relative imports with dots in filename', function () {
    const next = jest.fn((specifier: string): ResolveHookResult => ({
      url: `next:${specifier}`
    }))

    const result = resolveSync('./foo.validator', { parentURL }, next)

    expect(result).toEqual({
      url: pathToFileURL(join(tempDir, 'src', 'foo.validator.ts')).href,
      format: 'module',
      shortCircuit: true
    })
    expect(next).not.toHaveBeenCalled()
  })

  test('resolve resolves tsconfig paths aliases with dots in filename', async function () {
    const next = jest.fn(async (specifier: string): Promise<ResolveHookResult> => ({
      url: `next:${specifier}`
    }))

    const result = await resolve('#/foo.command', { parentURL }, next)

    expect(result).toEqual({
      url: pathToFileURL(join(tempDir, 'src', 'foo.command.ts')).href,
      format: 'module',
      shortCircuit: true
    })
    expect(next).not.toHaveBeenCalled()
  })

  test('resolveSync resolves tsconfig paths aliases with dots in filename', function () {
    const next = jest.fn((specifier: string): ResolveHookResult => ({
      url: `next:${specifier}`
    }))

    const result = resolveSync('#/foo.command', { parentURL }, next)

    expect(result).toEqual({
      url: pathToFileURL(join(tempDir, 'src', 'foo.command.ts')).href,
      format: 'module',
      shortCircuit: true
    })
    expect(next).not.toHaveBeenCalled()
  })

  test.each([
    '.js',
    '.mjs',
    '.cjs',
    '.jsx',
    '.json',
    '.node',
    '.wasm'
  ])('resolve and resolveSync delegate non-TS extension %s to next()', async function (ext) {
    const specifier = `./foo${ext}`
    const aliasSpecifier = `#/foo${ext}`

    const nextAsync = jest.fn(async (spec: string): Promise<ResolveHookResult> => ({
      url: `next:${spec}`
    }))
    const nextSync = jest.fn((spec: string): ResolveHookResult => ({
      url: `next:${spec}`
    }))

    await expect(resolve(specifier, { parentURL }, nextAsync)).resolves.toEqual({
      url: `next:${specifier}`
    })
    expect(nextAsync).toHaveBeenCalledWith(specifier, { parentURL })

    expect(resolveSync(specifier, { parentURL }, nextSync)).toEqual({
      url: `next:${specifier}`
    })
    expect(nextSync).toHaveBeenCalledWith(specifier, { parentURL })

    await expect(resolve(aliasSpecifier, { parentURL }, nextAsync)).resolves.toEqual({
      url: `next:${aliasSpecifier}`
    })
    expect(nextAsync).toHaveBeenCalledWith(aliasSpecifier, { parentURL })

    expect(resolveSync(aliasSpecifier, { parentURL }, nextSync)).toEqual({
      url: `next:${aliasSpecifier}`
    })
    expect(nextSync).toHaveBeenCalledWith(aliasSpecifier, { parentURL })
  })

  test('formatDurationNs formats nanoseconds without float drift', function () {
    expect(formatDurationNs(0n)).toBe('0.00ms')
    expect(formatDurationNs(240_000n)).toBe('0.24ms')
    expect(formatDurationNs(995_000n)).toBe('1.0ms')
    expect(formatDurationNs(2_940_000n)).toBe('2.9ms')
    expect(formatDurationNs(1_234_000_000n)).toBe('1.23s')
  })

  test('loadSync emits ✓ compiled on initial run and ↻ recompiled on restart', function () {
    const writes: string[] = []
    const writeSpy = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        writes.push(String(chunk))
        return true
      })

    mockTransformSync.mockReturnValue({ code: 'export const x = 1\n', map: null })
    setLoaderOptions({
      tsconfig: join(tempDir, 'tsconfig.json'),
      watch: true,
      restart: false,
      noCache: true,
      noSourcemap: true
    })

    try {
      const next = jest.fn()
      loadSync(pathToFileURL(join(tempDir, 'src', 'foo.validator.ts')).href, {}, next)
      loadSync(pathToFileURL(join(tempDir, 'src', 'foo.command.ts')).href, {}, next)

      expect(writes).toHaveLength(0)

      flushTranspileSummary()

      expect(writes).toHaveLength(1)
      expect(writes[0]).toMatch(/✓.*Compiled Successfully in \d+\.\d+(?:ms|s).*\(2 files\)/)

      setLoaderOptions({
        tsconfig: join(tempDir, 'tsconfig.json'),
        watch: true,
        restart: true,
        noCache: true,
        noSourcemap: true
      })

      loadSync(pathToFileURL(join(tempDir, 'src', 'foo.validator.ts')).href, {}, next)
      loadSync(pathToFileURL(join(tempDir, 'src', 'foo.command.ts')).href, {}, next)

      flushTranspileSummary()

      expect(writes).toHaveLength(2)
      expect(writes[1]).toMatch(/✓.*Compiled Successfully in \d+\.\d+(?:ms|s).*\(2 files\)/)
    } finally {
      flushTranspileSummary()
      writeSpy.mockRestore()
    }
  })

  test('loadSync emits singular file label when one file is recompiled', function () {
    const writes: string[] = []
    const writeSpy = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        writes.push(String(chunk))
        return true
      })

    mockTransformSync.mockReturnValue({ code: 'export const x = 1\n', map: null })
    setLoaderOptions({
      tsconfig: join(tempDir, 'tsconfig.json'),
      watch: true,
      restart: true,
      noCache: true,
      noSourcemap: true
    })

    try {
      const next = jest.fn()
      loadSync(pathToFileURL(join(tempDir, 'src', 'foo.validator.ts')).href, {}, next)

      flushTranspileSummary()

      expect(writes).toHaveLength(1)
      expect(writes[0]).toMatch(/✓.*Compiled Successfully in \d+\.\d+(?:ms|s).*\(1 file\)/)
    } finally {
      flushTranspileSummary()
      writeSpy.mockRestore()
    }
  })
})
