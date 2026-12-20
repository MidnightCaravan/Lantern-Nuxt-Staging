"""HTTP boundary for the read-only Cloudflare B1 preflight.

Every metadata request is GET-only and must match the explicit endpoint
allowlist below. Redirects are never followed, and the final response URL must
equal the exact production Cloudflare API URL before response content is
trusted. No helper in this module writes files, logs request data, or returns
raw response text in error results.
"""
import json
import re
import urllib.error
import urllib.parse
import urllib.request

PRODUCTION_BASE_URL = "https://api.cloudflare.com/client/v4"
PRODUCTION_HOST = "api.cloudflare.com"
PRODUCTION_BASE_PATH = "/client/v4"
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
REDIRECT_STATUS_CODES = (301, 302, 303, 307, 308)


class RedirectRejected(Exception):
    def __init__(self, status):
        super().__init__(f"redirect response {status} rejected")
        self.status = status


class ResponseUrlRejected(Exception):
    pass


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse every redirect before Location is resolved or credentials move."""

    def http_error_301(self, req, fp, code, msg, headers):
        raise RedirectRejected(code)

    http_error_302 = http_error_301
    http_error_303 = http_error_301
    http_error_307 = http_error_301
    http_error_308 = http_error_301

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise RedirectRejected(code)


def build_metadata_opener(*extra_handlers):
    """Build an opener that refuses redirects; extra handlers are test seams."""
    return urllib.request.build_opener(_NoRedirectHandler(), *extra_handlers)


def validate_metadata_path(path, account_id, zone_id=""):
    """Allow only exact metadata endpoints for the supplied account/zone IDs."""
    if not isinstance(account_id, str) or not re.fullmatch(r"[A-Fa-f0-9]{32}", account_id):
        raise ValueError("A 32-hex account ID is required")
    if zone_id and (not isinstance(zone_id, str) or not re.fullmatch(r"[A-Fa-f0-9]{32}", zone_id)):
        raise ValueError("A supplied zone ID must be 32 hexadecimal characters")
    if not isinstance(path, str):
        raise ValueError("Request path must be a string")
    allowed = (
        re.fullmatch(rf"/accounts/{re.escape(account_id)}/workers/scripts/(lantern|lantern-media)/(deployments\?per_page=100|settings|subdomain)", path)
        # Metadata-only version list. The per-version detail endpoint is
        # deliberately excluded: it requires Workers Content Read-Only and can
        # return module code. Pagination is bounded to 20 pages by the caller.
        or re.fullmatch(r"/accounts/" + re.escape(account_id) + r"/workers/workers/(lantern|lantern-media)/versions\?per_page=100(?:&page=[1-9][0-9]{0,2})?", path)
        or re.fullmatch(rf"/accounts/{re.escape(account_id)}/r2/buckets/lantern-media/domains/(managed|custom)", path)
        or (zone_id and re.fullmatch(rf"/zones/{re.escape(zone_id)}/workers/routes", path))
    )
    if not allowed:
        raise ValueError("Request path is outside the explicit metadata endpoint allowlist")
    return path


def validate_production_url(url):
    """Require the exact HTTPS production Cloudflare API origin and base path."""
    if not isinstance(url, str):
        raise ResponseUrlRejected("response URL is missing")
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or parsed.netloc != PRODUCTION_HOST:
        raise ResponseUrlRejected("URL is not the exact production Cloudflare API origin")
    if parsed.username is not None or parsed.password is not None or parsed.fragment:
        raise ResponseUrlRejected("URL contains unsupported authority or fragment data")
    if not parsed.path.startswith(PRODUCTION_BASE_PATH + "/"):
        raise ResponseUrlRejected("URL is outside the production API base path")
    return url


def build_metadata_request(path, token, account_id, zone_id=""):
    validate_metadata_path(path, account_id, zone_id)
    if not isinstance(token, str) or not token:
        raise ValueError("An API token is required")
    url = PRODUCTION_BASE_URL + path
    validate_production_url(url)
    return urllib.request.Request(
        url,
        headers={"Authorization": "Bearer " + token, "Accept": "application/json"},
        method="GET",
    )


def _validate_final_response_url(final_url, requested_url):
    validate_production_url(final_url)
    if final_url != requested_url:
        raise ResponseUrlRejected("response URL does not match the requested metadata URL")
    return final_url


def _status_error(status):
    if status in REDIRECT_STATUS_CODES:
        return "redirect_rejected"
    return "unexpected_3xx"


def fetch_metadata_json(path, token, account_id, zone_id="", opener=None):
    """Return (check, result, result_info); never log or persist the raw payload."""
    request = build_metadata_request(path, token, account_id, zone_id)
    active_opener = opener if opener is not None else build_metadata_opener()
    try:
        with active_opener.open(request, timeout=25) as response:
            final_url = response.geturl()
            _validate_final_response_url(final_url, request.full_url)
            status = response.status
            if 300 <= status < 400:
                return {"http_status": status, "ok": False, "error": _status_error(status)}, None, None
            if not 200 <= status < 300:
                return {"http_status": status, "ok": False, "error": "unexpected_status"}, None, None
            raw = response.read(MAX_RESPONSE_BYTES + 1)
        if len(raw) > MAX_RESPONSE_BYTES:
            return {"http_status": status, "ok": False, "error": "response_too_large"}, None, None
        data = json.loads(raw)
        if not isinstance(data, dict):
            return {"http_status": status, "ok": False, "error": "unexpected_response_shape"}, None, None
        if not data.get("success", False):
            codes = [e.get("code") for e in data.get("errors", []) if isinstance(e, dict) and isinstance(e.get("code"), int)]
            return {"http_status": status, "ok": False, "cloudflare_error_codes": codes[:10]}, None, None
        info = data.get("result_info")
        return {"http_status": status, "ok": True}, data.get("result"), info if isinstance(info, dict) else None
    except RedirectRejected as error:
        return {"http_status": error.status, "ok": False, "error": "redirect_rejected"}, None, None
    except ResponseUrlRejected:
        return {"http_status": None, "ok": False, "error": "response_url_rejected"}, None, None
    except urllib.error.HTTPError as error:
        try:
            _validate_final_response_url(error.geturl(), request.full_url)
        except ResponseUrlRejected:
            return {"http_status": None, "ok": False, "error": "response_url_rejected"}, None, None
        if 300 <= error.code < 400:
            return {"http_status": error.code, "ok": False, "error": _status_error(error.code)}, None, None
        # Never include response text: only status and numeric API codes are
        # retained, so no server-provided content can enter the report.
        codes = []
        try:
            body = json.loads(error.read(1024 * 1024))
            codes = [e.get("code") for e in body.get("errors", []) if isinstance(e, dict) and isinstance(e.get("code"), int)]
        except Exception:
            pass
        return {"http_status": error.code, "ok": False, "cloudflare_error_codes": codes[:10]}, None, None
    except Exception as error:
        return {"http_status": None, "ok": False, "error": type(error).__name__}, None, None
