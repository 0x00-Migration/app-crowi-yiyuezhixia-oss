#!/usr/bin/env node
/**
 * Rebuild `runtime/` from the pinned upstream checkout.
 *
 * This is the operator script used to produce the runtime that is committed
 * in this repository. CI does not run it: `acdev build` only packs the
 * already-built `runtime/`.
 *
 * Usage (from the repository root):
 *
 *   node scripts/build-runtime.mjs --upstream ../_work/crowi-upstream
 *
 * Requirements: pnpm 10.x (corepack), Node 24.x, and a Redis 8.8.0 musl
 * build placed in `--redis <dir>` (the directory must contain
 * `redis-server` and `ld-musl-x86_64.so.1`).
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1]
}

const upstream = resolve(arg('upstream', join(ROOT, 'upstream')))
const redisDir = arg('redis', '')
const runtime = join(ROOT, 'runtime')

function run(command, args, cwd) {
  console.log(`$ ${command} ${args.join(' ')}`)
  execFileSync(command, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' })
}

function requirePath(path, label) {
  if (!existsSync(path)) throw new Error(`${label} not found: ${path}`)
}

requirePath(join(upstream, 'packages/api/package.json'), 'upstream checkout')

// 1. Install upstream workspace and build the web standalone output.
run('pnpm', ['install', '--frozen-lockfile'], upstream)
run('pnpm', ['--filter', '@crowi/web', 'build'], upstream)

// 2. Self-contained API (real files, no workspace links).
rmSync(join(runtime, 'api'), { recursive: true, force: true })
mkdirSync(join(runtime, 'api'), { recursive: true })
run(
  'pnpm',
  [
    '--filter',
    '@crowi/runtime-min',
    'deploy',
    join(runtime, 'api'),
    '--prod',
    '--legacy',
    '--config.node-linker=hoisted',
    '--config.package-import-method=copy',
    '--config.engine-strict=false',
  ],
  upstream,
)
cpSync(join(upstream, 'apps/runtime-min/crowi.config.json'), join(runtime, 'api/crowi.config.json'))

// 3. Next.js standalone + static assets.
const standalone = join(upstream, 'packages/web/.next/standalone')
requirePath(standalone, 'Next standalone output (run the web build first)')
rmSync(join(runtime, 'web'), { recursive: true, force: true })
cpSync(join(standalone, 'packages/web'), join(runtime, 'web'), { recursive: true })
cpSync(join(upstream, 'packages/web/.next/static'), join(runtime, 'web/.next/static'), { recursive: true })
cpSync(join(upstream, 'packages/web/public'), join(runtime, 'web/public'), { recursive: true })
console.log(
  'runtime/web needs next, react, react-dom and sharp in node_modules; install them with the\n' +
    'same versions as packages/web/package.json (the committed runtime has next@16.4.5,\n' +
    'react@19.2.3, react-dom@19.2.3, sharp@0.35.5 + @img/sharp-linux-x64).',
)

// 4. Bundled Redis (musl static build).
if (redisDir) {
  requirePath(join(redisDir, 'redis-server'), 'redis-server')
  requirePath(join(redisDir, 'ld-musl-x86_64.so.1'), 'musl loader')
  rmSync(join(runtime, 'redis'), { recursive: true, force: true })
  cpSync(redisDir, join(runtime, 'redis'), { recursive: true })
} else {
  console.log('skip redis: pass --redis <dir> to replace runtime/redis')
}

// 5. Compress the bundled Bun binary: GitHub rejects files over 100 MiB and
//    the raw linux-x64 Bun build is ~102 MiB.
const bun = join(runtime, 'bun', 'bun')
const bunGz = join(runtime, 'bun', 'bun.gz')
if (existsSync(bun)) {
  mkdirSync(dirname(bunGz), { recursive: true })
  const raw = readFileSync(bun)
  const packed = gzipSync(raw, { level: 9 })
  writeFileSync(bunGz, packed)
  rmSync(bun, { force: true })
  console.log(`compressed runtime/bun/bun: ${raw.length} -> ${packed.length} bytes`)
} else {
  console.log('skip bun compression: runtime/bun/bun not present')
}

console.log('runtime rebuilt at', runtime)
