import { createRequire } from 'node:module'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const nodePreGyp = require('@mapbox/node-pre-gyp')
const minimatch = require('minimatch')
const readdirGlobModule = require('readdir-glob')
const readdirGlob =
  typeof readdirGlobModule === 'function'
    ? readdirGlobModule
    : readdirGlobModule.default || readdirGlobModule.readdirGlob

describe('security dependency overrides', () => {
  it('keeps the node-pre-gyp binary resolver usable with the scoped tar override', async () => {
    expect(typeof nodePreGyp.find).toBe('function')
    expect(typeof require('tar').create).toBe('function')
    expect(typeof require('tar').extract).toBe('function')

    const root = await mkdtemp(path.join(os.tmpdir(), 'lantern-node-pre-gyp-'))

    try {
      await writeFile(
        path.join(root, 'package.json'),
        JSON.stringify({
          name: 'lantern-security-probe',
          version: '1.2.3',
          main: 'index.js',
          binary: {
            module_name: 'lantern_probe',
            module_path: './lib/binding/{node_abi}-{platform}-{arch}',
            host: 'https://example.invalid/',
          },
        }),
      )

      const binaryPath = nodePreGyp.find(
        path.join(root, 'package.json'),
        { module_root: root },
      )

      expect(binaryPath).toContain(path.join(root, 'lib', 'binding'))
      expect(binaryPath).toMatch(/lantern_probe\.node$/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps minimatch v11 compatible with readdir-glob v3', async () => {
    expect(typeof minimatch.Minimatch).toBe('function')
    expect(typeof readdirGlob).toBe('function')

    const matcher = new minimatch.Minimatch('**/*.ts')
    expect(matcher.match('src/page.ts')).toBe(true)
    expect(matcher.match('src/page.js')).toBe(false)

    const root = await mkdtemp(path.join(os.tmpdir(), 'lantern-readdir-glob-'))

    try {
      await mkdir(path.join(root, 'src'))
      await writeFile(path.join(root, 'src', 'page.ts'), 'export {}')
      await writeFile(path.join(root, 'src', 'page.js'), 'module.exports = {}')

      const matches = await new Promise<string[]>((resolve, reject) => {
        const found: string[] = []
        const scanner = readdirGlob(root, {
          pattern: '**/*.ts',
          nodir: true,
          absolute: false,
        })

        scanner.on('match', (item: { relative: string }) => {
          found.push(item.relative)
        })
        scanner.on('error', reject)
        scanner.on('end', () => resolve(found))
      })

      expect(matches).toEqual(['src/page.ts'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
