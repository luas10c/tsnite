import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

export const { name, description, version } = require(
  join(import.meta.dirname, '..', 'package.json')
)

export const transformVersion: string = require('@oxsun/transform/package.json').version
