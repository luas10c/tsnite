import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { resolveCache } from '#/cache'
import type { LoaderOptions, ResolveHookContext, ResolveHookResult } from '#/loader'
import { formatDiagnostic, handleTransformError } from '#/reporter'

const mockTransform = jest.fn()
const mockTransformSync = jest.fn()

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
    jest.unstable_mockModule('@oxsun/transform', function () {
      return {
        transform: mockTransform,
        transformSync: mockTransformSync
      }
    })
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

    const nextAsync = jest.fn<(spec: string, ctx: ResolveHookContext) => Promise<ResolveHookResult>>(async (spec) => ({
      url: `next:${spec}`
    }))
    const nextSync = jest.fn<(spec: string, ctx: ResolveHookContext) => ResolveHookResult>((spec) => ({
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

  test('formatDiagnostic outputs compact format by default and full format with code frame', function () {
    const file = join(process.cwd(), 'src', 'example.ts')
    const diagnostic = {
      filename: file,
      line: 3,
      column: 19,
      severity: 'err' as const,
      message: "Type 'string' is not assignable to type 'number'",
      sourceLine: 'const x: number = "hi";',
      length: 4
    }

    const compact = formatDiagnostic(diagnostic)
    expect(compact).toContain('src/example.ts')
    expect(compact).toContain(':3:19')
    expect(compact).toContain('error')
    expect(compact).toContain("Type 'string' is not assignable to type 'number'")
    expect(compact).not.toContain('const x: number = "hi";')

    const full = formatDiagnostic(diagnostic, 'full')
    expect(full).toContain('3 |')
    expect(full).toContain('const x: number = "hi";')
    expect(full).toContain('                  ')
    expect(full).toContain('^^^^')
  })

  test('formatDiagnostic falls back to header in full mode when sourceLine is absent', function () {
    const diagnostic = {
      filename: join(process.cwd(), 'src', 'example.ts'),
      line: 1,
      column: 1,
      severity: 'warn' as const,
      message: 'Unused variable'
    }

    expect(formatDiagnostic(diagnostic, 'full')).toBe(formatDiagnostic(diagnostic, 'compact'))
  })

  test('formatDiagnostic preserves tabs in caret padding', function () {
    const diagnostic = {
      filename: join(process.cwd(), 'src', 'tabbed.ts'),
      line: 2,
      column: 3,
      severity: 'hint' as const,
      message: 'Check indentation',
      sourceLine: '\t\tfoo()',
      length: 3
    }

    const full = formatDiagnostic(diagnostic, 'full')
    expect(full).toContain('\t\t')
    expect(full).toContain('^^^')
  })

  test('loadSync respects verbose and checkFormat options when reporting diagnostics', function () {
    const errors: string[] = []
    const errSpy = jest
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        errors.push(String(chunk))
        return true
      })

    const diagnostic = {
      filename: join(tempDir, 'src', 'foo.validator.ts'),
      line: 1,
      column: 19,
      severity: 'err' as const,
      message: "Type 'string' is not assignable to type 'number'",
      sourceLine: 'const x: number = "hi";',
      length: 4
    }

    mockTransformSync.mockReturnValue({
      code: 'export const x = 1\n',
      map: null,
      diagnostics: [diagnostic]
    })

    const next = jest.fn()
    const fileUrl = pathToFileURL(join(tempDir, 'src', 'foo.validator.ts')).href

    try {
      setLoaderOptions({
        tsconfig: join(tempDir, 'tsconfig.json'),
        check: true,
        verbose: true,
        checkFormat: undefined,
        watch: true,
        noCache: true,
        noSourcemap: true
      })
      loadSync(fileUrl, {}, next)
      expect(errors).toHaveLength(1)
      expect(errors[0]).toContain('const x: number = "hi";')
      expect(errors[0]).toContain('^^^^')

      setLoaderOptions({
        tsconfig: join(tempDir, 'tsconfig.json'),
        check: true,
        verbose: true,
        checkFormat: 'compact',
        watch: true,
        noCache: true,
        noSourcemap: true
      })
      loadSync(fileUrl, {}, next)
      expect(errors).toHaveLength(2)
      expect(errors[1]).not.toContain('const x: number = "hi";')

      setLoaderOptions({
        tsconfig: join(tempDir, 'tsconfig.json'),
        check: true,
        verbose: false,
        checkFormat: 'full',
        watch: true,
        noCache: true,
        noSourcemap: true
      })
      loadSync(fileUrl, {}, next)
      expect(errors).toHaveLength(3)
      expect(errors[2]).toContain('const x: number = "hi";')
      expect(errors[2]).toContain('^^^^')
    } finally {
      errSpy.mockRestore()
    }
  })

  test('handleTransformError formats error.diagnostics according to checkFormat', function () {
    const errors: string[] = []
    const errSpy = jest
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        errors.push(String(chunk))
        return true
      })
    const exitSpy = jest
      .spyOn(process, 'exit')
      .mockImplementation((code?: string | number | null) => {
        throw new Error(`EXIT:${code}`)
      })

    const error = Object.assign(new Error('raw error message'), {
      diagnostics: [
        {
          filename: join(process.cwd(), 'src', 'bad.ts'),
          line: 1,
          column: 10,
          severity: 'err' as const,
          message: 'Type mismatch',
          sourceLine: 'const a: number = "x";',
          length: 3
        }
      ]
    })

    try {
      expect(() => handleTransformError(error, 'compact')).toThrow('EXIT:1')
      expect(errors[0]).toContain('Type mismatch')
      expect(errors[0]).not.toContain('const a: number = "x";')

      expect(() => handleTransformError(error, 'full')).toThrow('EXIT:1')
      expect(errors[1]).toContain('const a: number = "x";')
      expect(errors[1]).toContain('^^^')

      expect(() => handleTransformError(new Error('plain failure'), 'full')).toThrow('EXIT:1')
      expect(errors[2]).toBe('plain failure\n')
    } finally {
      errSpy.mockRestore()
      exitSpy.mockRestore()
    }
  })
})
