import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const MODULE_PATH = path.resolve(process.cwd(), 'scripts/b1_preflight_http.py')
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef'
const TOKEN = 'test-token-secret'
const SETTINGS_PATH = `/accounts/${ACCOUNT_ID}/workers/scripts/lantern/settings`

interface ServerRequest {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
}

const PYTHON_PREAMBLE = `
import http.client
import importlib.util
import json
import sys
import urllib.error
import urllib.request

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("b1_preflight_http", ${JSON.stringify(MODULE_PATH)})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

redirect_handler_calls = []

def _instrument_redirect_handlers():
    def wrap(name, original):
        def probe(self, req, fp, code, msg, headers):
            redirect_handler_calls.append(name)
            return original(self, req, fp, code, msg, headers)
        return probe

    for status in (301, 302, 303, 307, 308):
        name = f"http_error_{status}"
        setattr(
            module._NoRedirectHandler,
            name,
            wrap(name, getattr(module._NoRedirectHandler, name)),
        )

_instrument_redirect_handlers()

class LocalResponse:
    def __init__(self, status, headers, body, url):
        self.status = status
        self.code = status
        self.msg = ""
        self.headers = headers
        self._body = body
        self._url = url

    def info(self):
        return self.headers

    def geturl(self):
        return self._url

    def read(self, amount=None):
        if amount is None:
            data = self._body
            self._body = b""
            return data
        data = self._body[:amount]
        self._body = self._body[amount:]
        return data

    def close(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *unused):
        self.close()
        return False

class LocalTransport(urllib.request.BaseHandler):
    handler_order = 1

    def __init__(self, port, final_url_override=None):
        self.port = port
        self.final_url_override = final_url_override
        self.requests = []

    def https_open(self, req):
        self.requests.append({
            "url": req.full_url,
            "method": req.get_method(),
            "authorization": req.get_header("Authorization"),
            "accept": req.get_header("Accept"),
        })
        headers = {key: value for key, value in req.header_items()}
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            connection.request(req.get_method(), req.selector, headers=headers)
            response = connection.getresponse()
            status = response.status
            response_headers = response.headers
            body = response.read()
        finally:
            connection.close()
        final_url = self.final_url_override if self.final_url_override is not None else req.full_url
        return LocalResponse(status, response_headers, body, final_url)
`

function runPython<T>(body: string, args: string[] = []): Promise<T> {
  return new Promise((resolve, reject) => {
    execFile(
      'python3',
      ['-c', `${PYTHON_PREAMBLE}\nargs = sys.argv[1:]\n${body}`, ...args],
      { encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`python failed (${error.code ?? 'unknown'}): ${stderr}`))
          return
        }
        try {
          resolve(JSON.parse(stdout.trim()) as T)
        } catch (parseError) {
          reject(new Error(`python returned invalid JSON: ${parseError}\n${stdout}`))
        }
      },
    )
  })
}

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  callback: (port: number, requests: ServerRequest[]) => Promise<void>,
) {
  const requests: ServerRequest[] = []
  const server = createServer((req, res) => {
    requests.push({
      method: req.method ?? '',
      url: req.url ?? '',
      headers: req.headers,
    })
    handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server did not expose a TCP port')
  try {
    await callback(address.port, requests)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

const jsonSuccess = (res: ServerResponse) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ success: true, result: { service: 'ok' }, result_info: { page: 1 } }))
}

describe('B1 preflight HTTP boundary', () => {
  it('sends allowed metadata requests as GET to the exact production API URL', async () => {
    await withServer((_req, res) => jsonSuccess(res), async (port, serverRequests) => {
      const output = await runPython<any>(`
transport = LocalTransport(int(args[0]))
opener = module.build_metadata_opener(transport)
check, result, info = module.fetch_metadata_json(
    args[1],
    ${JSON.stringify(TOKEN)},
    ${JSON.stringify(ACCOUNT_ID)},
    "",
    opener=opener,
)
print(json.dumps({
    "check": check,
    "result": result,
    "info": info,
    "transport_requests": transport.requests,
}))
`, [String(port), SETTINGS_PATH])

      expect(output.check).toEqual({ http_status: 200, ok: true })
      expect(output.result).toEqual({ service: 'ok' })
      expect(output.info).toEqual({ page: 1 })
      expect(output.transport_requests).toEqual([
        {
          url: `https://api.cloudflare.com/client/v4${SETTINGS_PATH}`,
          method: 'GET',
          authorization: `Bearer ${TOKEN}`,
          accept: 'application/json',
        },
      ])
      expect(serverRequests).toHaveLength(1)
      expect(serverRequests[0].method).toBe('GET')
      expect(serverRequests[0].url).toBe(`/client/v4${SETTINGS_PATH}`)
      expect(serverRequests[0].headers.authorization).toBe(`Bearer ${TOKEN}`)
    })
  })

  it.each([
    [301, 'redirect_rejected', 'http_error_301'],
    [302, 'redirect_rejected', 'http_error_302'],
    [303, 'redirect_rejected', 'http_error_303'],
    [307, 'redirect_rejected', 'http_error_307'],
    [308, 'redirect_rejected', 'http_error_308'],
    [304, 'unexpected_3xx', null],
  ] as const)('rejects %s responses without following to a second origin', async (status, expectedError, expectedHandler) => {
    await withServer((_req, res) => jsonSuccess(res), async (redirectPort, redirectRequests) => {
      await withServer((req, res) => {
        if (status === 304) {
          res.writeHead(304)
          res.end()
          return
        }
        res.writeHead(status, { location: `http://127.0.0.1:${redirectPort}/redirect-target` })
        res.end()
      }, async (port, firstRequests) => {
        const output = await runPython<any>(`
transport = LocalTransport(int(args[0]))
opener = module.build_metadata_opener(transport)
check, result, info = module.fetch_metadata_json(
    args[1],
    ${JSON.stringify(TOKEN)},
    ${JSON.stringify(ACCOUNT_ID)},
    "",
    opener=opener,
)
print(json.dumps({
    "check": check,
    "result": result,
    "info": info,
    "transport_requests": transport.requests,
    "redirect_handler_calls": redirect_handler_calls,
}))
`, [String(port), SETTINGS_PATH])

        expect(output.check).toEqual({ http_status: status, ok: false, error: expectedError })
        expect(output.redirect_handler_calls).toEqual(expectedHandler ? [expectedHandler] : [])
        expect(output.result).toBeNull()
        expect(output.info).toBeNull()
        expect(output.transport_requests).toHaveLength(1)
        expect(firstRequests).toHaveLength(1)
        expect(firstRequests[0].headers.authorization).toBe(`Bearer ${TOKEN}`)
        expect(redirectRequests).toEqual([])
      })
    })
  })

  it('rejects an unexpected final response host or path before trusting content', async () => {
    const unexpectedUrls = [
      `https://evil.example/client/v4${SETTINGS_PATH}`,
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/lantern/subdomain`,
    ]
    await withServer((_req, res) => jsonSuccess(res), async (port, serverRequests) => {
      for (const unexpectedUrl of unexpectedUrls) {
        const output = await runPython<any>(`
transport = LocalTransport(int(args[0]), args[2] or None)
opener = module.build_metadata_opener(transport)
check, result, info = module.fetch_metadata_json(
    args[1],
    ${JSON.stringify(TOKEN)},
    ${JSON.stringify(ACCOUNT_ID)},
    "",
    opener=opener,
)
print(json.dumps({
    "check": check,
    "result": result,
    "info": info,
}))
`, [String(port), SETTINGS_PATH, unexpectedUrl])

        expect(output.check, unexpectedUrl).toEqual({
          http_status: null,
          ok: false,
          error: 'response_url_rejected',
        })
        expect(output.result, unexpectedUrl).toBeNull()
        expect(output.info, unexpectedUrl).toBeNull()
      }
      expect(serverRequests).toHaveLength(unexpectedUrls.length)
    })
  })

  it('rejects paths outside the metadata allowlist before making any request', async () => {
    await withServer((_req, res) => jsonSuccess(res), async (port, serverRequests) => {
      const output = await runPython<any>(`
transport = LocalTransport(int(args[0]))
opener = module.build_metadata_opener(transport)
try:
    module.fetch_metadata_json(
        args[1],
        ${JSON.stringify(TOKEN)},
        ${JSON.stringify(ACCOUNT_ID)},
        "",
        opener=opener,
    )
    print(json.dumps({"unexpected_success": True}))
except ValueError as error:
    print(json.dumps({
        "error_type": type(error).__name__,
        "message": str(error),
        "transport_requests": transport.requests,
    }))
`, [String(port), `/accounts/${ACCOUNT_ID}/workers/scripts/lantern/secrets`])

      expect(output.error_type).toBe('ValueError')
      expect(output.message).toMatch(/outside the explicit metadata endpoint allowlist/)
      expect(output.transport_requests).toEqual([])
      expect(serverRequests).toEqual([])
    })
  })
})
