import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const MODULE_PATH = path.resolve(process.cwd(), 'scripts/b1_preflight_report_storage.py')
const SCRIPT_PATH = path.resolve(process.cwd(), 'scripts/b1-cloudflare-readonly-preflight.sh')
const temporaryDirectories: string[] = []

function makeTempDirectory(prefix: string): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  temporaryDirectories.push(directory)
  return directory
}

function runPython(body: string, args: string[] = []) {
  const code = `
import importlib.util, json, os, pathlib, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("b1_preflight_report_storage", ${JSON.stringify(MODULE_PATH)})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
args = sys.argv[1:]
${body}
`
  return spawnSync('python3', ['-c', code, ...args], { encoding: 'utf8' })
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('B1 preflight report storage safety', () => {
  it('rejects a symlinked .cache without creating anything outside the worktree', () => {
    const root = makeTempDirectory('lantern-preflight-root-')
    const outside = makeTempDirectory('lantern-preflight-outside-')
    symlinkSync(outside, path.join(root, '.cache'))

    const result = runPython(`
fd, relative = module.prepare_report_directory(args[0])
os.close(fd)
print(str(relative))
`, [root])

    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/symbolic links/i)
    expect(readdirSync(outside)).toEqual([])
    expect(existsSync(path.join(outside, 'b1-cloudflare-preflight'))).toBe(false)
    expect(lstatSync(path.join(root, '.cache')).isSymbolicLink()).toBe(true)
  })

  it('rejects a symlinked report directory without creating anything outside the worktree', () => {
    const root = makeTempDirectory('lantern-preflight-root-')
    const outside = makeTempDirectory('lantern-preflight-outside-')
    mkdirSync(path.join(root, '.cache'))
    symlinkSync(outside, path.join(root, '.cache', 'b1-cloudflare-preflight'))

    const result = runPython(`
fd, relative = module.prepare_report_directory(args[0])
os.close(fd)
`, [root])

    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/symbolic links/i)
    expect(readdirSync(outside)).toEqual([])
    expect(existsSync(path.join(outside, 'report-test.json'))).toBe(false)
  })

  it('rejects a symlinked repository root before creating report directories', () => {
    const realRoot = makeTempDirectory('lantern-preflight-real-root-')
    const linkParent = makeTempDirectory('lantern-preflight-link-parent-')
    const linkedRoot = path.join(linkParent, 'repo')
    symlinkSync(realRoot, linkedRoot)

    const result = runPython(`
fd, relative = module.prepare_report_directory(args[0])
os.close(fd)
`, [linkedRoot])

    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/repository root.*symbolic links/i)
    expect(existsSync(path.join(realRoot, '.cache'))).toBe(false)
  })

  it('creates the report directory normally with restrictive permissions and unique exclusive files', () => {
    const root = makeTempDirectory('lantern-preflight-root-')
    const result = runPython(`
fd, relative = module.prepare_report_directory(args[0])
try:
    first_fd, first_name = module.open_unique_report(fd, "report-20261219T000000Z")
    with os.fdopen(first_fd, "w", encoding="utf-8") as stream:
        stream.write("first report\\n")
    second_fd, second_name = module.open_unique_report(fd, "report-20261219T000000Z")
    os.close(second_fd)
    print(json.dumps({
        "relative": str(relative),
        "first": first_name,
        "second": second_name,
    }))
finally:
    os.close(fd)
`, [root])

    expect(result.status, result.stderr).toBe(0)
    const payload = JSON.parse(result.stdout) as { relative: string; first: string; second: string }
    expect(payload.relative).toBe(path.join('.cache', 'b1-cloudflare-preflight'))
    expect(payload.first).toBe('report-20261219T000000Z.json')
    expect(payload.second).toBe('report-20261219T000000Z-1.json')

    const cacheDirectory = path.join(root, '.cache')
    const reportDirectory = path.join(cacheDirectory, 'b1-cloudflare-preflight')
    const reportFile = path.join(reportDirectory, payload.first)
    expect(statSync(cacheDirectory).isDirectory()).toBe(true)
    expect(statSync(reportDirectory).isDirectory()).toBe(true)
    expect(statSync(cacheDirectory).mode & 0o777).toBe(0o700)
    expect(statSync(reportDirectory).mode & 0o777).toBe(0o700)
    expect(existsSync(reportFile)).toBe(true)
    expect(existsSync(path.join(reportDirectory, payload.second))).toBe(true)
    expect(statSync(reportFile).mode & 0o777).toBe(0o600)
    expect(readFileSync(reportFile, 'utf8')).toBe('first report\n')
  })

  it('tightens existing permissive .cache and report directories to mode 0700', () => {
    const root = makeTempDirectory('lantern-preflight-root-')
    const cacheDirectory = path.join(root, '.cache')
    const reportDirectory = path.join(cacheDirectory, 'b1-cloudflare-preflight')
    mkdirSync(cacheDirectory, { recursive: true, mode: 0o777 })
    mkdirSync(reportDirectory, { mode: 0o777 })
    chmodSync(cacheDirectory, 0o777)
    chmodSync(reportDirectory, 0o777)

    const result = runPython(`
fd, relative = module.prepare_report_directory(args[0])
os.close(fd)
print(str(relative))
`, [root])

    expect(result.status, result.stderr).toBe(0)
    expect(statSync(cacheDirectory).mode & 0o777).toBe(0o700)
    expect(statSync(reportDirectory).mode & 0o777).toBe(0o700)
  })

  it('closes all directory descriptors on success and on a post-open failure', () => {
    const root = makeTempDirectory('lantern-preflight-root-')
    const result = runPython(`
def fd_count():
    for path in ("/dev/fd", "/proc/self/fd"):
        try:
            return len(os.listdir(path))
        except OSError:
            pass
    raise RuntimeError("No descriptor directory is available")

before_success = fd_count()
fd, relative = module.prepare_report_directory(args[0])
os.close(fd)
after_success = fd_count()

original_verify = module._verify_real_path_in_worktree
def fail_report_verification(path, root_path, label):
    if label == "report directory":
        raise RuntimeError("simulated report-directory verification failure")
    return original_verify(path, root_path, label)

module._verify_real_path_in_worktree = fail_report_verification
try:
    module.prepare_report_directory(args[0])
except RuntimeError as error:
    if "simulated report-directory verification failure" not in str(error):
        raise
finally:
    module._verify_real_path_in_worktree = original_verify
after_failure = fd_count()

print(json.dumps({
    "success_before": before_success,
    "success_after": after_success,
    "failure_after": after_failure,
}))
`, [root])

    expect(result.status, result.stderr).toBe(0)
    const payload = JSON.parse(result.stdout) as {
      success_before: number
      success_after: number
      failure_after: number
    }
    expect(payload.success_after).toBe(payload.success_before)
    expect(payload.failure_after).toBe(payload.success_before)
  })

  it.each(['O_NOFOLLOW', 'O_DIRECTORY'])(
    'fails closed before creating anything when %s is unavailable',
    (flag) => {
      const root = makeTempDirectory('lantern-preflight-root-')
      const result = runPython(`
del os.${flag}
try:
    fd, relative = module.prepare_report_directory(args[0])
    os.close(fd)
    print("unexpected-success")
except RuntimeError as error:
    print("blocked:" + str(error))
`, [root])

      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain(`blocked:Secure report storage requires ${flag}.`)
      expect(existsSync(path.join(root, '.cache'))).toBe(false)
    },
  )

  it('wires the preflight script to the descriptor-based report storage', () => {
    const script = readFileSync(SCRIPT_PATH, 'utf8')
    expect(script).toContain('from b1_preflight_report_storage import')
    expect(script).toContain('OUT_DIR_FD, OUT_DIR = prepare_report_directory(ROOT)')
    expect(script).toContain('open_unique_report(OUT_DIR_FD, base_name)')
    expect(script).not.toContain('OUT_DIR.mkdir')
    expect(script).not.toContain('OUT_DIR.resolve()')
  })
})
