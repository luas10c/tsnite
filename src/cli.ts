#!/usr/bin/env node

import { Option, program } from 'commander'
import type { Command } from 'commander'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fork } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { watch } from 'chokidar'
import type { FSWatcher } from 'chokidar'
import type { Stats } from 'node:fs'

import { name, description, version } from './metadata'
import { invalidateFileCaches, setTSConfigPath } from './cache'
import type { CheckFormat } from './reporter'
import { debounce, cyan, gray, red, yellow } from './util'

const DEFAULT_INCLUDE_PATHS = ['.']
const DEFAULT_EXCLUDE_PATHS = ['dist', 'build', 'coverage']
const DEFAULT_WATCH_EXTENSIONS = ['ts', 'tsx', 'js', 'jsx', 'json']
const INTERNAL_IGNORED_PATHS = ['node_modules', '.git']
const WATCH_DEBOUNCE_MS = 100
const CHILD_EXIT_TIMEOUT_MS = 300

const children = new Set<ChildProcess>()
let activeWatcher: FSWatcher | null = null
let isShuttingDown = false

program
  .name(name)
  .description(description)
  .version(version, '-v, --version', 'Output the current version')
  .showSuggestionAfterError()

async function cleanup(signal: 'SIGINT' | 'SIGTERM') {
  if (isShuttingDown) return
  isShuttingDown = true

  process.stdout.write(
    `${yellow('Received')} ${cyan(signal)}${yellow('. Stopping watcher and child processes...')}\n`
  )

  if (activeWatcher) {
    await activeWatcher.close()
    activeWatcher = null
  }

  const activeChildren = [...children.values()]
  for (const child of activeChildren) {
    try {
      child.kill('SIGTERM')
    } catch {
      continue
    }
  }

  await Promise.all(
    activeChildren.map(async (child) => {
      const exited = await waitForChildExit(child)
      if (!exited) {
        try {
          child.kill('SIGKILL')
        } catch {
          return
        }
      }
    })
  )

  process.exit(signal === 'SIGINT' ? 130 : 143)
}

process.on('SIGINT', function () {
  void cleanup('SIGINT')
})
process.on('SIGTERM', function () {
  void cleanup('SIGTERM')
})

type RunOptions = {
  include?: string[]
  exclude?: string[]
  ext?: string[]
  sourceRoot?: string
  check?: boolean
  checkFormat?: CheckFormat
  verbose?: boolean
  cache?: boolean
  clear?: boolean
  sourcemap?: boolean
  tsconfig?: string
}

function spawn(
  entry: string,
  nodeArgs: string[],
  options: RunOptions,
  isWatch: boolean,
  isRestart = false
) {
  const entryPath = isAbsolute(entry) ? entry : resolve(process.cwd(), entry)
  const registerUrl = pathToFileURL(join(import.meta.dirname, 'register.js'))

  if (options.check) registerUrl.searchParams.set('check', '1')
  if (options.verbose) registerUrl.searchParams.set('verbose', '1')
  const checkFormat = options.checkFormat ?? (options.verbose ? 'full' : undefined)
  if (checkFormat) registerUrl.searchParams.set('checkFormat', checkFormat)
  if (options.cache === false) registerUrl.searchParams.set('noCache', '1')
  if (options.sourcemap === false) registerUrl.searchParams.set('noSourcemap', '1')
  if (isWatch) registerUrl.searchParams.set('watch', '1')
  if (isRestart) registerUrl.searchParams.set('restart', '1')
  if (options.tsconfig) registerUrl.searchParams.set('tsconfig', options.tsconfig)

  const normalizedNodeArgs = nodeArgs[0] === '--' ? nodeArgs.slice(1) : nodeArgs

  const execArgv = [
    ...(options.sourcemap === false ? [] : ['--enable-source-maps']),
    '--no-experimental-strip-types',
    '--import',
    registerUrl.href,
    ...normalizedNodeArgs
  ]

  const child = fork(entryPath, {
    stdio: 'inherit',
    execArgv
  })

  children.add(child)
  child.once('exit', function (code, signal) {
    children.delete(child)

    if (!isWatch) {
      process.exitCode = code ?? (signal ? 1 : 0)
    }
  })
}

async function waitForChildExit(child: ChildProcess): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true

  return await new Promise<boolean>(function (resolve) {
    const timeout = setTimeout(function () {
      child.off('exit', handleExit)
      resolve(false)
    }, CHILD_EXIT_TIMEOUT_MS)

    function handleExit() {
      clearTimeout(timeout)
      resolve(true)
    }

    child.once('exit', handleExit)
  })
}

function normalizePath(value: string) {
  return value
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '')
}

function normalizeExt(value: string) {
  return value.trim().replace(/^\./, '').toLowerCase()
}

function hasIgnoredSegment(filePath: string, ignoredSegments: Set<string>) {
  let start = 0

  for (let index = 0; index <= filePath.length; index++) {
    if (index !== filePath.length && filePath[index] !== '/') continue

    if (ignoredSegments.has(filePath.slice(start, index))) return true
    start = index + 1
  }

  return false
}

type WatchOptions = {
  include: string[]
  exclude: string[]
  ext: string[]
  sourceRoot: string
}

function createWatchConfig(options: WatchOptions) {
  const includePaths = options.include.map((value) =>
    join(options.sourceRoot, value))

  const excludePaths = options.exclude.map(normalizePath).filter(Boolean)
  const excludedExactPaths = new Set(excludePaths)
  const excludedSegments = new Set(
    excludePaths.filter((value) => !value.includes('/'))
  )
  const excludedPrefixes = excludePaths.map((value) => value + '/')
  const allowedExts = new Set(options.ext.map(normalizeExt).filter(Boolean))
  const internalIgnoredSegments = new Set(INTERNAL_IGNORED_PATHS)

  function toRelativeFromRoot(sourceRoot: string, filePath: string): string {
    const rel = normalizePath(relative(sourceRoot, filePath))
    return rel === '' ? '.' : rel
  }

  function ignored(filePath: string, stats?: Stats) {
    const rel = toRelativeFromRoot(options.sourceRoot, filePath)

    if (rel === '..' || rel.startsWith('../')) return true
    if (rel === '.') return false

    if (hasIgnoredSegment(rel, internalIgnoredSegments)) return true
    if (hasIgnoredSegment(rel, excludedSegments)) return true
    if (excludedExactPaths.has(rel)) return true

    for (const excludedPrefix of excludedPrefixes) {
      if (rel.startsWith(excludedPrefix)) return true
    }

    if (!stats || stats.isDirectory()) return false

    const extension = extname(rel).slice(1).toLowerCase()
    if (allowedExts.size > 0 && !allowedExts.has(extension)) return true

    return false
  }

  return {
    sourceRoot: options.sourceRoot,
    paths: includePaths,
    ignored
  }
}

async function handler(
  entry: string,
  options: RunOptions,
  nodeArgs: string[],
  isWatch: boolean
): Promise<void> {
  const runtimeEntry = isAbsolute(entry) ? entry : resolve(process.cwd(), entry)
  const shouldClear = isWatch && options.clear !== false
  let isRestarting = false
  let restartPending = false

  async function restart(reason?: string) {
    if (isRestarting) {
      restartPending = true
      return
    }

    isRestarting = true

    try {
      do {
        restartPending = false

        if (shouldClear) {
          process.stdout.write('\x1Bc')
        }

        if (reason) {
          console.log(gray(reason))
        }

        const activeChildren = [...children.values()]
        await Promise.all(
          activeChildren.map(async (child) => {
            try {
              child.kill('SIGTERM')
            } catch {
              return
            }

            const exited = await waitForChildExit(child)

            if (exited) return

            console.log(
              `${yellow('restart')} ${gray('process unresponsive, sending')} ${red('SIGKILL')}`
            )

            try {
              child.kill('SIGKILL')
            } catch {
              return
            }
          })
        )

        spawn(runtimeEntry, nodeArgs, options, isWatch, true)
      } while (restartPending)
    } finally {
      isRestarting = false
    }
  }

  const restartDebounced = debounce(restart, WATCH_DEBOUNCE_MS)

  if (shouldClear) {
    process.stdout.write('\x1Bc')
  }
  if (isWatch) {
    console.log(yellow('Watching for changes...'))
  }
  spawn(runtimeEntry, nodeArgs, options, isWatch)

  if (!isWatch) return

  if (options.tsconfig) {
    setTSConfigPath(options.tsconfig)
  }

  const { ignored, paths } = createWatchConfig({
    include: options.include ?? DEFAULT_INCLUDE_PATHS,
    exclude: options.exclude ?? [...INTERNAL_IGNORED_PATHS, ...DEFAULT_EXCLUDE_PATHS],
    ext: options.ext ?? DEFAULT_WATCH_EXTENSIONS,
    sourceRoot: options.sourceRoot ?? '.'
  })

  if (options.tsconfig) {
    const resolvedTsConfig = resolve(process.cwd(), options.tsconfig)
    if (!paths.includes(resolvedTsConfig)) {
      paths.push(resolvedTsConfig)
    }
  }

  const watcher = watch(paths, {
    atomic: true,
    ignoreInitial: true,
    ignored
  })
  activeWatcher = watcher

  watcher.on('all', async function (eventName, changedPath) {
    if (
      eventName !== 'change'
      && eventName !== 'add'
      && eventName !== 'unlink'
    ) {
      return
    }

    const absoluteChangedPath
      = isAbsolute(changedPath)
        ? changedPath
        : (
            resolve(process.cwd(), changedPath)
          )

    await invalidateFileCaches(absoluteChangedPath)

    restartDebounced()
  })
}

function parseCsv(value: string) {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

program
  .enablePositionalOptions()
  .passThroughOptions()
  .option('--check', 'Enable type checking via @oxsun/transform', false)
  .addOption(
    new Option('--check-format <format>', 'Format for diagnostic output')
      .choices(['compact', 'full'])
  )
  .option('--verbose', 'Enable verbose diagnostic output', false)
  .option('--no-cache', 'Disable transpile cache')
  .option('--no-sourcemap', 'Disable inline sourcemaps')
  .option('--tsconfig <path>', 'Path to tsconfig.json')
  .argument('<string>', 'Entrypoint file')
  .argument(
    '[nodeArgs...]',
    'Specify the Node.js command and any additional arguments'
  )
  .action(async function (
    entry: string,
    nodeArgs: string[],
    options: RunOptions
  ) {
    await handler(entry, options, nodeArgs, false)
  })

program
  .command('watch')
  .passThroughOptions()
  .option('--check', 'Enable type checking via @oxsun/transform', false)
  .addOption(
    new Option('--check-format <format>', 'Format for diagnostic output')
      .choices(['compact', 'full'])
  )
  .option('--verbose', 'Enable verbose diagnostic output', false)
  .option('--no-cache', 'Disable transpile cache')
  .option('--no-clear', 'Disable clearing the terminal on restart')
  .option('--no-sourcemap', 'Disable inline sourcemaps')
  .option('--tsconfig <path>', 'Path to tsconfig.json')
  .option(
    '--include <string>',
    'Paths to be watched',
    parseCsv,
    DEFAULT_INCLUDE_PATHS
  )
  .option('--exclude <string>', 'Paths to be ignored by watched', parseCsv, [
    ...INTERNAL_IGNORED_PATHS,
    ...DEFAULT_EXCLUDE_PATHS
  ])
  .option(
    '--ext <string>',
    'Extensions to be watched',
    parseCsv,
    DEFAULT_WATCH_EXTENSIONS
  )
  .option('--source-root <string>', 'Source root to be watched', '.')
  .argument('<string>', 'Entrypoint file')
  .argument(
    '[nodeArgs...]',
    'Specify the Node.js command and any additional arguments'
  )
  .action(async function (
    entry: string,
    nodeArgs: string[],
    _options: RunOptions,
    command: Command
  ) {
    await handler(entry, command.optsWithGlobals<RunOptions>(), nodeArgs, true)
  })

await program.parseAsync(process.argv).catch(function (err) {
  console.error(err)
  process.exit(1)
})
