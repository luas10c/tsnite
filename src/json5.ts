export type Json5Value =
  | string
  | number
  | boolean
  | null
  | Json5Array
  | Json5Object

export type Json5Array = Json5Value[]

export interface Json5Object {
  [key: string]: Json5Value
}

export type Reviver = (
  this: Json5Object | Json5Array,
  key: string,
  value: Json5Value
) => Json5Value

const MAX_DEPTH = 64

interface ParseContext {
  src: string
  pos: number
  line: number
  col: number
  depth: number
}

type ObjectEntry = [key: string, value: Json5Value]

function err(ctx: ParseContext, msg: string): never {
  throw new SyntaxError(`JSON5: ${msg} at ${ctx.line}:${ctx.col}`)
}

function current(ctx: ParseContext): string {
  return ctx.src[ctx.pos] ?? ''
}

function peek(ctx: ParseContext, offset: number = 1): string {
  return ctx.src[ctx.pos + offset] ?? ''
}

function advance(ctx: ParseContext): string {
  const ch = ctx.src[ctx.pos++] ?? ''
  if (ch === '\n') {
    ctx.line++
    ctx.col = 1
  } else {
    ctx.col++
  }
  return ch
}

function startsWith(ctx: ParseContext, s: string): boolean {
  return ctx.src.startsWith(s, ctx.pos)
}

function consume(ctx: ParseContext, s: string): void {
  ctx.pos += s.length
  ctx.col += s.length
}

const WHITESPACE = new Set([
  ' ',
  '\t',
  '\r',
  '\n',
  '\u00A0',
  '\u2028',
  '\u2029',
  '\uFEFF'
])

function skipWhitespaceAndComments(ctx: ParseContext): void {
  while (ctx.pos < ctx.src.length) {
    const ch = current(ctx)

    if (WHITESPACE.has(ch)) {
      advance(ctx)
      continue
    }

    if (ch === '/' && peek(ctx, 1) === '/') {
      advance(ctx)
      advance(ctx)
      while (
        ctx.pos < ctx.src.length
        && current(ctx) !== '\n'
        && current(ctx) !== '\r'
        && current(ctx) !== '\u2028'
        && current(ctx) !== '\u2029'
      )
        advance(ctx)
      continue
    }

    if (ch === '/' && peek(ctx, 1) === '*') {
      advance(ctx)
      advance(ctx)
      let closed = false
      while (ctx.pos < ctx.src.length) {
        if (current(ctx) === '*' && peek(ctx, 1) === '/') {
          advance(ctx)
          advance(ctx)
          closed = true
          break
        }
        advance(ctx)
      }
      if (!closed) {
        err(ctx, 'Unterminated block comment')
      }
      continue
    }

    break
  }
}

function parseString(ctx: ParseContext): string {
  const quote = advance(ctx)
  let result = ''

  while (ctx.pos < ctx.src.length) {
    const ch = current(ctx)

    if (ch === quote) {
      advance(ctx)
      return result
    }

    if (ch === '\\') {
      advance(ctx)
      const esc = advance(ctx)
      switch (esc) {
        case '"':
          result += '"'
          break
        case "'":
          result += "'"
          break
        case '\\':
          result += '\\'
          break
        case '/':
          result += '/'
          break
        case 'b':
          result += '\b'
          break
        case 'f':
          result += '\f'
          break
        case 'n':
          result += '\n'
          break
        case 'r':
          result += '\r'
          break
        case 't':
          result += '\t'
          break
        case 'v':
          result += '\v'
          break
        case '0':
          if (/[0-9]/.test(current(ctx)))
            err(ctx, 'Octal escapes are not allowed')
          result += '\0'
          break
        case 'x': {
          const hex = ctx.src.slice(ctx.pos, ctx.pos + 2)
          if (!/^[0-9a-fA-F]{2}$/.test(hex))
            err(ctx, 'Invalid hex escape sequence')
          result += String.fromCharCode(parseInt(hex, 16))
          ctx.pos += 2
          ctx.col += 2
          break
        }
        case 'u': {
          if (current(ctx) === '{') {
            advance(ctx)
            let hexStr = ''
            while (ctx.pos < ctx.src.length && current(ctx) !== '}')
              hexStr += advance(ctx)
            if (current(ctx) !== '}') err(ctx, 'Unterminated unicode escape')
            advance(ctx)
            const cp = parseInt(hexStr, 16)
            if (isNaN(cp) || cp > 0x10ffff)
              err(ctx, `Invalid unicode code point: ${hexStr}`)
            result += String.fromCodePoint(cp)
          } else {
            const hex = ctx.src.slice(ctx.pos, ctx.pos + 4)
            if (!/^[0-9a-fA-F]{4}$/.test(hex))
              err(ctx, 'Invalid unicode escape sequence')
            result += String.fromCharCode(parseInt(hex, 16))
            ctx.pos += 4
            ctx.col += 4
          }
          break
        }
        case '\n':
        case '\u2028':
        case '\u2029':
          break
        case '\r':
          if (current(ctx) === '\n') advance(ctx)
          break
        default:
          result += esc
      }
      continue
    }

    if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
      err(ctx, 'Unterminated string literal')
    }

    result += advance(ctx)
  }

  err(ctx, 'Unterminated string literal')
}

const IDENT_START = /[\p{L}\p{Nl}$_]/u
const IDENT_PART = /[\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}$_\u200C\u200D]/u

function isIdentStart(ch: string): boolean {
  return IDENT_START.test(ch)
}

function isIdentPart(ch: string): boolean {
  return IDENT_PART.test(ch)
}

function parseIdentifier(ctx: ParseContext): string {
  const first = current(ctx)
  if (!isIdentStart(first))
    err(ctx, `Unexpected character: ${JSON.stringify(first)}`)
  let name = advance(ctx)
  while (ctx.pos < ctx.src.length && isIdentPart(current(ctx))) {
    name += advance(ctx)
  }
  return name
}

function parseNumber(ctx: ParseContext): number {
  let numStr = ''

  if (current(ctx) === '+' || current(ctx) === '-') {
    numStr += advance(ctx)
  }

  if (startsWith(ctx, 'Infinity')) {
    consume(ctx, 'Infinity')
    return numStr === '-' ? -Infinity : Infinity
  }

  if (startsWith(ctx, 'NaN')) {
    consume(ctx, 'NaN')
    return NaN
  }

  if (current(ctx) === '0' && (peek(ctx, 1) === 'x' || peek(ctx, 1) === 'X')) {
    const sign = numStr
    numStr += advance(ctx)
    numStr += advance(ctx)
    if (!/[0-9a-fA-F]/.test(current(ctx)))
      err(ctx, 'Invalid hexadecimal number')
    while (ctx.pos < ctx.src.length && /[0-9a-fA-F_]/.test(current(ctx))) {
      const ch = advance(ctx)
      if (ch !== '_') numStr += ch
    }
    const abs = parseInt(numStr, 16)
    return sign === '-' ? -abs : abs
  }

  while (ctx.pos < ctx.src.length && /[0-9_]/.test(current(ctx))) {
    const ch = advance(ctx)
    if (ch !== '_') numStr += ch
  }

  if (ctx.pos < ctx.src.length && current(ctx) === '.') {
    numStr += advance(ctx)
    while (ctx.pos < ctx.src.length && /[0-9_]/.test(current(ctx))) {
      const ch = advance(ctx)
      if (ch !== '_') numStr += ch
    }
  }

  if (
    ctx.pos < ctx.src.length
    && (current(ctx) === 'e' || current(ctx) === 'E')
  ) {
    numStr += advance(ctx)
    if (current(ctx) === '+' || current(ctx) === '-') numStr += advance(ctx)
    while (ctx.pos < ctx.src.length && /[0-9_]/.test(current(ctx))) {
      const ch = advance(ctx)
      if (ch !== '_') numStr += ch
    }
  }

  const n = Number(numStr)
  if (isNaN(n)) err(ctx, `Invalid number: ${numStr}`)
  return n
}

function parseValue(ctx: ParseContext): Json5Value {
  skipWhitespaceAndComments(ctx)

  if (ctx.pos >= ctx.src.length) err(ctx, 'Unexpected end of input')

  const ch = current(ctx)

  if (ch === '"' || ch === "'") return parseString(ctx)
  if (ch === '{') return parseObject(ctx)
  if (ch === '[') return parseArray(ctx)

  if (startsWith(ctx, 'true')) {
    consume(ctx, 'true')
    return true
  }
  if (startsWith(ctx, 'false')) {
    consume(ctx, 'false')
    return false
  }
  if (startsWith(ctx, 'null')) {
    consume(ctx, 'null')
    return null
  }

  if (
    ch === '+'
    || ch === '-'
    || ch === '.'
    || (ch >= '0' && ch <= '9')
    || startsWith(ctx, 'Infinity')
    || startsWith(ctx, 'NaN')
  )
    return parseNumber(ctx)

  err(ctx, `Unexpected token: ${JSON.stringify(ch)}`)
}

function defineProperty(obj: Json5Object, key: string, value: Json5Value): void {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true
  })
}

function parseObject(ctx: ParseContext): Json5Object {
  if (++ctx.depth > MAX_DEPTH) {
    err(ctx, `Maximum nesting depth (${MAX_DEPTH}) exceeded`)
  }
  advance(ctx)
  const obj: Json5Object = {}

  skipWhitespaceAndComments(ctx)
  if (current(ctx) === '}') {
    advance(ctx)
    ctx.depth--
    return obj
  }

  while (ctx.pos < ctx.src.length) {
    skipWhitespaceAndComments(ctx)
    if (ctx.pos >= ctx.src.length) err(ctx, 'Unterminated object')

    if (current(ctx) === '}') {
      advance(ctx)
      ctx.depth--
      return obj
    }

    const ch = current(ctx)
    const key: string
      = ch === '"' || ch === "'" ? parseString(ctx) : parseIdentifier(ctx)

    skipWhitespaceAndComments(ctx)
    if (current(ctx) !== ':')
      err(ctx, `Expected ':' after key ${JSON.stringify(key)}`)
    advance(ctx)

    const entry: ObjectEntry = [key, parseValue(ctx)]
    defineProperty(obj, entry[0], entry[1])

    skipWhitespaceAndComments(ctx)

    if (current(ctx) === ',') {
      advance(ctx)
      continue
    }
    if (current(ctx) === '}') {
      advance(ctx)
      ctx.depth--
      return obj
    }

    err(ctx, 'Expected "," or "}" in object')
  }

  err(ctx, 'Unterminated object')
}

function parseArray(ctx: ParseContext): Json5Array {
  if (++ctx.depth > MAX_DEPTH) {
    err(ctx, `Maximum nesting depth (${MAX_DEPTH}) exceeded`)
  }
  advance(ctx)
  const arr: Json5Array = []

  skipWhitespaceAndComments(ctx)
  if (current(ctx) === ']') {
    advance(ctx)
    ctx.depth--
    return arr
  }

  while (ctx.pos < ctx.src.length) {
    skipWhitespaceAndComments(ctx)
    if (ctx.pos >= ctx.src.length) err(ctx, 'Unterminated array')

    if (current(ctx) === ']') {
      advance(ctx)
      ctx.depth--
      return arr
    }

    arr.push(parseValue(ctx))

    skipWhitespaceAndComments(ctx)

    if (current(ctx) === ',') {
      advance(ctx)
      continue
    }
    if (current(ctx) === ']') {
      advance(ctx)
      ctx.depth--
      return arr
    }

    err(ctx, 'Expected "," or "]" in array')
  }

  err(ctx, 'Unterminated array')
}

type ReviverHolder = { [key: string]: Json5Value }

function applyReviver(
  reviver: Reviver,
  holder: ReviverHolder,
  key: string
): Json5Value {
  const val = holder[key]

  if (val !== null && typeof val === 'object') {
    const obj = val as ReviverHolder
    for (const k of Object.keys(obj)) {
      const newVal = applyReviver(reviver, obj, k)
      if (newVal === undefined) delete obj[k]
      else obj[k] = newVal
    }
  }

  return reviver.call(holder as Json5Object, key, val)
}

export function parse<T extends Json5Value = Json5Value>(
  source: string,
  reviver?: Reviver
): T {
  const ctx: ParseContext = {
    src: String(source),
    pos: 0,
    line: 1,
    col: 1,
    depth: 0
  }

  const result = parseValue(ctx)

  skipWhitespaceAndComments(ctx)

  if (ctx.pos < ctx.src.length) {
    err(ctx, `Unexpected token after value: ${JSON.stringify(current(ctx))}`)
  }

  if (typeof reviver === 'function') {
    return applyReviver(reviver, { '': result }, '') as T
  }

  return result as T
}
