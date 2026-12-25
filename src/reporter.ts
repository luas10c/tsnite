import type { TransformDiagnostic } from '@oxsun/transform'
import { relative } from 'node:path'

import { bold, cyan, gray, green, red, yellow } from './util'

const TRANSPILE_FLUSH_DELAY_MS = 50
const FLUSH_SUMMARY_SYMBOL = Symbol.for('tsnite.flushTranspileSummary')
const FLUSH_SUMMARY_INJECTION =
  'globalThis[Symbol.for("tsnite.flushTranspileSummary")]?.();'

let batchFileCount = 0
let batchTotalNs = 0n
let batchFlushTimer: NodeJS.Timeout | null = null
let exitFlushRegistered = false

function formatDiagnostic(diagnostic: TransformDiagnostic): string {
  const file = relative(process.cwd(), diagnostic.filename) || diagnostic.filename
  const location = `${cyan(file)}${gray(`:${diagnostic.line}:${diagnostic.column}`)}`
  const severity =
    diagnostic.severity === 'err' ? red('error')
      : diagnostic.severity === 'warn' ? yellow('warning')
        : gray('hint')

  return `${location} - ${severity}: ${diagnostic.message}`
}

export function reportDiagnostics(
  diagnostics: TransformDiagnostic[] | undefined,
  isWatch: boolean
): void {
  if (!diagnostics || diagnostics.length === 0) return

  let hasError = false
  for (const diagnostic of diagnostics) {
    process.stderr.write(`${formatDiagnostic(diagnostic)}\n`)
    if (diagnostic.severity === 'err') {
      hasError = true
    }
  }

  if (hasError && !isWatch) {
    process.exitCode = 1
  }
}

export function injectFlushBeforeEvaluate(
  code: string,
  isWatch: boolean
): string {
  if (!isWatch) return code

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

export function recordTranspileTime(
  durationNs: bigint,
  isWatch: boolean
): void {
  if (!isWatch) return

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

export function handleTransformError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`${message}\n`)
  process.exit(1)
}
