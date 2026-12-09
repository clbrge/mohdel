#!/usr/bin/env node
/**
 * The pinned gate binary is published by CI after this lockfile is committed,
 * so the lockfile cannot resolve it. `npm ci` accepts `{ "optional": true }`
 * for it and refuses a missing entry.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const lockPath = resolve(ROOT, 'package-lock.json')
const name = 'mohdel-thin-gate-linux-x64-gnu'
const key = `node_modules/${name}`

const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
const pin = lock.packages[''].optionalDependencies[name]
if (typeof pin !== 'string') {
  console.error(`gate-lock-placeholder: package-lock.json does not pin ${name} at its root`)
  process.exit(1)
}

const packages = {}
let placed = false
for (const [path, entry] of Object.entries(lock.packages)) {
  if (path === key) continue
  if (!placed && path !== '' && path > key) {
    packages[key] = { optional: true }
    placed = true
  }
  packages[path] = entry
}
if (!placed) packages[key] = { optional: true }
lock.packages = packages

writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n')
console.log(`gate-lock-placeholder: ${key} is a placeholder for ${pin}`)
