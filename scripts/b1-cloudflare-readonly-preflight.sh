#!/usr/bin/env bash
set -euo pipefail
umask 077

# Read-only Lantern B1 metadata preflight. Every Cloudflare request below is
# GET-only. Do not add a secret-value endpoint or any D1/R2 content request.
# Required scopes are listed in the generated report: Workers Metadata
# Read-Only scoped to the two named Workers; Workers R2 Storage Metadata Read
# scoped to lantern-media. Workers Routes Read is optional and is needed only
# when an owner-supplied zone ID is provided. A1 declares no zone/routes.
# D1 binding metadata is read only from Worker settings.
#
# Worker version inspection uses only the metadata-only version list endpoint.
# The per-version detail endpoint is not called: it requires Workers Content
# Read-Only and can return module code. Worker Cache metadata is read from
# cache_options and exports[].cache; absent fields stay UNVERIFIED. Cache state
# is evaluated across every active version and entrypoint, honoring explicit
# entrypoint overrides of the global cache.enabled setting; "disabled" is
# reported only when every active entrypoint is verified disabled. Binding
# verification requires the exact binding name plus expected database/bucket
# identifier and reports mismatches as mismatches.

if [[ "${1:-}" == "--help" || "$#" -lt 1 || "$#" -gt 2 ]]; then
  printf 'Usage: %s <account-id> [optional-zone-id]\n' "$0" >&2
  printf 'The API token is requested through a hidden terminal prompt.\n' >&2
  printf 'The zone ID is optional and is used only for an optional zone-route check.\n' >&2
  exit 2
fi

ACCOUNT_ID=$1
ZONE_ID=${2:-}
if [[ ! "$ACCOUNT_ID" =~ ^[A-Fa-f0-9]{32}$ || ( -n "$ZONE_ID" && ! "$ZONE_ID" =~ ^[A-Fa-f0-9]{32}$ ) ]]; then
  printf 'Account ID and any supplied zone ID must each be 32 hexadecimal characters.\n' >&2
  exit 2
fi

# Never inherit an unprompted token or enable tracing around this secret.
case "$-" in *x*) set +x ;; esac
unset CLOUDFLARE_API_TOKEN || true
if [[ ! -r /dev/tty ]]; then
  printf 'A terminal is required for the hidden token prompt.\n' >&2
  exit 2
fi
printf 'Cloudflare API token (hidden): ' >/dev/tty
IFS= read -r -s CLOUDFLARE_API_TOKEN </dev/tty || {
  printf '\nToken prompt cancelled.\n' >/dev/tty
  exit 2
}
printf '\n' >/dev/tty
if [[ -z "$CLOUDFLARE_API_TOKEN" || "$CLOUDFLARE_API_TOKEN" == *$'\n'* || "$CLOUDFLARE_API_TOKEN" == *$'\r'* ]]; then
  unset CLOUDFLARE_API_TOKEN
  printf 'A non-empty single-line API token is required.\n' >&2
  exit 2
fi
export CLOUDFLARE_API_TOKEN ACCOUNT_ID ZONE_ID
trap 'unset CLOUDFLARE_API_TOKEN' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"
python3 - <<'PY'
import datetime
import json
import os
import pathlib
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

ROOT = pathlib.Path.cwd().resolve()
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "scripts"))
from b1_preflight_cache import (  # noqa: E402
    binding_status,
    production_write_flag_status,
    safe_cache_options,
    safe_entrypoints,
    summarize_binding_statuses,
    summarize_worker_cache,
)
from b1_preflight_report_storage import (  # noqa: E402
    open_unique_report,
    prepare_report_directory,
)

ACCOUNT_ID = os.environ["ACCOUNT_ID"]
ZONE_ID = os.environ["ZONE_ID"]
TOKEN = os.environ["CLOUDFLARE_API_TOKEN"]
BASE = "https://api.cloudflare.com/client/v4"

def get(path):
    """Return (check, result, result_info); never log or persist the raw payload."""
    allowed = (
        re.fullmatch(rf"/accounts/{re.escape(ACCOUNT_ID)}/workers/scripts/(lantern|lantern-media)/(deployments\?per_page=100|settings|subdomain)", path)
        # Metadata-only version list. The per-version detail endpoint is
        # deliberately excluded: it requires Workers Content Read-Only and can
        # return module code. Pagination is bounded to 20 pages by the caller.
        or re.fullmatch(r"/accounts/" + re.escape(ACCOUNT_ID) + r"/workers/workers/(lantern|lantern-media)/versions\?per_page=100(?:&page=[1-9][0-9]{0,2})?", path)
        or re.fullmatch(rf"/accounts/{re.escape(ACCOUNT_ID)}/r2/buckets/lantern-media/domains/(managed|custom)", path)
        or (ZONE_ID and re.fullmatch(rf"/zones/{re.escape(ZONE_ID)}/workers/routes", path))
    )
    if not allowed:
        raise ValueError("Request path is outside the explicit metadata endpoint allowlist")
    request = urllib.request.Request(
        BASE + path,
        headers={"Authorization": "Bearer " + TOKEN, "Accept": "application/json"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(request, timeout=25) as response:
            status = response.status
            raw = response.read(4 * 1024 * 1024 + 1)
        if len(raw) > 4 * 1024 * 1024:
            return {"http_status": status, "ok": False, "error": "response_too_large"}, None, None
        data = json.loads(raw)
        if not isinstance(data, dict):
            return {"http_status": status, "ok": False, "error": "unexpected_response_shape"}, None, None
        if not data.get("success", False):
            codes = [e.get("code") for e in data.get("errors", []) if isinstance(e, dict) and isinstance(e.get("code"), int)]
            return {"http_status": status, "ok": False, "cloudflare_error_codes": codes[:10]}, None, None
        info = data.get("result_info")
        return {"http_status": status, "ok": True}, data.get("result"), info if isinstance(info, dict) else None
    except urllib.error.HTTPError as error:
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

def safe_binding(binding):
    if not isinstance(binding, dict):
        return {"type": "unknown"}
    # Explicit allowlist: in particular never copy `text`, `key_base64`, JWK,
    # credentials, or any unrecognized field from binding metadata.
    keys = ("name", "type", "database_id", "bucket_name", "service", "environment", "entrypoint", "namespace_id", "namespace", "class_name", "id")
    return {key: binding[key] for key in keys if isinstance(binding.get(key), (str, int, bool))}

def result_value(result, key, default=None):
    return result.get(key, default) if isinstance(result, dict) else default

VERSION_LIST_MAX_PAGES = 20

def fetch_version_index(worker_encoded):
    """Read the metadata-only version list and index it by version ID.

    Returns (pages, complete, index). `complete` is False when a page failed,
    the response shape was unexpected, or the bounded page limit was reached
    before the API reported the final page. No detail or content endpoint is
    called, so a version missing from the index stays UNVERIFIED rather than
    being declared absent.
    """
    pages = []
    index = {}
    complete = False
    total_pages = None
    for page in range(1, VERSION_LIST_MAX_PAGES + 1):
        path = f"/accounts/{ACCOUNT_ID}/workers/workers/{worker_encoded}/versions?per_page=100"
        if page > 1:
            path += f"&page={page}"
        check, result, info = get(path)
        pages.append({"page": page, **check})
        if not check["ok"]:
            break
        if isinstance(result, list):
            items = result
        elif isinstance(result, dict) and isinstance(result.get("versions"), list):
            items = result["versions"]
        else:
            break
        items = [item for item in items if isinstance(item, dict)]
        for item in items:
            version_id = item.get("id")
            if isinstance(version_id, str):
                index[version_id] = item
        if isinstance(info, dict) and isinstance(info.get("total_pages"), int):
            total_pages = info["total_pages"]
            if page >= total_pages:
                complete = True
                break
        elif len(items) < 100:
            complete = True
            break
    else:
        complete = False
    if isinstance(total_pages, int) and total_pages > VERSION_LIST_MAX_PAGES:
        complete = False
    return pages, complete, index

def version_summary(version_id, page_state):
    item = page_state["index"].get(version_id) if isinstance(page_state.get("index"), dict) else None
    if isinstance(item, dict):
        version_cache = safe_cache_options(item.get("cache_options"))
        return {
            "status": "verified_from_metadata_list",
            "version_id": item.get("id", version_id),
            "number": item.get("number"),
            "created_on": item.get("created_on"),
            "cache_options": version_cache,
            "entrypoints": safe_entrypoints(item.get("exports"), version_cache),
        }
    return {
        "status": "UNVERIFIED",
        "version_id": version_id,
        "reason": "not present in the retrieved metadata-only version list pages; no version detail or content endpoint was called",
        "list_complete": bool(page_state.get("complete")),
        "pages_inspected": page_state.get("pages_inspected", 0),
    }

report = {
    "schema": "lantern-b1-cloudflare-readonly-preflight/v1",
    "generated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "account_id_requested": ACCOUNT_ID,
    "account_identity": "selected_by_owner_supplied_account_id; no account API request is made",
    "zone_id_requested": ZONE_ID or None,
    "request_policy": {"http_methods": ["GET"], "production_rows_accessed": False, "r2_objects_accessed": False, "secret_values_requested_or_written": False},
    "required_permissions": [
        {"scope": "Workers: lantern and lantern-media", "role": "Workers Metadata Read-Only", "purpose": "deployments, Worker settings, and the metadata-only version list; no version detail or content endpoint is called"},
        {"scope": "R2 bucket: lantern-media", "role": "Workers R2 Storage Metadata Read", "purpose": "managed r2.dev and custom-domain access settings only; no object endpoint is called"},
    ],
    "checks": {},
    "worker_custom_domains": {"status": "UNVERIFIED", "reason": "account-level Worker domain enumeration is excluded to preserve per-Worker metadata scope"},
    "secret_presence": {"name": "LANTERN_NUXT_SESSION_SECRET", "status": "not_checked"},
    "secrets_endpoints": "neither list nor individual secret endpoints are in the allowlist",
}

# D1/R2 binding names and identifiers are obtained through selected Worker
# settings metadata only. The only direct R2 calls below inspect public-access
# configuration; no bucket object/content endpoint is called.
r2_base = "/accounts/" + ACCOUNT_ID + "/r2/buckets/lantern-media/domains/"
r2_managed_check, r2_managed_result, _ = get(r2_base + "managed")
r2_custom_check, r2_custom_result, _ = get(r2_base + "custom")
managed_enabled = r2_managed_result.get("enabled") if isinstance(r2_managed_result, dict) and isinstance(r2_managed_result.get("enabled"), bool) else None
custom_domains = r2_custom_result.get("domains", []) if isinstance(r2_custom_result, dict) and isinstance(r2_custom_result.get("domains"), list) else []
safe_custom_domains = [
    {key: domain[key] for key in ("domain", "enabled") if isinstance(domain.get(key), (str, bool))}
    for domain in custom_domains if isinstance(domain, dict)
]
custom_flags = [domain.get("enabled") for domain in safe_custom_domains if isinstance(domain.get("enabled"), bool)]
r2_privacy_verified = r2_managed_check["ok"] and r2_custom_check["ok"] and managed_enabled is not None and len(safe_custom_domains) == len(custom_domains) and len(custom_flags) == len(safe_custom_domains)
report["checks"]["production_r2_public_access"] = {
    "managed_r2_dev": {**r2_managed_check, "enabled": managed_enabled, "domain": r2_managed_result.get("domain") if isinstance(r2_managed_result, dict) and isinstance(r2_managed_result.get("domain"), str) else None},
    "custom_domains": {**r2_custom_check, "items": safe_custom_domains},
    "status": "no_public_access_enabled" if r2_privacy_verified and not managed_enabled and not any(custom_flags) else ("public_access_enabled" if r2_privacy_verified else "UNVERIFIED"),
    "object_requests_performed": False,
}

def list_result(result, key):
    if isinstance(result, list):
        return result
    if isinstance(result, dict) and isinstance(result.get(key), list):
        return result[key]
    return []

worker_names = ("lantern", "lantern-media")
cache_summaries = {}

for worker_name in worker_names:
    encoded = urllib.parse.quote(worker_name, safe="")
    base = f"/accounts/{ACCOUNT_ID}/workers/scripts/{encoded}"
    deployment_check, deployment_result, _ = get(base + "/deployments?per_page=100")
    deployments = list_result(deployment_result, "deployments")
    deployments = [d for d in deployments if isinstance(d, dict)]
    deployments.sort(key=lambda d: str(d.get("created_on", "")), reverse=True)
    deployment_summaries = []
    version_ids = []
    for index, deployment in enumerate(deployments[:8]):
        versions = deployment.get("versions", []) if isinstance(deployment.get("versions"), list) else []
        safe_versions = []
        for version in versions:
            if not isinstance(version, dict):
                continue
            version_id = version.get("version_id")
            if isinstance(version_id, str):
                version_ids.append(version_id)
            safe_versions.append({key: version.get(key) for key in ("version_id", "percentage") if isinstance(version.get(key), (str, int, float))})
        deployment_summaries.append({
            "deployment_id": deployment.get("id"),
            "created_on": deployment.get("created_on"),
            "current_by_latest_timestamp": index == 0,
            "rollback_candidate": index > 0,
            "versions": safe_versions,
        })
    # Retrieve only the metadata-only version list, never script content or a
    # per-version detail payload. Active and previous deployment versions are
    # resolved against that list; a miss stays UNVERIFIED.
    version_pages, version_list_complete, version_index = fetch_version_index(encoded)
    version_page_state = {
        "index": version_index,
        "complete": version_list_complete,
        "pages_inspected": len(version_pages),
    }
    version_details = [version_summary(version_id, version_page_state) for version_id in dict.fromkeys(version_ids)]
    if worker_name == "lantern":
        historic_rollback_id = "93be1fa1-8ac2-49c7-adf3-2682b3be8365"
        rollback_summary = version_summary(historic_rollback_id, version_page_state)
        report["checks"]["historic_rollback_version"] = {
            **rollback_summary,
            "note": "historical runbook target; existence does not establish current approval",
        }
    settings_check, settings_result, _ = get(base + "/settings")
    settings_bindings = result_value(settings_result, "bindings", None)
    safe_settings_bindings = [safe_binding(b) for b in settings_bindings if isinstance(b, dict)] if isinstance(settings_bindings, list) else None
    bindings_metadata_complete = (
        settings_check["ok"]
        and isinstance(settings_bindings, list)
        and len(safe_settings_bindings or []) == len(settings_bindings)
        and all(
            isinstance(binding.get("name"), str) and isinstance(binding.get("type"), str)
            for binding in (safe_settings_bindings or [])
        )
    )
    safe_cache_options_value = safe_cache_options(result_value(settings_result, "cache_options"))
    subdomain_check, subdomain_result, _ = get(base + "/subdomain")
    subdomain = {key: subdomain_result.get(key) for key in ("enabled", "previews_enabled") if isinstance(subdomain_result, dict) and isinstance(subdomain_result.get(key), bool)}
    deployment_items = deployment_summaries
    active_deployment = next((d for d in deployment_items if d.get("current_by_latest_timestamp")), None)
    active_version_ids = []
    active_versions = []
    if active_deployment:
        for active_version in active_deployment.get("versions", []):
            if not isinstance(active_version, dict):
                continue
            active_version_id = active_version.get("version_id")
            percentage = active_version.get("percentage")
            if not isinstance(active_version_id, str) or not active_version_id:
                continue
            if isinstance(percentage, (int, float)) and percentage <= 0:
                continue
            if active_version_id in active_version_ids:
                continue
            active_version_ids.append(active_version_id)
            metadata = version_index.get(active_version_id)
            active_versions.append({
                "version_id": active_version_id,
                "percentage": percentage,
                "metadata": metadata if isinstance(metadata, dict) else None,
            })
    cache_summary = summarize_worker_cache(safe_cache_options_value, active_versions)
    cache_summaries[worker_name] = cache_summary
    if worker_name == "lantern":
        if settings_check["ok"] and isinstance(safe_settings_bindings, list):
            media_bindings = [b for b in safe_settings_bindings if b.get("name") == "LANTERN_MEDIA_ORIGIN" and b.get("type") == "service"]
            report["checks"]["lantern_media_service_binding"] = {
                "binding_name": "LANTERN_MEDIA_ORIGIN",
                "expected_service": "lantern-media",
                "observed_services": [b.get("service") for b in media_bindings if isinstance(b.get("service"), str)],
                "status": "confirmed_in_worker_settings" if any(b.get("service") == "lantern-media" for b in media_bindings) else ("mismatch" if media_bindings else "absent"),
            }
        else:
            report["checks"]["lantern_media_service_binding"] = {
                "binding_name": "LANTERN_MEDIA_ORIGIN",
                "expected_service": "lantern-media",
                "status": "UNVERIFIED",
            }
        d1_bindings = [b for b in (safe_settings_bindings or []) if b.get("type") == "d1"]
        expected_d1_id = "bf50e1be-81d7-4cd1-b082-8aa03a784860"
        d1_result = binding_status(
            safe_settings_bindings if settings_check["ok"] else None,
            "d1",
            "lantern_db",
            ("database_id", "id"),
            expected_d1_id,
        )
        report["checks"]["production_d1_binding_metadata"] = {
            "expected_binding": "lantern_db",
            "expected_database_id": expected_d1_id,
            "status": d1_result["status"],
            "bindings": d1_bindings,
            "matches_release_config": d1_result["status"] == "verified",
            "identifier_matches_other_name": d1_result["identifier_matches_other_name"],
            "d1_api_called": False,
            "row_queries_performed": False,
        }
    report["checks"]["worker_" + worker_name.replace("-", "_")] = {
        "worker_identity": {"name": worker_name, "present": settings_check["ok"]},
        "deployments": {**deployment_check, "items": deployment_summaries},
        "versions": version_details,
        "version_list": {
            "pages_inspected": len(version_pages),
            "complete": version_list_complete,
            "retrieved_versions": len(version_index),
            "pages": version_pages,
            "endpoint": "metadata-only version list; no per-version detail or content request",
        },
        "active_version_ids": active_version_ids,
        "active_versions": cache_summary["active_versions"],
        "active_entrypoints": cache_summary["effective_entrypoints"],
        "settings": {
            **settings_check,
            "bindings": safe_settings_bindings,
            "bindings_metadata_complete": bindings_metadata_complete,
            "cache_options": safe_cache_options_value,
        },
        "workers_dev_and_preview_urls": {**subdomain_check, **subdomain},
    }

# Record the bucket bindings strictly from Worker settings metadata.
report["checks"]["production_r2_binding_metadata"] = {
    "status": "UNVERIFIED",
    "workers": {},
    "object_requests_performed": False,
}
for worker_name in worker_names:
    worker_check = report["checks"].get("worker_" + worker_name.replace("-", "_"), {})
    settings = worker_check.get("settings", {})
    bindings = settings.get("bindings") if settings.get("ok") and isinstance(settings.get("bindings"), list) else None
    r2_bindings = [b for b in bindings if b.get("type") == "r2_bucket"] if isinstance(bindings, list) else None
    r2_result = binding_status(
        bindings,
        "r2_bucket",
        "lantern_media",
        ("bucket_name",),
        "lantern-media",
    )
    report["checks"]["production_r2_binding_metadata"]["workers"][worker_name] = {
        "status": r2_result["status"],
        "expected_binding": "lantern_media",
        "expected_bucket": "lantern-media",
        "bindings": r2_bindings,
        "matches_release_config": r2_result["status"] == "verified",
        "identifier_matches_other_name": r2_result["identifier_matches_other_name"],
    }
report["checks"]["production_r2_binding_metadata"]["status"] = summarize_binding_statuses(
    item["status"] for item in report["checks"]["production_r2_binding_metadata"]["workers"].values()
)

# Production mutations are enabled only by an exact server-side binding. Check
# only whether its name appears in ordinary Worker settings metadata; never
# request, copy, log, or persist the configured value.
lantern_check = report["checks"].get("worker_lantern", {})
lantern_settings = lantern_check.get("settings", {})
write_flag_bindings = (
    lantern_settings.get("bindings")
    if lantern_settings.get("ok") and lantern_settings.get("bindings_metadata_complete") is True
    else None
)
report["checks"]["production_write_flag"] = {
    "worker": "lantern",
    "expected_binding_name": "LANTERN_ENABLE_PRODUCTION_WRITES",
    **production_write_flag_status(write_flag_bindings, "LANTERN_ENABLE_PRODUCTION_WRITES"),
    "configured_value_requested": False,
}

# Determine secret presence only from ordinary Worker settings binding
# metadata, reduced through the explicit name/type allowlist. If metadata does
# not expose the name safely, preserve UNVERIFIED. Secret endpoints are never
# called.
lantern = report["checks"].get("worker_lantern", {})
lantern_settings = lantern.get("settings", {})
settings_bindings = lantern_settings.get("bindings")
if (lantern_settings.get("ok")
        and lantern_settings.get("bindings_metadata_complete") is True
        and isinstance(settings_bindings, list)):
    secret_bindings = [b for b in settings_bindings if b.get("type") in ("secret_text", "secret_key")]
    secret_names = [b.get("name") for b in secret_bindings if isinstance(b.get("name"), str)]
    report["secret_presence"] = {
        "name": "LANTERN_NUXT_SESSION_SECRET",
        "status": "present_in_worker_settings_metadata" if "LANTERN_NUXT_SESSION_SECRET" in secret_names else "UNVERIFIED",
        "metadata_supported": True,
        "secret_values_requested_or_written": False,
    }
else:
    report["secret_presence"] = {"name": "LANTERN_NUXT_SESSION_SECRET", "status": "UNVERIFIED", "metadata_supported": False, "secret_values_requested_or_written": False}

if ZONE_ID:
    report["required_permissions"].append({
        "scope": "Workers routes for owner-supplied zone",
        "role": "Workers Routes Read",
        "purpose": "list route metadata for that one known zone only",
    })
    routes_check, routes_result, _ = get("/zones/" + ZONE_ID + "/workers/routes")
    routes = list_result(routes_result, "routes")
    report["checks"]["worker_routes_for_supplied_zone"] = {
        **routes_check,
        "optional": True,
        "zone_id": ZONE_ID,
        "coverage": "only_the_owner_supplied_zone_was_checked; other_account_zones_are_UNVERIFIED",
        "matching_routes_status": "verified_for_supplied_zone" if routes_check["ok"] else "UNVERIFIED",
        "matching_routes": [
            {key: route.get(key) for key in ("id", "pattern", "script") if isinstance(route.get(key), str)}
            for route in routes if isinstance(route, dict) and route.get("script") in worker_names
        ],
    }
else:
    report["checks"]["worker_routes_for_supplied_zone"] = {
        "status": "not_applicable",
        "optional": True,
        "zone_id": None,
        "coverage": "no zone ID supplied; release templates use workers.dev and declare no routes or custom domains; no zone route request was made",
        "matching_routes_status": "not_checked_no_zone_supplied",
        "matching_routes": [],
        "reason": "optional check; the release template relies on workers.dev with workers_dev enabled and no routes/custom domains",
    }

# Report ingress and Workers Cache evidence without broadening the endpoint
# allowlist. Values are included only when the existing metadata response
# exposes documented boolean fields; absent fields remain UNVERIFIED.
report["checks"]["worker_custom_domains"] = {
    "status": "UNVERIFIED",
    "workers": {name: "UNVERIFIED" for name in worker_names},
    "reason": "no account-wide custom-domain enumeration endpoint is in the read-only allowlist",
}
for worker_name in worker_names:
    worker_key = "worker_" + worker_name.replace("-", "_")
    worker_check = report["checks"].get(worker_key, {})
    subdomain_data = worker_check.get("workers_dev_and_preview_urls", {})
    worker_enabled = subdomain_data.get("enabled") if isinstance(subdomain_data.get("enabled"), bool) else None
    previews_enabled = subdomain_data.get("previews_enabled") if isinstance(subdomain_data.get("previews_enabled"), bool) else None
    settings_result_data = worker_check.get("settings", {})
    settings_result_data = settings_result_data if isinstance(settings_result_data, dict) else {}
    cache_data = settings_result_data.get("cache_options")
    cache_enabled = cache_data.get("enabled") if isinstance(cache_data, dict) and isinstance(cache_data.get("enabled"), bool) else None
    cross_version = cache_data.get("cross_version_cache") if isinstance(cache_data, dict) and isinstance(cache_data.get("cross_version_cache"), bool) else None
    cache_summary = cache_summaries.get(worker_name, summarize_worker_cache(cache_data, []))
    report["checks"][worker_key]["ingress_status"] = {
        "workers_dev": "enabled" if worker_enabled is True else ("disabled" if worker_enabled is False else "UNVERIFIED"),
        "preview_urls": "enabled" if previews_enabled is True else ("disabled" if previews_enabled is False else "UNVERIFIED"),
        "version_urls": "enabled" if previews_enabled is True else ("disabled" if previews_enabled is False else "UNVERIFIED"),
        "deployment_urls": "UNVERIFIED",
        "evidence": "Worker subdomain metadata only; deployment URL reachability is not enumerated by the allowlisted endpoints",
    }
    report["checks"][worker_key]["workers_cache"] = {
        "status": cache_summary["status"],
        "disabled_verified": cache_summary["disabled_verified"],
        "settings_cache_options": {"enabled": cache_enabled, "cross_version_cache": cross_version},
        "active_versions": cache_summary["active_versions"],
        "entrypoints": cache_summary["effective_entrypoints"],
        "effective_enabled": True if cache_summary["status"] == "enabled" else (False if cache_summary["status"] == "disabled" else None),
        "reason": cache_summary["reason"],
    }

stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
base_name = f"report-{stamp}"
OUT_DIR_FD, OUT_DIR = prepare_report_directory(ROOT)
report_fd = None
try:
    report_fd, name = open_unique_report(OUT_DIR_FD, base_name)
    stream = os.fdopen(report_fd, "w", encoding="utf-8")
    report_fd = None
    with stream:
        json.dump(report, stream, indent=2, sort_keys=True)
        stream.write("\n")
finally:
    try:
        if report_fd is not None:
            os.close(report_fd)
    finally:
        os.close(OUT_DIR_FD)

target = OUT_DIR / name
print("Sanitized Cloudflare read-only preflight report written:")
print(str(target))
print("No raw API response or secret value was written.")
PY
unset CLOUDFLARE_API_TOKEN
