/**
 * Validate the optional SafariDriver TCP port passed to browser-csrf-check.
 *
 * Only a canonical decimal integer between 1 and 65535 is accepted. URL-like,
 * authority-like, signed, padded, or out-of-range values are rejected before
 * anything is spawned or requested.
 */
export function parseWebDriverPort(value = '4455') {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,4}$/.test(value)) return null
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return String(port)
}
