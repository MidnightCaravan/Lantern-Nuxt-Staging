import { setResponseHeader } from 'h3'
import { createCsrfCookie } from '../../utils/lantern-auth'

export default defineEventHandler((event) => {
  // A cached token body would be replayed without its Set-Cookie, so the token
  // would stop matching the cookie the browser actually stores. Token endpoints
  // must never be reused from any cache.
  setResponseHeader(event, 'cache-control', 'no-store, no-cache, must-revalidate, private')
  setResponseHeader(event, 'pragma', 'no-cache')
  setResponseHeader(event, 'expires', '0')
  return { csrfToken: createCsrfCookie(event) }
})
