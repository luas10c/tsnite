import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { resolveCache } from '#/cache'
import type { LoaderOptions, ResolveHookContext, ResolveHookResult } from '#/loader'

jest.mock(
  '@oxsun/transform',
  function () {
    return {
      transform: jest.fn(),
      transformSync: jest.fn()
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

describe('loader', function () {
  let resolve: ResolveFn
  let resolveSync: ResolveSyncFn
  let setLoaderOptions: (options: LoaderOptions) => void
  let tempDir: string
  let parentURL: string

  beforeAll(async function () {
    const loader = await import('#/loader')
    resolve = loader.resolve
    resolveSync = loader.resolveSync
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
})
