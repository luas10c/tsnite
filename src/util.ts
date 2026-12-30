export function debounce<TArgs extends unknown[]>(
  callback: (...args: TArgs) => void,
  waitMs: number
): (...args: TArgs) => void {
  let timer: ReturnType<typeof setTimeout> | undefined

  return function (...args: TArgs) {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => callback(...args), waitMs)
  }
}

export function supportsColor(): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') {
    return false
  }
  if (process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== '0') {
    return true
  }
  return Boolean(process.stdout.isTTY || process.stderr.isTTY)
}

function color(code: number, value: string): string {
  return supportsColor() ? `\u001B[${code}m${value}\u001B[0m` : value
}

function style(codes: number[], value: string): string {
  return supportsColor() ? `\u001B[${codes.join(';')}m${value}\u001B[0m` : value
}

export function yellow(value: string): string {
  return color(33, value)
}

export function red(value: string): string {
  return color(31, value)
}

export function cyan(value: string): string {
  return color(96, value)
}

export function green(value: string): string {
  return color(32, value)
}

export function gray(value: string): string {
  return color(90, value)
}

export function bold(value: string): string {
  return style([1], value)
}
