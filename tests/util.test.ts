import { afterEach, describe, expect, jest, test } from '@jest/globals'

import { debounce, supportsColor, yellow, bold } from '#/util'

describe('util', function () {
  const originalNoColor = process.env.NO_COLOR
  const originalForceColor = process.env.FORCE_COLOR
  const originalStdoutIsTTY = process.stdout.isTTY
  const originalStderrIsTTY = process.stderr.isTTY

  afterEach(function () {
    jest.useRealTimers()
    if (originalNoColor === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = originalNoColor
    if (originalForceColor === undefined) delete process.env.FORCE_COLOR
    else process.env.FORCE_COLOR = originalForceColor
    process.stdout.isTTY = originalStdoutIsTTY
    process.stderr.isTTY = originalStderrIsTTY
  })

  test('debounce calls only the latest invocation', function () {
    jest.useFakeTimers()

    const callback = jest.fn<(value: string) => void>()
    const debounced = debounce(callback, 50)

    debounced('first')
    debounced('second')

    jest.advanceTimersByTime(49)
    expect(callback).not.toHaveBeenCalled()

    jest.advanceTimersByTime(1)
    expect(callback).toHaveBeenCalledTimes(1)
    expect(callback).toHaveBeenCalledWith('second')
  })

  test('yellow wraps the message with ANSI color codes when FORCE_COLOR is set', function () {
    delete process.env.NO_COLOR
    process.env.FORCE_COLOR = '1'
    expect(supportsColor()).toBe(true)
    expect(yellow('warn')).toBe('\u001B[33mwarn\u001B[0m')
    expect(bold('ok')).toBe('\u001B[1mok\u001B[0m')
  })

  test('disables ANSI color codes when NO_COLOR is set', function () {
    process.env.NO_COLOR = '1'
    process.env.FORCE_COLOR = '1'
    expect(supportsColor()).toBe(false)
    expect(yellow('warn')).toBe('warn')
    expect(bold('ok')).toBe('ok')
  })

  test('respects TTY when NO_COLOR and FORCE_COLOR are unset', function () {
    delete process.env.NO_COLOR
    delete process.env.FORCE_COLOR
    process.stdout.isTTY = false
    process.stderr.isTTY = false
    expect(supportsColor()).toBe(false)

    process.stdout.isTTY = true
    expect(supportsColor()).toBe(true)
  })
})
