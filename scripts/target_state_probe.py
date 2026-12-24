#!/usr/bin/env python3
"""Emit one bounded read-only CE Decky state snapshot for target correlation.

The probe reads only plugin-owned config/profile/session/launch/table records,
an allowlisted process marker used by the managed CE installer, and, through
the plugin's own `local_library`, the Steam manifests and shortcut store that
say whether a profile's game is on this device.  It never calls a
mutation RPC, never prints launch-option contents, and never emits installer
operation markers or environment values.  The exact DECKY_USER_HOME and
DECKY_PLUGIN_SETTINGS_DIR come from ``--home`` and ``--settings-dir``, or else
from the resolver ``target_plugin_install.py authority`` uses, which asks the
authenticated live backend through its read-only status call first and the
verified install record after it. ``target_decky_env_probe.py`` reports the same
paths from procfs and is the fallback, not the first route: SteamOS may deny a
same-user sibling process the environment bytes it needs.
"""
from __future__ import annotations

import argparse
from dataclasses import replace
import json
import logging
from pathlib import Path
import os
import stat
import sys
import time

if __package__:
    from . import host_platform
    from .target_game_launch import not_here_reason, starts_the_game
else:
    import host_platform
    from target_game_launch import not_here_reason, starts_the_game

ROOT = Path(__file__).resolve().parents[1]
MODULE_ROOT = ROOT / "py_modules"
if str(MODULE_ROOT) not in sys.path:
    sys.path.insert(0, str(MODULE_ROOT))

from ce_decky.ce_launch import CELaunchSupervisor, observe_running_app_ids  # noqa: E402
from ce_decky.config import ConfigStore  # noqa: E402
from ce_decky.game_run_holds import GameRunHolds  # noqa: E402
from ce_decky.profiles import GameProfile, ProfileStore  # noqa: E402
from ce_decky.ct_inspector import inspect_table  # noqa: E402
from ce_decky.session_protocol import SessionStore, effective_startup_plan, startup_left_on  # noqa: E402
from ce_decky.steam_library import local_library, shortcut_program  # noqa: E402
from ce_decky.table_blocklist import TableBlocklist  # noqa: E402
from ce_decky.table_compatibility import (  # noqa: E402
    BACKUP_NAME as COMPATIBILITY_BACKUP,
    SCHEMA as COMPATIBILITY_SCHEMA,
    TableCompatibility,
)
from ce_decky.table_store import TableStore  # noqa: E402

# A device holds a handful of profiles, and this is a diagnostic rather than an
# export. The cap keeps one unusual state store from filling a report.
MAX_REPORTED_PROFILES = 32

# How long a cached provider listing page stays fresh. It mirrors
# `FEARLESS_INDEX_MAX_AGE_SECONDS` in `py_modules/ce_decky/catalog.py` and is
# repeated rather than imported because that module pulls in the HTML and XML
# parsers, which a probe running under the system interpreter has no reason to
# need. `tests/test_target_state_probe_providers.py` holds the two equal.
PROVIDER_PAGE_FRESHNESS_SECONDS = 24 * 60 * 60
# How long a page may go unread however the index is anchored, mirroring
# `FEARLESS_FULL_SWEEP_SECONDS` there, and held equal by the same test.
PROVIDER_PAGE_SWEEP_SECONDS = 7 * 24 * 60 * 60
# One cache file contributes this much of itself to the report: the index is
# hundreds of kilobytes and the question is its shape, never its contents.
MAX_PROVIDER_CACHE_BYTES = 64 * 1024 * 1024
# The Search marker's own file. It mirrors `FEARLESS_SEARCH_MARKER_NAME` in
# `py_modules/ce_decky/catalog.py`, and is repeated here for the same reason the
# freshness window above is; `tests/test_target_state_probe_providers.py` holds
# the two equal.
SEARCH_MARKER_NAME = "fearless-search.json"
# All the marker file is allowed to be before this refuses to read it. It holds
# one timestamp; anything larger is not the file this understands, and a probe
# reads bounded amounts or nothing.
MAX_SEARCH_MARKER_BYTES = 4096

MAX_ENVIRON_BYTES = 256 * 1024
MAX_SCANNED_PROCESSES = 32768
HEARTBEAT_TTL_MS = 3000
FUTURE_SKEW_MS = 5000


def _age_hours(epoch: float | None, now: float) -> float | None:
    if epoch is None:
        return None
    return round(max(0.0, now - epoch) / 3600, 1)


def _searched_moment(value: object, now: float) -> tuple[float | None, bool]:
    """One recorded Search moment, under the exact rule the plugin loads by.

    Returns the usable moment and whether one was there and was refused. The
    plugin refuses a marker that is not a finite number, is not positive, or is
    further into the future than a page stays fresh, and reads it as never
    searched; a probe that accepted what the plugin refuses would report the
    background pass armed while the live backend has it disarmed, which is the
    one moment this report exists for. `NaN` and `Infinity` are refused by the
    same comparison, and `json` parses both.
    """
    if value is None:
        return None, False
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None, True
    moment = float(value)
    if not 0 < moment <= now + PROVIDER_PAGE_FRESHNESS_SECONDS:
        return None, True
    return moment, False


def _search_marker_moment(cache_root: Path, now: float) -> tuple[float | None, bool]:
    """What the Search marker's own small file says, if it holds anything usable.

    The plugin records that Search was used in two places: inside the listing
    index, where an ordinary write carries it for free, and in this file, which
    a search writes as it happens and which the unload prologue can write when a
    crawl worker holds the index. The plugin reads the newer of the two, so a
    report that read only the index would answer a question about the background
    pass with a moment the plugin itself no longer believes.
    """
    path = cache_root / SEARCH_MARKER_NAME
    try:
        if path.stat().st_size > MAX_SEARCH_MARKER_BYTES:
            return None, False
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, False
    if not isinstance(raw, dict) or raw.get("schema") != 1:
        return None, False
    return _searched_moment(raw.get("searched"), now)


def _fearless_index_summary(
    path: Path, now: float, searched_marker: tuple[float | None, bool] = (None, False),
) -> dict[str, object]:
    """What the FearLess listing index holds, without holding any of it.

    The numbers a provider question actually turns on: how much of the listing
    is indexed, how old the oldest and newest page of it are, how many are due a
    refresh, and whether Search has been used recently enough for the background
    pass to be armed at all. Reading them by hand meant a `python3 -` over this
    file every time, which is the shape the tracked-helper rule exists to
    remove - and a figure read that way is not a figure this project may record.

    `searched_marker` is the same moment out of the marker's own file, with
    whether that file held one the plugin refuses; the newer of the two usable
    moments is the one the plugin acts on.
    """
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("FearLess index cache is not an object")
    pages = raw.get("pages")
    fetched = raw.get("fetched")
    pages = pages if isinstance(pages, dict) else {}
    fetched = fetched if isinstance(fetched, dict) else {}
    stamps = [float(value) for value in fetched.values() if isinstance(value, (int, float)) and not isinstance(value, bool)]
    total_pages = raw.get("total_pages")
    total_pages = total_pages if isinstance(total_pages, int) and not isinstance(total_pages, bool) else None
    searched, index_rejected = _searched_moment(raw.get("searched"), now)
    marker, marker_rejected = searched_marker
    if marker is not None:
        searched = marker if searched is None else max(searched, marker)
    # Due means the same thing it means to the crawl: never read, read longer
    # ago than the weekly sweep allows, or read longer ago than a page stays
    # fresh while no read of the front has anchored the index within that day.
    # A page with no timestamp is due by definition.
    cutoff = now - PROVIDER_PAGE_FRESHNESS_SECONDS
    anchored = raw.get("anchored")
    anchored = (isinstance(anchored, (int, float)) and not isinstance(anchored, bool)
                and cutoff < float(anchored) <= now + PROVIDER_PAGE_FRESHNESS_SECONDS
                and isinstance(raw.get("head_activity"), (int, float)))
    floor = now - PROVIDER_PAGE_SWEEP_SECONDS if anchored else cutoff
    dated = sum(1 for value in stamps if value > floor)
    indexed = len(pages)
    return {
        "indexed_pages": indexed,
        "total_pages": total_pages,
        "topics": raw.get("total_topics") if isinstance(raw.get("total_topics"), int) else None,
        "page_step": raw.get("page_step") if isinstance(raw.get("page_step"), int) else None,
        "oldest_page_age_h": _age_hours(min(stamps), now) if stamps else None,
        "newest_page_age_h": _age_hours(max(stamps), now) if stamps else None,
        # Everything the crawl still owes: the pages it has never read plus the
        # ones that have aged out of it.
        "pages_due": None if total_pages is None else max(0, total_pages - dated),
        "freshness_window_s": PROVIDER_PAGE_FRESHNESS_SECONDS,
        "anchored": anchored,
        "searched_age_h": _age_hours(searched, now),
        # A moment the plugin refuses is not the same answer as no moment at
        # all: it is a cache this device cannot act on, and after a clock
        # correction it is the thing a report is being read to find.
        "searched_rejected": index_rejected or marker_rejected,
        # The background pass is armed by Search and goes quiet on its own; a
        # scheduler that is running and one that is running and armed look
        # identical from outside the plugin.
        "background_pass_armed": (
            searched is not None and now - searched <= PROVIDER_PAGE_FRESHNESS_SECONDS
        ),
    }


def _provider_caches(cache_root: Path, now: float) -> dict[str, object]:
    """Every provider cache this device holds, by shape rather than by content.

    The rest are one document each - a sitemap, a game list, a repository index
    - so size and age is the whole of what a report needs from them. The
    FearLess listing is the one with structure worth reporting, because the
    background crawl's whole behaviour is a function of it.
    """
    report: dict[str, object] = {"cache_root": str(cache_root), "files": {}}
    files: dict[str, object] = report["files"]  # type: ignore[assignment]
    for name in (
        "fearless-index.json",
        SEARCH_MARKER_NAME,
        "playground-sitemap.json",
        "thecheatscript-sitemap.json",
        "vgtimes-games.json",
        "github-repository-index.json",
        "provider-results.json",
        "providers.json",
    ):
        path = cache_root / name
        try:
            stats = path.stat()
        except OSError:
            files[name] = {"present": False}
            continue
        entry: dict[str, object] = {
            "present": True,
            "bytes": stats.st_size,
            "age_h": _age_hours(stats.st_mtime, now),
        }
        if name == "fearless-index.json" and stats.st_size <= MAX_PROVIDER_CACHE_BYTES:
            try:
                entry["listing"] = _fearless_index_summary(path, now, _search_marker_moment(cache_root, now))
            except (OSError, ValueError, TypeError) as exc:
                entry["listing_error"] = str(exc)[:256]
        files[name] = entry
    return report


def _directory(raw: Path, label: str) -> Path:
    raw = raw.expanduser()
    if raw.is_symlink():
        raise ValueError(f"{label} must not be a symlink")
    path = raw.resolve(strict=True)
    if not path.is_dir():
        raise ValueError(f"{label} must be a directory")
    return path


def _profile_summary(profile: GameProfile | None) -> dict[str, object] | None:
    if profile is None:
        return None
    return {
        "app_id": profile.app_id,
        "name": profile.name,
        "is_shortcut": profile.is_shortcut,
        "table_sha256": profile.table_sha256,
        "previous_table_sha256": profile.previous_table_sha256,
        "target_process": profile.target_process,
        "execution_consent_sha256": profile.execution_consent_sha256,
        "autoload_enabled": profile.autoload_enabled,
        "table_library_count": len(profile.table_library),
        "table_history_count": len(profile.table_history),
        "startup_count": len(profile.startup),
        "remembered_count": len(profile.remembered),
        "pinned_count": len(profile.pinned),
    }


def _profile_detail(profile: GameProfile | None) -> dict[str, object] | None:
    """One game's summary, plus what it remembers and pins record by record.

    Counts answer nothing when the question is which cheats the next Auto-load
    replays: that is each remembered record's own state and value, and reading
    them meant opening `profiles.json` by hand. Only for the one `--appid`, so
    the per-profile list stays a summary.
    """
    summary = _profile_summary(profile)
    if profile is None or summary is None:
        return summary
    summary["remembered"] = [
        {"record_id": item.record_id, "active": item.active, "value": item.value}
        for item in profile.remembered
    ]
    summary["pinned"] = list(profile.pinned)
    # What Configure cheats stored as typed, which Auto-load writes over what
    # was read back, and the explicit startup list: the rest of the selection a
    # restore has to put back exactly.
    summary["configured_values"] = [
        {"record_id": item.record_id, "value": item.value} for item in profile.configured_values
    ]
    summary["startup"] = [
        {"record_id": item.record_id, "active": item.active, "value": item.value} for item in profile.startup
    ]
    return summary


def _with_device_presence(summary: dict[str, object] | None, library: dict[str, object], home: Path) -> None:
    """Say whether this device holds the profile's game, which a profile never does.

    A profile outlives the game it was made for, so a list of them is not a list
    of what can be started here. `on_device` is the plugin's own `local_library`
    answer, None where the game is not listed and that answer was read only in
    part. A shortcut also says what it
    `starts`, because one that starts a store front's launcher is on the device
    whether or not the game behind it is, and `starts_the_game` when that is the
    profile's own target process, which is the test `target_game_launch.py`
    starts one by.
    """
    if summary is None:
        return
    app_id = summary["app_id"]
    if summary["is_shortcut"]:
        known = not library["shortcuts_reason"]
        present = app_id in library["shortcut_app_ids"]
        summary["starts"] = shortcut_program(home, app_id) if present else None
        summary["starts_the_game"] = starts_the_game(summary["starts"], summary["target_process"])
    else:
        known = not library["reason"]
        present = app_id in library["steam_app_ids"] and app_id not in library["unstartable_app_ids"]
    summary["on_device"] = True if present else (False if known else None)


def _table_evidence(state_root: Path, tables_root: Path) -> tuple[dict[str, object], dict[str, str]]:
    """Which tables are held, which worked, and which are marked not working.

    `worked` follows the rule the backend's own compatibility snapshot applies
    first: a positive record stands while it was not invalidated and no failure
    has been recorded against those bytes since, which is what the failure
    epochs say. The backend then also compares the game's build with the one the
    table worked on and may ask for a retest; that comparison is not repeated
    here, so each record carries the version it worked on instead.
    """
    errors: dict[str, str] = {}
    try:
        held = {str(item["sha256"]): str(item["filename"]) for item in TableStore(tables_root).list_tables()}
    except (OSError, ValueError, KeyError) as exc:
        held, errors["tables"] = None, str(exc)[:512]
    blocklist = TableBlocklist(state_root / "blocked_tables.json")
    try:
        not_working = {entry.sha256: entry.cause for entry in blocklist.list_blocked() if entry.sha256}
    except (OSError, ValueError) as exc:
        not_working, errors["blocked_tables"] = None, str(exc)[:512]
    try:
        floor, epochs = blocklist.failure_epochs()
    except (OSError, ValueError) as exc:
        floor, epochs = None, {}
        errors.setdefault("blocked_tables", str(exc)[:512])
    snapshot = TableCompatibility(state_root / "table_compatibility.json").snapshot()
    if snapshot["reason"] or floor is None:
        worked = None
        if snapshot["reason"]:
            errors["table_compatibility"] = snapshot["reason"]
    else:
        worked = {
            (row["app_id"], row["table_sha256"]): {
                "last_working_at": row["last_working_at"],
                "target_process": row["target_process"],
                "pe_version": row["pe_version"],
                "steam_build_id": row["steam_build_id"],
                "comparison": row["comparison"],
                "executable_sha256": row["executable_sha256"],
            }
            for row in snapshot["entries"]
            if not row["invalidated"] and row["failure_epoch"] == epochs.get(row["table_sha256"], floor)
        }
    return {"held": held, "not_working": not_working, "worked": worked}, errors


def _with_tables(summary: dict[str, object] | None, profile: GameProfile | None,
                 evidence: dict[str, object], *, detail: bool) -> None:
    """Count, or with `detail` list, what this game's own table library holds."""
    if summary is None or profile is None:
        return
    held, not_working, worked = evidence["held"], evidence["not_working"], evidence["worked"]
    library = list(profile.table_library)
    summary["tables_held"] = None if held is None else sum(digest in held for digest in library)
    summary["tables_worked"] = None if worked is None else sum((profile.app_id, digest) in worked for digest in library)
    summary["tables_not_working"] = None if not_working is None else sum(digest in not_working for digest in library)
    if detail:
        summary["tables"] = [
            {
                "sha256": digest,
                "filename": None if held is None else held.get(digest),
                "held": None if held is None else digest in held,
                "worked": None if worked is None else worked.get((profile.app_id, digest)),
                "not_working": None if not_working is None else not_working.get(digest),
            }
            for digest in library
        ]


MAX_REPORTED_ACTIONS = 512
MAX_ACTION_LABEL = 96


def _selected_table(profile: GameProfile | None, tables_root: Path) -> dict[str, object]:
    """Where the selected table's file is, through the store's own verified read.

    The store is content-addressed, so the path is derivable, but deriving it
    by hand meant walking the managed tree to find the layout first. Given only
    once the bytes match their digest, which is the read every execution path
    makes, so a path printed here is the file Cheat Engine would load.
    """
    if profile is None or not profile.table_sha256:
        return {"table_sha256": None, "path": None, "error": "no table is selected for this AppID"}
    digest = profile.table_sha256
    try:
        return {"table_sha256": digest, "path": str(TableStore(tables_root).verified_blob(digest)), "error": None}
    except (OSError, ValueError) as exc:
        return {"table_sha256": digest, "path": None, "error": str(exc)[:512]}


def _startup_plan(profile: GameProfile | None, tables_root: Path) -> dict[str, object]:
    """The exact actions Auto-load would carry for this game, record by record.

    Built by the production planner from the profile and the stored table, so
    it is the plan rather than a description of one: which scripts it starts,
    which values it writes, which switches it holds off and which defaults it
    has to leave on. Asked as if Auto-load were on, which is what
    `validate_effective_startup_plan` asks too, and the answer says whether it
    is. Read only: the table is read from the content store and parsed, and
    nothing is written or recorded about it.
    """
    if profile is None or not profile.table_sha256:
        reason = "no CE Decky profile for this AppID could be read" if profile is None else "no table is selected"
        return {"table_sha256": None, "actions": [], "action_count": 0, "left_on": [], "error": reason}
    digest = profile.table_sha256
    try:
        inspection = inspect_table(TableStore(tables_root).verified_blob(digest), digest)
        planned = replace(profile, autoload_enabled=True)
        actions = effective_startup_plan(planned, inspection)
        left_on = list(startup_left_on(planned, inspection))
    except (OSError, ValueError) as exc:
        return {"table_sha256": digest, "actions": [], "action_count": 0, "left_on": [], "error": str(exc)[:512]}
    labels = {
        control.id: " › ".join(control.path)[:MAX_ACTION_LABEL]
        for control in inspection.controls if control.id is not None
    }
    return {
        "table_sha256": digest,
        "autoload_enabled": profile.autoload_enabled,
        "action_count": len(actions),
        "actions": [
            {
                "record_id": action.record_id,
                "kind": action.kind,
                "value": action.value,
                "proof": action.proof,
                "label": labels.get(action.record_id),
            }
            for action in actions[:MAX_REPORTED_ACTIONS]
        ],
        "left_on": [{"record_id": record_id, "label": labels.get(record_id)} for record_id in left_on],
        "error": None,
    }


def _read_environ(path: Path) -> bytes | None:
    try:
        info = path.stat(follow_symlinks=False)
    except OSError:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_ENVIRON_BYTES:
        return None
    try:
        payload = path.read_bytes()
    except OSError:
        return None
    return payload if len(payload) <= MAX_ENVIRON_BYTES else None


def _managed_installer_processes(proc_root: Path) -> list[dict[str, int]]:
    marker = b"CE_DECKY_MANAGED_INSTALLER="
    rows: list[dict[str, int]] = []
    try:
        entries = [entry for entry in proc_root.iterdir() if entry.name.isdigit()]
    except OSError as exc:
        raise ValueError(f"cannot enumerate process table: {exc}") from exc
    if len(entries) > MAX_SCANNED_PROCESSES:
        raise ValueError("process table exceeds target probe scan bound")
    for entry in sorted(entries, key=lambda item: int(item.name)):
        payload = _read_environ(entry / "environ")
        if not payload or not any(part.startswith(marker) for part in payload.split(b"\0")):
            continue
        pid = int(entry.name)
        pgid = 0
        try:
            pgid = os.getpgid(pid) if proc_root == Path("/proc") else pid
        except OSError:
            pgid = 0
        rows.append({"pid": pid, "pgid": pgid})
    return rows


def _runtime_snapshot(
    store: SessionStore,
    profile: GameProfile | None,
    config_sha: str | None,
    app_id: int,
    launch_observation: dict[str, object] | None = None,
) -> dict[str, object]:
    try:
        prepared = store.load_current(app_id)
    except ValueError as exc:
        return {"state": "invalid", "error": str(exc)[:512]}
    if prepared is None:
        return {"state": "absent", "prepared": None, "status": None, "identity_current": False, "connected": False}
    try:
        descriptor = store.validated_descriptor(prepared)
        status, status_mtime_ns = store.read_status_observation(prepared)
        next_generation = store.next_generation(prepared)
    except ValueError as exc:
        return {
            "state": "invalid",
            "prepared": prepared.as_dict(),
            "error": str(exc)[:512],
            "identity_current": False,
            "connected": False,
        }

    identity_current = bool(
        profile
        and profile.table_sha256 == prepared.table_sha256
        and profile.execution_consent_sha256 == prepared.table_sha256
        and profile.target_process == descriptor.target_process
        and config_sha == prepared.ce_sha256
        and prepared.is_shortcut is not None
        and profile.is_shortcut == prepared.is_shortcut
    )
    age_ms: int | None = None
    fresh = False
    clock_skew = False
    if status is not None and status_mtime_ns is not None:
        delta_ms = int((time.time() - status_mtime_ns / 1_000_000_000) * 1000)
        if delta_ms < -FUTURE_SKEW_MS:
            age_ms = 0
            clock_skew = True
        else:
            age_ms = max(0, delta_ms)
            fresh = age_ms <= HEARTBEAT_TTL_MS
    status_public = None
    if status is not None:
        status_public = {
            "session_id": status.session_id,
            "app_id": status.app_id,
            "ce_sha256": status.ce_sha256,
            "table_sha256": status.table_sha256,
            "descriptor_sha256": status.descriptor_sha256,
            "attached": status.attached,
            "target_process": status.target_process,
            "opened_process_id": status.opened_process_id,
            "address_list_count": status.address_list_count,
            "table_load_state": status.table_load_state,
            "table_load_error": status.table_load_error,
            "result_count": len(status.results),
            "processes": [[pid, name] for pid, name in status.processes],
        }
    launch_state = str((launch_observation or {}).get("state") or "unknown")
    launch_record = (launch_observation or {}).get("record")
    launch_session_id = launch_record.get("session_id") if isinstance(launch_record, dict) else None
    owned_launch_proven_gone = launch_state == "gone_or_reused" and launch_session_id == prepared.session_id
    terminal_reason = "owned_bridge_process_gone" if owned_launch_proven_gone else None
    return {
        "state": "current" if identity_current else "stale",
        "prepared": prepared.as_dict(),
        "status": status_public,
        "next_generation": next_generation,
        "status_age_ms": age_ms,
        "status_fresh": fresh,
        "status_clock_skew": clock_skew,
        "identity_current": identity_current,
        "owned_launch_state": launch_state,
        "terminal_reason": terminal_reason,
        "connected": bool(
            status is not None
            and fresh
            and not clock_skew
            and identity_current
            and not owned_launch_proven_gone
        ),
    }


def probe(
    home: Path, settings_dir: Path, app_id: int | None, proc_root: Path = Path("/proc"), *, startup_plan: bool = False,
) -> dict[str, object]:
    home = _directory(home, "DECKY_USER_HOME")
    settings_dir = _directory(settings_dir, "DECKY_PLUGIN_SETTINGS_DIR")
    proc_root = _directory(proc_root, "proc root")
    managed_root = home / ".cheat-engine-decky"
    state_root = managed_root / "state"
    ce_root = managed_root / "ce"

    config_error: str | None = None
    try:
        config = ConfigStore(settings_dir / "config.json").load()
        config_public: dict[str, object] = {
            "configured": bool(config.imported_ce_executable),
            "executable": config.imported_ce_executable,
            "root": config.imported_ce_root,
            "sha256": config.imported_ce_sha256,
        }
    except (OSError, ValueError) as exc:
        config = None
        config_error = str(exc)[:512]
        config_public = {"configured": False, "executable": None, "root": None, "sha256": None}

    # This walks the process table, and `_managed_installer_processes` below
    # walks it again. Collapsing the two into one traversal was considered and
    # rejected, with the measurement rather than an impression: on this device,
    # 345 processes, the second sweep costs 3.9 ms against the first one's 13.2,
    # so one hand-run diagnostic saves about four milliseconds. What it would
    # cost is the point of the field. `observe_running_app_ids` is the
    # production observer, so this reports the AppIDs the plugin itself sees; a
    # merged traversal written here would report the ones this helper sees, and
    # a diagnostic that quietly answers a different question from the code it
    # describes is worth much more than four milliseconds. The skew between the
    # two sections is the same few milliseconds, and they are independent facts
    # in a read-only snapshot, so nothing a reader concludes turns on it.
    running_error: str | None = None
    try:
        observation = observe_running_app_ids(proc_root=proc_root)
        running_app_ids = list(observation.app_ids) if observation.available else []
        if not observation.available:
            running_error = observation.reason or "the process table could not be read"
    except (OSError, ValueError) as exc:
        running_app_ids = []
        running_error = str(exc)[:512]

    def _bounded_profiles(items: list[GameProfile], running: list[int]) -> list[dict[str, object]]:
        """The bound, with the running games inside it rather than sorted out of it.

        Profiles come back sorted by name, and the cap took the first of them.
        So on a device with more profiles than the cap this could report an
        AppID as running and omit that AppID's profile, purely because its name
        sorts late, which is precisely the second call this field exists to
        remove. The running games go first, the rest fill what is left in the
        ordinary order, and nothing is reported twice.
        """
        wanted = set(running)
        ordered = [item for item in items if item.app_id in wanted]
        ordered += [item for item in items if item.app_id not in wanted]
        return [_profile_summary(item) for item in ordered[:MAX_REPORTED_PROFILES]]

    profile_store = ProfileStore(state_root / "profiles.json")
    profile_error: str | None = None
    try:
        profiles = profile_store.list_profiles()
    except (OSError, ValueError) as exc:
        profiles = []
        profile_error = str(exc)[:512]

    # An unreadable profile store reports nothing rather than an empty list that
    # would read as a device with no profiles; `profile_state_error` says why.
    reported_profiles = _bounded_profiles(profiles, running_app_ids) if profile_error is None else []
    library = local_library(home)
    table_evidence, table_evidence_errors = _table_evidence(state_root, managed_root / "tables")
    by_app_id = {item.app_id: item for item in profiles}
    for summary in reported_profiles:
        _with_device_presence(summary, library, home)
        _with_tables(summary, by_app_id.get(summary["app_id"]), table_evidence, detail=False)

    session_store = SessionStore(state_root, home)
    try:
        inventory = session_store.inventory()
        session_inventory_error: str | None = None
    except (OSError, ValueError) as exc:
        inventory = {"apps": [], "total_sessions": 0, "errors": []}
        session_inventory_error = str(exc)[:512]

    # Which games a stop holds, as the file has them. The backend's own view is
    # this plus any hold it could not save, which only its capability answer
    # carries; `run_holds_error` is a file the backend refuses every start on.
    try:
        run_holds = [
            {
                "app_id": held_app,
                "kind": kind,
                "since": hold.since,
                "age_minutes": round((time.time() - hold.since) / 60, 1),
                "unsettled": hold.unsettled,
                "targets": list(hold.targets) if hold.targets is not None else None,
                "processes": None if hold.identities is None else len(hold.identities),
            }
            for held_app, kinds in sorted(GameRunHolds(state_root / "game_run_holds.json").load().items())
            for kind, hold in sorted(kinds.items())
        ]
        run_holds_error: str | None = None
    except (OSError, ValueError) as exc:
        run_holds = []
        run_holds_error = str(exc)[:512]

    try:
        installer_processes = _managed_installer_processes(proc_root)
        installer_process_error: str | None = None
    except ValueError as exc:
        installer_processes = []
        installer_process_error = str(exc)[:512]

    try:
        provider_caches = _provider_caches(managed_root / "cache", time.time())
        provider_cache_error: str | None = None
    except OSError as exc:
        provider_caches = {"cache_root": str(managed_root / "cache"), "files": {}}
        provider_cache_error = str(exc)[:512]

    report: dict[str, object] = {
        "schema": 1,
        "mode": "read_only_target_state",
        "user_home": str(home),
        "settings_dir": str(settings_dir),
        "managed_root": str(managed_root),
        "config": config_public,
        "config_error": config_error,
        "profile_count": len(profiles),
        # What each profile actually selects, not just how many there are. A
        # count answers nothing a setup question asks: which table a game is
        # configured with, whether its execution consent is bound to that exact
        # table, and what process it attaches to. Bounded, and the same summary
        # `--appid` already produced for one of them.
        "profiles": reported_profiles,
        "profiles_reported": len(reported_profiles),
        "profile_state_error": profile_error,
        # Which AppIDs are running right now, so this report can be reached
        # without already knowing the answer to the question it is asked to
        # correlate. Without it the only route from "a game is running" to
        # "which profile it uses" was an ad-hoc snippet against the production
        # module, which is how the AppID for a measurement was found twice.
        "running_app_ids": running_app_ids,
        "running_app_ids_error": running_error,
        "session_inventory": inventory,
        "session_inventory_error": session_inventory_error,
        "run_holds": run_holds,
        "run_holds_error": run_holds_error,
        "managed_installer_processes": installer_processes,
        "managed_installer_process_error": installer_process_error,
        # What the provider caches hold, which is the other half of "why did
        # search answer that": how much of the FearLess listing is indexed, how
        # stale it is, how much it still owes, and whether its background pass
        # is armed at all.
        "provider_caches": provider_caches,
        "provider_cache_error": provider_cache_error,
        # Per store, which of the three the table counts above could not read;
        # a count from a store that failed is None rather than 0.
        "table_evidence_errors": table_evidence_errors,
        "privacy": "launch-option values and installer environment markers are never emitted",
    }

    if startup_plan and app_id is None:
        # Every game's at once, by AppID, which is what a change to the planner
        # or the inspector is checked against before it reaches this device.
        report["startup_plans"] = {
            str(profile.app_id): _startup_plan(profile, managed_root / "tables") for profile in profiles
        } if profile_error is None else {}

    if app_id is not None:
        if isinstance(app_id, bool) or app_id < 1 or app_id > 0xFFFFFFFF:
            raise ValueError("AppID must be between 1 and 4294967295")
        profile = next((item for item in profiles if item.app_id == app_id), None) if profile_error is None else None
        report["app_id"] = app_id
        report["profile"] = _profile_detail(profile)
        _with_device_presence(report["profile"], library, home)
        _with_tables(report["profile"], profile, table_evidence, detail=True)
        report["selected_table"] = _selected_table(profile, managed_root / "tables")
        if startup_plan:
            report["startup_plan"] = _startup_plan(profile, managed_root / "tables")
        launch = CELaunchSupervisor(home, ce_root, state_root, logging.getLogger("target-state-probe"))
        launch_observation = launch.inspect_owned_launch_record(app_id, proc_root=proc_root)
        report["owned_ce_launch"] = launch_observation
        report["runtime"] = _runtime_snapshot(
            session_store,
            profile,
            config.imported_ce_sha256 if config is not None else None,
            app_id,
            launch_observation,
        )
    return report


def compatibility_migration(home: Path, evidence: Path) -> dict[str, object]:
    """Preview, and afterwards confirm, the rewrite of the positive record.

    A version that changes the shape of `state/table_compatibility.json`
    rewrites it once when it loads. Run this before that version is installed
    and it reads the file as it is - nothing on the device is written - and
    keeps, under `evidence`, the exact bytes (`original.json`) and the shape
    the new reader makes of them (`expected.json`), which is exactly what the
    new writer will put there. Run it again with the same directory after the
    install and it reports whether the file now holds exactly that and whether
    the kept backup is byte for byte the original. `evidence` belongs under
    ignored `build/incidents/`; it holds device paths.
    """
    state_root = _directory(home, "DECKY_USER_HOME") / ".cheat-engine-decky" / "state"
    path = state_root / "table_compatibility.json"
    original_path, expected_path = evidence / "original.json", evidence / "expected.json"
    on_disk = path.read_bytes() if path.is_file() else None
    try:
        on_disk_schema = json.loads(on_disk).get("schema") if on_disk is not None else None
    except (ValueError, AttributeError):
        on_disk_schema = None
    report: dict[str, object] = {"store": str(path), "present": on_disk is not None, "schema_on_disk": on_disk_schema,
                                 "schema_this_version_writes": COMPATIBILITY_SCHEMA}
    snapshot = TableCompatibility(path).snapshot()
    report["rows_read"] = len(snapshot["entries"])
    report["reason"] = snapshot["reason"]
    if not expected_path.exists():
        if on_disk is None:
            report["phase"] = "nothing to migrate"
            return report
        evidence.mkdir(parents=True, exist_ok=True)
        # The first reading is the reference, and a later run never replaces it.
        if not original_path.exists():
            original_path.write_bytes(on_disk)
        if snapshot["reason"]:
            # Nothing to expect: the new version leaves it as it is and copies
            # it aside, and `original.json` is that copy's reference.
            report["phase"] = "unreadable"
            report["evidence"] = str(evidence)
            return report
        expected_path.write_text(json.dumps({"schema": COMPATIBILITY_SCHEMA, "entries": snapshot["entries"]},
                                            indent=2, sort_keys=True), encoding="utf-8")
        report["phase"] = "previewed"
        report["evidence"] = str(evidence)
        return report
    expected = json.loads(expected_path.read_text(encoding="utf-8"))
    report["phase"] = "verified"
    report["matches_preview"] = on_disk is not None and json.loads(on_disk) == expected
    backup = state_root / COMPATIBILITY_BACKUP
    report["backup_present"] = backup.is_file()
    report["backup_is_original"] = backup.is_file() and backup.read_bytes() == original_path.read_bytes()
    return report


def _device_check_row(
    profile: GameProfile, home: Path, tables_root: Path, evidence: dict[str, object], running: list[int] | None,
) -> dict[str, object]:
    """One game as a candidate for a device check: what it offers, and what is against it.

    `against` is empty only for a game a check can be run on as it stands: it is
    here and `target_game_launch.py launch` would start it, and the table it has
    selected is held, authorized, has worked and is not marked otherwise. A
    question whose store could not be read counts against it, since a check
    that turns out to be impossible costs the maintainer a game start.
    """
    digest = profile.table_sha256
    held, not_working, worked = evidence["held"], evidence["not_working"], evidence["worked"]
    record = worked.get((profile.app_id, digest)) if worked is not None and digest else None
    against: list[str] = []
    absent = not_here_reason(
        profile.app_id, shortcut=profile.is_shortcut, user_home=home, through_launcher=False,
        target_process=profile.target_process,
    )
    if absent:
        against.append(absent)
    if not profile.target_process:
        against.append("no target process is known for it")
    if not digest:
        against.append("no table is selected")
    else:
        if held is None:
            against.append("whether its table is held is unknown: the table store could not be read")
        elif digest not in held:
            against.append("its selected table is not in the table store")
        if profile.execution_consent_sha256 != digest:
            against.append("its selected table is not authorized to run")
        if not_working is None:
            against.append("whether its table is marked not working is unknown: that record could not be read")
        elif digest in not_working:
            against.append("its selected table is marked not working")
        elif worked is None:
            against.append("whether its table worked is unknown: that record could not be read")
        elif record is None:
            another = any((profile.app_id, other) in worked for other in profile.table_library)
            against.append("its selected table has no record of working here"
                           + (", though another of its tables has" if another else ""))
    row: dict[str, object] = {
        "app_id": profile.app_id,
        "name": profile.name,
        "is_shortcut": profile.is_shortcut,
        "target_process": profile.target_process,
        "running": None if running is None else profile.app_id in running,
        "autoload_enabled": profile.autoload_enabled,
        "against": against,
    }
    if profile.is_shortcut:
        row["starts"] = shortcut_program(home, profile.app_id)
    if against:
        return row
    # What Auto-load would replay is what a check of a start, a switch or a
    # value has to work with, so it is counted by kind from the planner's plan.
    plan = _startup_plan(profile, tables_root)
    actions = plan["actions"]
    row["table"] = held[digest]
    row["table_sha256"] = digest
    row["last_working_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(record["last_working_at"]))
    row["replays"] = {
        "switched_on": sum(item["kind"] == "active" and item["value"] == "1" for item in actions),
        "switched_off": sum(item["kind"] == "active" and item["value"] == "0" for item in actions),
        "values": sum(item["kind"] == "value" for item in actions),
    } if plan["error"] is None else None
    row["replays_error"] = plan["error"]
    return row


def device_check(home: Path, proc_root: Path = Path("/proc")) -> dict[str, object]:
    """Which games on this device a live check can be run on, and why the rest cannot.

    Read only. The games that fit come first by how much they replay, so the
    first is the one a start, a switch and a value can all be checked on.
    Nothing on disk says that a program is an emulator, so each row names the
    program it starts and the process its table attaches to, and leaves that to
    the reader.
    """
    home = _directory(home, "DECKY_USER_HOME")
    managed_root = home / ".cheat-engine-decky"
    state_root, tables_root = managed_root / "state", managed_root / "tables"
    profiles = ProfileStore(state_root / "profiles.json").list_profiles()
    evidence, errors = _table_evidence(state_root, tables_root)
    observed = observe_running_app_ids(proc_root=_directory(proc_root, "proc root"))
    running = list(observed.app_ids) if observed.available else None
    rows = [_device_check_row(profile, home, tables_root, evidence, running) for profile in profiles]

    def replayed(row: dict[str, object]) -> int:
        return sum((row["replays"] or {}).values())

    fits = sorted((row for row in rows if not row["against"]), key=lambda row: (-replayed(row), row["name"]))
    return {
        "schema": 1,
        "mode": "device_check_games",
        "fits": fits,
        "does_not_fit": [row for row in rows if row["against"]],
        "running_app_ids": running,
        "table_evidence_errors": errors,
    }


def _paths(home: Path | None, settings_dir: Path | None) -> tuple[Path, Path, str]:
    """The two paths, from the command line or else from the install authority.

    Every run used to start with `target_plugin_install.py authority` and a copy
    of two paths out of its answer. This asks the same resolver that command
    does, live backend first and the verified install record after it, and
    says which one answered; a path given on the command line always wins.
    """
    if home is not None and settings_dir is not None:
        return home, settings_dir, "arguments"
    if __package__:
        from .target_plugin_install import resolve_install_authority
    else:
        from target_plugin_install import resolve_install_authority
    authority = resolve_install_authority()
    reported_home = authority.get("user_home")
    reported_settings = authority.get("settings_dir")
    if home is None and not reported_home:
        raise ValueError("the install authority reports no user_home; pass --home")
    if settings_dir is None and not reported_settings:
        raise ValueError("the install authority reports no settings_dir; pass --settings-dir")
    return (
        home if home is not None else Path(str(reported_home)),
        settings_dir if settings_dir is not None else Path(str(reported_settings)),
        f"authority:{authority.get('source', 'unknown')}",
    )


def _plans_by_game(report: dict[str, object]) -> dict[str, dict]:
    """The plans one probe report carries, by AppID, however it was asked."""
    if isinstance(report.get("startup_plans"), dict):
        return dict(report["startup_plans"])
    if isinstance(report.get("startup_plan"), dict):
        return {str(report["app_id"]): report["startup_plan"]}
    return {}


def compare_plans(baseline: dict[str, dict], candidate: dict[str, dict]) -> dict[str, object]:
    """How each game's plan moved between two revisions, action by action.

    An action is its record, its kind and its value; a label is how it is read,
    so a label alone moving is not a plan that moved. A game only one side
    planned is named apart.
    """
    def sequence(plan: dict) -> list[tuple]:
        return [(item["record_id"], item["kind"], item["value"]) for item in plan.get("actions", [])]

    def actions(plan: dict) -> set[tuple]:
        return set(sequence(plan))

    def left_on(plan: dict) -> list:
        return sorted(item["record_id"] for item in plan.get("left_on", []))

    games: dict[str, object] = {}
    for app_id in sorted(baseline.keys() & candidate.keys(), key=int):
        old, new = baseline[app_id], candidate[app_id]
        row: dict[str, object] = {}
        if actions(old) != actions(new):
            row["removed"] = sorted(actions(old) - actions(new))
            row["added"] = sorted(actions(new) - actions(old))
        elif sequence(old) != sequence(new):
            # The same actions in another order is another plan: a value
            # written before the script that creates its record writes nothing.
            row["reordered"] = True
        if old.get("action_count") != new.get("action_count"):
            # The reported actions are bounded; the count is not.
            row["action_count"] = [old.get("action_count"), new.get("action_count")]
        if old.get("error") != new.get("error"):
            row["error"] = [old.get("error"), new.get("error")]
        if left_on(old) != left_on(new):
            row["left_on"] = [left_on(old), left_on(new)]
        games[app_id] = row or "same"
    only_baseline = sorted(baseline.keys() - candidate.keys(), key=int)
    only_candidate = sorted(candidate.keys() - baseline.keys(), key=int)
    return {
        "same": all(row == "same" for row in games.values()) and not only_baseline and not only_candidate,
        "games": games,
        "only_baseline": only_baseline,
        "only_candidate": only_candidate,
    }


def plans_against(
    rev: str, candidate: dict[str, object], home: Path, settings_dir: Path, app_id: int | None,
) -> dict[str, object]:
    """This tree's startup plans of this device's state, compared with those of `rev`.

    `rev` is checked out into a temporary worktree and asked by this same
    script, copied in, with the same exact home and settings directory, so the
    state is the same and only its planner and inspector differ. The worktree is
    removed whatever happens. Read only, like the rest of this probe.
    """
    import shutil
    import subprocess
    import tempfile

    scratch = Path(tempfile.mkdtemp(prefix="state-probe-baseline-"))
    tree = scratch / "tree"
    added = subprocess.run(["git", "worktree", "add", "--detach", "--quiet", str(tree), rev], cwd=ROOT,
                           capture_output=True, text=True, check=False)
    if added.returncode != 0:
        shutil.rmtree(scratch, ignore_errors=True)
        raise RuntimeError(f"cannot check out {rev}: {added.stderr.strip() or 'git worktree add failed'}")
    try:
        shutil.copy2(Path(__file__).resolve(), tree / "scripts" / "target_state_probe.py")
        command = [sys.executable, str(tree / "scripts" / "target_state_probe.py"), "--startup-plan",
                   "--home", str(home), "--settings-dir", str(settings_dir)]
        if app_id is not None:
            command += ["--appid", str(app_id)]
        try:
            ran = subprocess.run(command, cwd=tree, capture_output=True, text=True, check=False, timeout=600)
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(f"the probe at {rev} did not answer within {exc.timeout:.0f} seconds") from None
        if ran.returncode != 0:
            tail = " / ".join(ran.stderr.strip().splitlines()[-3:])
            raise RuntimeError(f"the probe at {rev} failed with exit code {ran.returncode}: {tail}")
        baseline = json.loads(ran.stdout)
    finally:
        subprocess.run(["git", "worktree", "remove", "--force", str(tree)], cwd=ROOT, check=False,
                       capture_output=True)
        shutil.rmtree(scratch, ignore_errors=True)
    resolved = subprocess.run(["git", "rev-parse", rev], cwd=ROOT, capture_output=True, text=True, check=False)
    return {"baseline": resolved.stdout.strip() or rev,
            **compare_plans(_plans_by_game(baseline), _plans_by_game(candidate))}


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, help="exact DECKY_USER_HOME; omitted, it is user_home from `target_plugin_install.py authority`")
    parser.add_argument("--settings-dir", type=Path, help="exact DECKY_PLUGIN_SETTINGS_DIR; omitted, it is settings_dir from `target_plugin_install.py authority`")
    parser.add_argument("--appid", type=int, help="exact Steam/non-Steam AppID for profile/session/runtime correlation")
    parser.add_argument(
        "--startup-plan", action="store_true",
        help="the exact actions Auto-load would carry, from the production planner: for the game --appid "
             "names, or for every profile",
    )
    parser.add_argument(
        "--baseline", metavar="REV",
        help="with --startup-plan: compare each game's plan with the one REV's planner and inspector build "
             "from the same state, from a temporary worktree",
    )
    parser.add_argument(
        "--compatibility-migration", type=Path, metavar="DIR",
        help="instead of the snapshot: preview the positive record's rewrite into DIR before an install, "
             "and with the same DIR afterwards confirm the file holds exactly that; writes only into DIR",
    )
    parser.add_argument(
        "--device-check", action="store_true",
        help="instead of the snapshot: which games here a live check can be run on, the ones that replay most "
             "first, and what is against each of the rest",
    )
    parser.add_argument("--proc-root", type=Path, default=Path("/proc"), help=argparse.SUPPRESS)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _parser()
    args = parser.parse_args(argv)
    if args.baseline and not args.startup_plan:
        parser.error("--baseline compares startup plans; add --startup-plan")
    if args.baseline and args.compatibility_migration is not None:
        parser.error("--compatibility-migration is a mode of its own; it takes no --baseline")
    if args.device_check and (args.startup_plan or args.appid is not None or args.compatibility_migration is not None):
        parser.error("--device-check is a mode of its own, over every game")
    try:
        host_platform.require("The plugin state probe")
    except host_platform.UnsupportedHost as exc:
        return host_platform.refuse(exc)
    try:
        home, settings_dir, paths_from = _paths(args.home, args.settings_dir)
        if args.compatibility_migration is not None:
            report = compatibility_migration(home, args.compatibility_migration)
        elif args.device_check:
            report = device_check(home, args.proc_root)
        elif args.baseline:
            candidate = probe(home, settings_dir, args.appid, args.proc_root, startup_plan=True)
            report = plans_against(args.baseline, candidate, home, settings_dir, args.appid)
        else:
            report = probe(home, settings_dir, args.appid, args.proc_root, startup_plan=args.startup_plan)
        report["paths_from"] = paths_from
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"target state probe: {exc}", file=sys.stderr)
        return 2
    json.dump(report, sys.stdout, indent=2, sort_keys=True, ensure_ascii=False)
    sys.stdout.write("\n")
    # The helper is an observation tool: corrupt/unreadable state is useful gate
    # evidence and remains represented in JSON rather than making capture fail.
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
