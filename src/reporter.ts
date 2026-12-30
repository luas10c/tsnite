import type { TransformDiagnostic } from '@oxsun/transform'
import { relative } from 'node:path'

import { bold, cyan, gray, green, red, yellow } from './util'

export type CheckFormat = 'compact' | 'full'

const TRANSPILE_FLUSH_DELAY_MS = 50
const FLUSH_SUMMARY_SYMBOL = Symbol.for('tsnite.flushTranspileSummary')
const FLUSH_SUMMARY_INJECTION
  = 'globalThis[Symbol.for("tsnite.flushTranspileSummary")]?.();'

let batchFileCount = 0
let batchTotalNs = 0n
let batchFlushTimer: NodeJS.Timeout | null = null
let exitFlushRegistered = false

function getSeverityColor(severity: TransformDiagnostic['severity']): (value: string) => string {
  return (
    severity === 'err'
      ? red
      : severity === 'warn'
        ? yellow
        : gray
  )
}

function getCaretPadding(sourceLine: string, caretOffset: number): string {
  let padding = ''
  for (let index = 0; index < caretOffset; index++) {
    padding += sourceLine[index] === '\t' ? '\t' : ' '
  }
  return padding
}

export function formatDiagnostic(
  diagnostic: TransformDiagnostic,
  format: CheckFormat = 'compact'
): string {
  const file = relative(process.cwd(), diagnostic.filename) || diagnostic.filename
  const location = `${cyan(file)}${gray(`:${diagnostic.line}:${diagnostic.column}`)}`
  const severityColor = getSeverityColor(diagnostic.severity)
  const severity
    = diagnostic.severity === 'err'
      ? severityColor('error')
      : diagnostic.severity === 'warn'
        ? severityColor('warning')
        : severityColor('hint')

  const header = `${location} - ${severity}: ${diagnostic.message}`

  if (format !== 'full' || diagnostic.sourceLine === undefined) {
    return header
  }

  const lineNumber = String(diagnostic.line)
  const gutter = ' '.repeat(lineNumber.length)
  const caretOffset = Math.max(0, diagnostic.column - 1)
  const underlineLength = Math.max(1, diagnostic.length ?? 1)
  const underline = `${getCaretPadding(diagnostic.sourceLine, caretOffset)}${'^'.repeat(underlineLength)}`

  return [
    header,
    `${gray(`${lineNumber} |`)} ${diagnostic.sourceLine}`,
    `${gray(`${gutter} |`)} ${severityColor(underline)}`
  ].join('\n')
}

export function reportDiagnostics(
  diagnostics: TransformDiagnostic[] | undefined,
  isWatch: boolean,
  format: CheckFormat = 'compact'
): void {
  if (!diagnostics || diagnostics.length === 0) return

  let hasError = false
  for (const diagnostic of diagnostics) {
    process.stderr.write(`${formatDiagnostic(diagnostic, format)}\n`)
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

  let insertAt = 0
  if (code.startsWith('#!')) {
    const newlineIndex = code.indexOf('\n')
    if (newlineIndex === -1) return code
    insertAt = newlineIndex + 1
  }

  const directiveMatch = code.slice(insertAt).match(/^(['"])use strict\1;?\r?\n?/)
  if (directiveMatch) {
    insertAt += directiveMatch[0].length
  }

  return code.slice(0, insertAt) + FLUSH_SUMMARY_INJECTION + code.slice(insertAt)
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
    ;(globalThis as Record<symbol, unknown>)[FLUSH_SUMMARY_SYMBOL]
      = flushTranspileSummary
    process.once('exit', flushTranspileSummary)
  }

  if (batchFlushTimer !== null) {
    clearTimeout(batchFlushTimer)
  }

  batchFlushTimer = setTimeout(flushTranspileSummary, TRANSPILE_FLUSH_DELAY_MS)
  batchFlushTimer.unref()
}

function getErrorDiagnostics(error: unknown): TransformDiagnostic[] | null {
  if (typeof error !== 'object' || error === null || !('diagnostics' in error)) {
    return null
  }

  const { diagnostics } = error as { diagnostics?: unknown }
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) {
    return null
  }

  return diagnostics as TransformDiagnostic[]
}

export function handleTransformError(
  error: unknown,
  format: CheckFormat = 'compact'
): never {
  const diagnostics = getErrorDiagnostics(error)
  if (diagnostics) {
    for (const diagnostic of diagnostics) {
      process.stderr.write(`${formatDiagnostic(diagnostic, format)}\n`)
    }
    process.exit(1)
  }

  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`${message}\n`)
  process.exit(1)
}
