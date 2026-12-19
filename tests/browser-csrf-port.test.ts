import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseWebDriverPort } from '../scripts/browser-csrf-port.mjs'

const SCRIPT_PATH = path.resolve(process.cwd(), 'scripts/browser-csrf-check.mjs')

describe('browser CSRF SafariDriver port validation', () => {
  it('accepts only canonical decimal TCP ports from 1 through 65535', () => {
    for (const value of ['1', '4455', '65535']) {
      expect(parseWebDriverPort(value), value).toBe(value)
    }
    expect(parseWebDriverPort()).toBe('4455')
  })

  it('rejects malformed, URL-like, authority-like, zero, and out-of-range ports', () => {
    for (const value of [
      '',
      '0',
      '00',
      '04455',
      '65536',
      '99999',
      '100000',
      '-1',
      '+4455',
      ' 4455',
      '4455 ',
      '44.55',
      '1e3',
      '0x1143',
      'NaN',
      'Infinity',
      'abc',
      '4455/path',
      'http://127.0.0.1:4455',
      '127.0.0.1:4455',
      'user@127.0.0.1:4455',
      'localhost:4455',
      '65535\n',
    ]) {
      expect(parseWebDriverPort(value), value).toBeNull()
    }
    for (const value of [null, undefined, 4455, true]) {
      if (value === undefined) continue
      expect(parseWebDriverPort(value as any), String(value)).toBeNull()
    }
  })

  it('exits before spawning or making requests when the CLI port is invalid', () => {
    for (const value of ['0', '65536', 'http://127.0.0.1:4455', '127.0.0.1:4455']) {
      const result = spawnSync(process.execPath, [SCRIPT_PATH, 'http://127.0.0.1:8791', value], {
        encoding: 'utf8',
        timeout: 5_000,
      })
      expect(result.status, value).toBe(2)
      expect(result.signal, value).toBeNull()
      expect(result.stderr, value).toContain('Invalid WebDriver port')
    }
  })
})
