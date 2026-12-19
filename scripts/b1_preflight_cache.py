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
_MALFORMED = object()


def safe_cache_options(value):
    """Return validated cache options; malformed present metadata stays explicit."""
    if value is None:
        return None
    if not isinstance(value, dict):
        return {"_invalid": True}
    if "enabled" not in value or not isinstance(value.get("enabled"), bool):
        return {"_invalid": True}
    if "cross_version_cache" in value and not isinstance(value.get("cross_version_cache"), bool):
        return {"_invalid": True}
    options = {
        key: value[key] for key in DOCUMENTED_CACHE_KEYS
        if key in value
    }
    return options


def _iter_entrypoints(value):
    if value is None:
        return []
    if isinstance(value, dict):
        return [
            (name, item if item is not None else _MALFORMED)
            for name, item in value.items()
        ]
    if isinstance(value, list):
        return [
            (item.get("name") if isinstance(item, dict) else None,
             item if isinstance(item, dict) else _MALFORMED)
            for item in value
        ]
    # A scalar export container is malformed, not an empty entrypoint list.
    return [(None, _MALFORMED)]


def _entrypoint_override(item):
    if item is None:
        return None, False
    if not isinstance(item, dict):
        return None, True

    has_cache = "cache" in item
    has_cache_options = "cache_options" in item
    if has_cache and has_cache_options:
        # Cloudflare documents `cache` on an entrypoint export and
        # `cache_options` only at the Worker level. Some responses have exposed
        # both names; accept equivalent aliases but never guess when they
        # disagree.
        cache = safe_cache_options(item["cache"])
        cache_options = safe_cache_options(item["cache_options"])
        if cache is None or cache_options is None:
            return None, True
        if cache.get("_invalid") is True or cache_options.get("_invalid") is True:
            return None, True
        if cache["enabled"] != cache_options["enabled"]:
            return None, True
        if ("cross_version_cache" in cache and "cross_version_cache" in cache_options
                and cache["cross_version_cache"] != cache_options["cross_version_cache"]):
            return None, True
        return cache["enabled"], False

    cache_key = "cache" if has_cache else ("cache_options" if has_cache_options else None)
    if cache_key is None:
        return None, False
    cache = safe_cache_options(item[cache_key])
    if cache is None or cache.get("_invalid") is True:
        return None, True
    return cache["enabled"], False


def _global_cache_state(version_cache, settings_cache):
    for cache, source in ((version_cache, "version_global"), (settings_cache, "worker_settings")):
        if cache is None:
            continue
        if isinstance(cache, dict) and cache.get("_invalid") is True:
            return None, f"{source}_invalid"
        if isinstance(cache, dict) and isinstance(cache.get("enabled"), bool):
            return cache["enabled"], source
        return None, f"{source}_invalid"
    return None, "unverified"


def entrypoint_cache_record(name, item, global_enabled, global_source):
    override, override_invalid = _entrypoint_override(item)
    if override_invalid:
        effective, source = None, "entrypoint_override_invalid"
    elif override is not None:
        effective, source = override, "entrypoint_override"
    elif global_enabled is not None:
        effective, source = global_enabled, global_source
    else:
        effective, source = None, global_source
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


def summarize_version_cache(version_id, page_state, settings_cache=None):
    """Summarize one version from the metadata-only version list pages.

    Entrypoints inherit the sanitized Worker-settings cache metadata when the
    version itself does not set global cache options, matching the aggregate
    evaluator's precedence and fail-closed behavior.
    """
    state = page_state if isinstance(page_state, dict) else {}
    index = state.get("index") if isinstance(state.get("index"), dict) else {}
    item = index.get(version_id)
    if isinstance(item, dict):
        version_cache = safe_cache_options(item.get("cache_options"))
        settings_options = safe_cache_options(settings_cache)
        return {
            "status": "verified_from_metadata_list",
            "version_id": item.get("id", version_id),
            "number": item.get("number"),
            "created_on": item.get("created_on"),
            "cache_options": version_cache,
            "entrypoints": safe_entrypoints(item.get("exports"), version_cache, settings_options),
        }
    return {
        "status": "UNVERIFIED",
        "version_id": version_id,
        "reason": "not present in the retrieved metadata-only version list pages; no version detail or content endpoint was called",
        "list_complete": bool(state.get("complete")),
        "pages_inspected": state.get("pages_inspected", 0),
    }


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


def is_bindings_metadata_complete(settings_ok, bindings):
    """Return True only for a complete, well-formed Worker settings binding list."""
    if settings_ok is not True or not isinstance(bindings, list):
        return False
    for binding in bindings:
        if not isinstance(binding, dict):
            return False
        name = binding.get("name")
        binding_type = binding.get("type")
        if (not isinstance(name, str) or not name.strip()
                or not isinstance(binding_type, str) or not binding_type.strip()):
            return False
    return True


def complete_bindings_or_none(metadata_complete, bindings):
    """Expose bindings to verification only when metadata is complete."""
    if metadata_complete is True and isinstance(bindings, list):
        return bindings
    return None


def r2_custom_domain_metadata(result):
    """Return (sanitized items, complete) for R2 custom-domain metadata.

    A valid empty ``domains`` array is complete. Missing or malformed arrays,
    malformed entries, or entries without a non-empty domain string and a
    boolean ``enabled`` flag are incomplete.
    """
    if not isinstance(result, dict) or not isinstance(result.get("domains"), list):
        return [], False
    items = []
    complete = True
    for domain in result["domains"]:
        if not isinstance(domain, dict):
            complete = False
            continue
        name = domain.get("domain")
        enabled = domain.get("enabled")
        if not isinstance(name, str) or not name.strip() or not isinstance(enabled, bool):
            complete = False
            continue
        items.append({"domain": name, "enabled": enabled})
    return items, complete


def r2_public_access_status(managed_check, managed_result, custom_check, custom_result):
    """Fail closed unless both managed and custom-domain evidence is complete."""
    managed_ok = isinstance(managed_check, dict) and managed_check.get("ok") is True
    managed_enabled = (
        managed_result.get("enabled")
        if managed_ok
        and isinstance(managed_result, dict)
        and isinstance(managed_result.get("enabled"), bool)
        else None
    )
    custom_ok = isinstance(custom_check, dict) and custom_check.get("ok") is True
    custom_items, custom_complete = (
        r2_custom_domain_metadata(custom_result) if custom_ok else ([], False)
    )
    verified = managed_ok and managed_enabled is not None and custom_ok and custom_complete
    if verified:
        public_access = managed_enabled or any(item["enabled"] for item in custom_items)
        status = "public_access_enabled" if public_access else "no_public_access_enabled"
    else:
        status = "UNVERIFIED"
    return {
        "status": status,
        "verified": verified,
        "managed_enabled": managed_enabled,
        "custom_domains": custom_items,
        "custom_domains_complete": custom_complete,
    }


def production_write_flag_status(bindings, expected_name):
    # Inspect binding names and types only. Never read or return configured values.
    if not isinstance(bindings, list):
        return {"status": "UNVERIFIED", "binding_types": []}
    if any(
        not isinstance(binding, dict)
        or not isinstance(binding.get("name"), str)
        or not isinstance(binding.get("type"), str)
        for binding in bindings
    ):
        return {"status": "UNVERIFIED", "binding_types": []}
    matches = [binding for binding in bindings if binding["name"] == expected_name]
    if matches:
        return {
            "status": "present_in_worker_settings_metadata",
            "binding_types": sorted({binding["type"] for binding in matches}),
        }
    return {"status": "absent_from_worker_settings_metadata", "binding_types": []}
