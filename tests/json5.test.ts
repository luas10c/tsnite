import { describe, expect, test } from '@jest/globals'

import { parse } from '#/json5'
import type { Json5Object } from '#/json5'

describe('json5', function () {
  test('prevents prototype pollution via __proto__ key', function () {
    const parsed = parse<Json5Object>('{"__proto__": {"polluted": true}, "safe": 1}')

    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(true)
    expect(parsed.safe).toBe(1)
  })

  test('throws SyntaxError when object nesting exceeds max depth', function () {
    const deep = '{"a":'.repeat(70) + '1' + '}'.repeat(70)

    expect(() => parse(deep)).toThrow(SyntaxError)
    expect(() => parse(deep)).toThrow(/Maximum nesting depth/)
  })

  test('throws SyntaxError when array nesting exceeds max depth', function () {
    const deep = '['.repeat(70) + '1' + ']'.repeat(70)

    expect(() => parse(deep)).toThrow(SyntaxError)
    expect(() => parse(deep)).toThrow(/Maximum nesting depth/)
  })

  test('parses comments, trailing commas, and unquoted keys', function () {
    const input = `{
      // line comment
      /* block comment */
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '#/*': ['src/*',],
        },
      },
    }`

    expect(parse(input)).toEqual({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '#/*': ['src/*']
        }
      }
    })
  })
})
