"""Pure cache and binding evaluation for the B1 read-only preflight.

This module contains no network code. The preflight shell script imports these
helpers so the same logic can be exercised by tests without contacting
Cloudflare.

Rules:

* Cache status is evaluated across every active Worker version, not only the
  first one. A version whose metadata is unavailable makes the worker
  UNVERIFIED rather than silently disabled.
* Each entrypoint's effective cache state honours an explicit per-entrypoint
  override of the version-level (and then worker-settings) ``cache.enabled``
  value.
* A worker is reported as disabled only when every relevant active entrypoint
  is verified disabled. Any enabled entrypoint reports enabled; missing or
  ambiguous evidence reports UNVERIFIED.
* Binding checks require both the exact binding name and the expected
  database/bucket identifier. A wrong identifier is a mismatch, never a
  verified binding.
"""

DOCUMENTED_CACHE_KEYS = ("enabled", "cross_version_cache")


def safe_cache_options(value):
    """Return only documented, boolean-valued cache fields (or None)."""
    if not isinstance(value, dict):
        return None
    options = {
        key: value[key] for key in DOCUMENTED_CACHE_KEYS
        if isinstance(value.get(key), bool)
    }
    return options or None


def _iter_entrypoints(value):
    if isinstance(value, dict):
        return list(value.items())
    if isinstance(value, list):
        return [
            (item.get("name"), item)
            for item in value
            if isinstance(item, dict)
        ]
    return []


def _entrypoint_override(item):
    cache = None
    if isinstance(item, dict):
        cache = item.get("cache", item.get("cache_options"))
    if not isinstance(cache, dict):
        return None
    enabled = cache.get("enabled")
    return enabled if isinstance(enabled, bool) else None


def _global_cache_state(version_cache, settings_cache):
    for cache, source in ((version_cache, "version_global"), (settings_cache, "worker_settings")):
        if isinstance(cache, dict) and isinstance(cache.get("enabled"), bool):
            return cache["enabled"], source
    return None, "unverified"


def entrypoint_cache_record(name, item, global_enabled, global_source):
    override = _entrypoint_override(item)
    if override is not None:
        effective, source = override, "entrypoint_override"
    elif global_enabled is not None:
        effective, source = global_enabled, global_source
    else:
        effective, source = None, "unverified"
    if effective is False:
        status = "disabled"
    elif effective is True:
        status = "enabled"
    else:
        status = "UNVERIFIED"
    return {
        "entrypoint": name if isinstance(name, str) else None,
        "override_enabled": override,
        "inherited_enabled": global_enabled if override is None else None,
        "effective_enabled": effective,
        "source": source,
        "status": status,
    }


def safe_entrypoints(value, version_cache=None, settings_cache=None):
    """Per-entrypoint cache records with effective values resolved.

    An export without its own ``cache.enabled`` inherits the version-level
    value and then the worker-settings value. When a Worker exposes no
    entrypoint metadata at all, the default entrypoint is represented with a
    ``None`` name so the global value still applies.
    """
    global_enabled, global_source = _global_cache_state(version_cache, settings_cache)
    records = [
        entrypoint_cache_record(name, item, global_enabled, global_source)
        for name, item in _iter_entrypoints(value)
    ]
    if not records:
        records = [entrypoint_cache_record(None, None, global_enabled, global_source)]
    return records


def summarize_worker_cache(settings_cache, active_versions):
    """Summarize effective cache state across every active Worker version.

    ``active_versions`` is a list of dicts with ``version_id``, ``percentage``
    and ``metadata`` (the metadata-only version record, or None when the
    version was not present in the retrieved list pages).
    """
    settings_options = safe_cache_options(settings_cache)
    versions = []
    entrypoints = []
    unverified_versions = []

    for version in active_versions or []:
        version_id = version.get("version_id")
        percentage = version.get("percentage")
        metadata = version.get("metadata")
        if not isinstance(metadata, dict):
            unverified_versions.append(version_id)
            versions.append({
                "version_id": version_id,
                "percentage": percentage,
                "metadata_status": "UNVERIFIED",
                "cache_options": None,
                "entrypoints": [],
            })
            continue
        version_cache = safe_cache_options(metadata.get("cache_options"))
        version_entries = safe_entrypoints(metadata.get("exports"), version_cache, settings_options)
        for entry in version_entries:
            entrypoints.append({
                "version_id": version_id,
                "percentage": percentage,
                **entry,
            })
        versions.append({
            "version_id": version_id,
            "percentage": percentage,
            "metadata_status": "verified_from_metadata_list",
            "cache_options": version_cache,
            "entrypoints": version_entries,
        })

    any_enabled = any(entry["effective_enabled"] is True for entry in entrypoints)
    all_disabled = (
        bool(entrypoints)
        and not unverified_versions
        and all(entry["effective_enabled"] is False for entry in entrypoints)
    )

    if any_enabled:
        status = "enabled"
        reason = "at least one active entrypoint is verified cache-enabled"
    elif all_disabled:
        status = "disabled"
        reason = "every active entrypoint is verified cache-disabled"
    elif unverified_versions:
        status = "UNVERIFIED"
        reason = "cache metadata is unavailable for at least one active version"
    elif not entrypoints:
        status = "UNVERIFIED"
        reason = "no active version entrypoint metadata was available"
    else:
        status = "UNVERIFIED"
        reason = "at least one active entrypoint has no verified cache state"

    return {
        "status": status,
        "disabled_verified": status == "disabled",
        "settings_cache_options": settings_options,
        "active_versions": versions,
        "effective_entrypoints": entrypoints,
        "unverified_active_versions": unverified_versions,
        "reason": reason,
    }


def binding_status(bindings, binding_type, expected_name, expected_identifier_keys, expected_identifier):
    """Evaluate one expected binding against sanitized binding metadata.

    Returns ``verified`` only when the binding has the exact expected name and
    identifier. A binding carrying the expected name with a different
    identifier (or the expected identifier under a different name) is a
    ``mismatch``. A completely absent binding is ``absent``. Missing metadata
    is ``UNVERIFIED``.
    """
    if bindings is None:
        return {
            "status": "UNVERIFIED",
            "expected_binding": expected_name,
            "expected_identifier": expected_identifier,
            "named_bindings": [],
            "identifier_matches_other_name": False,
        }
    typed = [b for b in bindings if isinstance(b, dict) and b.get("type") == binding_type]
    named = [b for b in typed if b.get("name") == expected_name]

    def identifier_of(binding):
        for key in expected_identifier_keys:
            value = binding.get(key)
            if isinstance(value, str) and value:
                return value
        return None

    matched = [b for b in named if identifier_of(b) == expected_identifier]
    wrong_identifier = [b for b in named if identifier_of(b) != expected_identifier]
    other_name_match = [
        b for b in typed
        if b.get("name") != expected_name and identifier_of(b) == expected_identifier
    ]

    if wrong_identifier or other_name_match:
        status = "mismatch"
    elif matched:
        status = "verified"
    else:
        status = "absent"

    return {
        "status": status,
        "expected_binding": expected_name,
        "expected_identifier": expected_identifier,
        "named_bindings": named,
        "identifier_matches_other_name": bool(other_name_match),
    }


def summarize_binding_statuses(statuses):
    """Aggregate per-Worker binding statuses without upgrading a mismatch."""
    statuses = list(statuses)
    if not statuses:
        return "UNVERIFIED"
    if any(status == "mismatch" for status in statuses):
        return "mismatch"
    if all(status == "verified" for status in statuses):
        return "verified"
    if any(status == "UNVERIFIED" for status in statuses):
        return "UNVERIFIED"
    if any(status == "absent" for status in statuses):
        return "absent"
    return "UNVERIFIED"
