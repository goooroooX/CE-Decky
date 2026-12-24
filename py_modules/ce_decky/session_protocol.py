from __future__ import annotations

from dataclasses import asdict, dataclass, replace
from hashlib import md5, sha256
from pathlib import Path
import os
import re
import shutil
import stat
import time
import uuid
import unicodedata
from typing import Iterable

from .atomic import atomic_write_bytes, atomic_write_json, durable_unlink, load_json, read_regular_bytes, read_regular_bytes_with_stat
from .ct_inspector import TableInspection
from .profiles import GameProfile, StartupPreference, MAX_EFFECTIVE_STARTUP_ACTIONS, _effective_preferences
from .text import utf8_bytes, utf8_len

DESCRIPTOR_HEADER = "CEDECKY-DESCRIPTOR-1"
CONTROL_HEADER = "CEDECKY-CONTROL-1"
STATUS_HEADER = "CEDECKY-STATUS-1"
MAX_PROTOCOL_BYTES = 1024 * 1024
MAX_COMMANDS = 2048
MAX_STARTUP_ACTIONS = MAX_EFFECTIVE_STARTUP_ACTIONS
# How many of a table's on/off records the descriptor carries an off key for.
# A table with more than this keeps every one of them: what the ones past the
# bound lose is the write after the release, which is what the stop did for
# every record before this existed.
MAX_SWITCH_OFF_VALUES = 2048
MAX_STATUS_RESULTS = 256
MAX_STATUS_PROCESSES = 1024
MAX_STATUS_TEXT_BYTES = 4096
MAX_STATUS_PROCESS_NAME_BYTES = 1024
MAX_RUNTIME_COMMAND_VALUE_BYTES = 4096

# What one runtime command may ask the bridge to do.
#
# `quiesce` is the one that is about the session rather than about a record:
# stopping Cheat Engine kills the process group, so a table's `[DISABLE]` never
# runs and the patches and allocations of that session outlive it inside the
# running game - a later session's restore then reads symbols belonging to a
# dead Cheat Engine and cannot undo them either. Asking the bridge to put its
# own records down first is what leaves the game as it was found.
RUNTIME_COMMAND_KINDS = frozenset({"query", "set_active", "set_value", "retry_attach", "list_processes", "quiesce"})
# The ones that act on the session rather than on one record, and therefore
# carry no MemoryRecord ID.
WHOLE_SESSION_COMMAND_KINDS = frozenset({"retry_attach", "list_processes", "quiesce"})
# Superseded sessions are evidence, not an archive: keep a short history so a
# failure can still be inspected, and collect the rest.
RETAINED_SESSION_HISTORY = 3
# How many programs of a session's own the control log remembers. Every one of
# them may hold what this session patched, so this is what a stop has to prove
# absent before it may report a game put back. A session is pointed somewhere
# else by a press, so this is generous for a real one and still bounds a log
# that has to stay parseable.
RETAINED_TARGET_HISTORY = 16
MAX_SESSION_TABLE_BYTES = 32 * 1024 * 1024
MAX_SESSION_INVENTORY_APPS = 1024
MAX_SESSION_INVENTORY_TOTAL = 8192
MAX_SESSION_INVENTORY_APP_ENTRIES = 16384
STATUS_REPLACE_RETRY_SECONDS = 0.05
# A literal hyphen is the protocol's nullable-field sentinel.  It therefore
# must not be emitted verbatim by the percent encoder.
_SAFE = frozenset(b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._")
_SHA_RE = re.compile(r"^[0-9a-f]{64}$")


@dataclass(frozen=True)
class StartupAction:
    record_id: int
    kind: str
    value: str
    path: tuple[str, ...]
    # True only for an activation this plan expects to switch a cheat on with
    # nothing of this plan's own below it. The bridge cannot work this out: it
    # never sees the record tree the paths come from, and a nested record does
    # not exist until the script above it has run. It is carried in the
    # descriptor so that whichever eligible record actually transitions can be
    # the one reported, rather than one chosen before startup ran.
    proof: bool = False
    # Where the record sits, which is what decides which action encloses which;
    # `path` names it. Not in the descriptor: only this plan reads it.
    structure: tuple[str, ...] = ()


@dataclass(frozen=True)
class SessionDescriptor:
    session_id: str
    app_id: int
    ce_sha256: str
    table_sha256: str
    table_path: str
    target_process: str
    control_path: str
    status_path: str
    startup: tuple[StartupAction, ...]
    is_shortcut: bool | None = False
    # Whether this exact table carries its own Lua script, from the inspection
    # that produced the review the user consented to. Cheat Engine asks before
    # it runs one, and that question is a modal form raised from inside the
    # load: on the route that can raise it, the bridge refuses the table with a
    # reason instead of stopping inside a question nobody can reach. Absent in a
    # descriptor written before this contract, which reads as not known.
    table_has_lua: bool | None = False
    # The key that switches each of this table's on/off records off, by
    # MemoryRecord ID.
    #
    # Stopping Cheat Engine asks the bridge to put this session's records down
    # first, and releasing a frozen record is not switching such a cheat off:
    # the record keeps the value it was frozen at, so a table of
    # `0:Disabled/1:Enabled` flags would come down with every flag still at 1 in
    # the running game. The panel writes that key when a user switches one off
    # and when it switches everything off; the bridge cannot work it out,
    # because it reads a record and never the table's own labels, so it is
    # carried from the same inspection the user reviewed.
    switch_off: tuple[tuple[int, str], ...] = ()
    # The script whose memory such a record stands in, by the record's ID, for
    # the ones a script of the table allocates. Once that script is off the
    # address is nobody's, and only the bridge can say so at the moment it
    # would write. Absent for the game's own memory.
    switch_off_owners: tuple[tuple[int, int], ...] = ()


@dataclass(frozen=True)
class RuntimeCommand:
    generation: int
    kind: str
    record_id: int | None = None
    value: str | None = None
    target_pid: int | None = None


@dataclass(frozen=True)
class RuntimeResult:
    generation: int
    record_id: int | None
    ok: bool
    active: bool | None
    value: str | None
    error: str | None
    error_code: str | None = None


@dataclass(frozen=True)
class RuntimeStatus:
    session_id: str
    app_id: int
    ce_sha256: str
    table_sha256: str
    descriptor_sha256: str
    heartbeat_ms: int
    attached: bool
    target_process: str
    opened_process_id: int
    results: tuple[RuntimeResult, ...]
    processes: tuple[tuple[int, str], ...]
    # Optional bridge diagnostics keep legacy status files readable while an
    # updated exact package distinguishes table-load failure from record lookup
    # failure on the target.
    address_list_count: int | None = None
    # `loaded`, `pending` or `failed`: whether the bridge has the session's
    # exact table in Cheat Engine's address list. Cheat Engine only opens a
    # table named on its command line once its main window is shown, and CE
    # Decky never lets that window map, so the bridge loads it itself and this
    # is how a failure to do so is told from a table with no usable records.
    table_load_state: str | None = None
    table_load_error: str | None = None
    # Which route opened that table. `approved` is Cheat Engine's own stream
    # overload, which takes the decision to run the table's Lua script as a
    # parameter and so never raises the question; `prompted` is the path form,
    # which an older Cheat Engine is the only reason to use and which can still
    # stop inside a modal question nothing on the device can answer. Absent in
    # status written by an earlier bridge and before a load has been attempted.
    table_load_route: str | None = None
    # `starting` while the bridge is still inside its own synchronous bootstrap,
    # `ready` once that has finished. A `starting` heartbeat proves the bridge is
    # alive and nothing more: no table is open, nothing is attached and startup
    # has not begun, so it is liveness rather than readiness. Absent in status
    # written by an earlier bridge, which published nothing until it was ready.
    bridge_phase: str | None = None
    # How many times a Cheat Engine window had to be hidden again after the
    # initial suppression. Anything above zero is CE mapping a window over the
    # running game, which is what takes its audio and controller input, and it
    # is otherwise impossible to attribute after the fact.
    window_suppressions: int | None = None
    # How many times the table's own Lua asked Cheat Engine to open the process
    # the bridge already holds attached and was answered without the reopen, and
    # how many such requests named something else and reached Cheat Engine.
    # A reopen followed by an Auto Assembler script grows Cheat Engine by
    # megabytes, so a memory report turns on whether a table does this. Absent
    # while the table has asked for neither.
    table_reopens_skipped: int | None = None
    table_reopens_passed: int | None = None
    # Sweeps that saw a Cheat Engine window and could not put it down. Cheat
    # Engine's own hide helper does not reach a form a table's Lua script
    # created, and a table's Lua script now runs, so this is the difference
    # between a sweep that worked and one that has been failing once a second
    # with a window sitting over the running game. It counts attempts, not
    # windows: the sweep runs on a timer, so one window nothing can hide raises
    # it once per tick. Absent while every sweep succeeded, and in status
    # written by an earlier bridge.
    unsuppressed_sweeps: int | None = None
    # Whether a Cheat Engine window is over the game right now. The count above
    # only ever climbs, so it cannot say that the screen came back: a window the
    # table closed itself left it claiming the game was still covered for the
    # rest of the session. Absent until a sweep has failed at least once, and in
    # status written by an earlier bridge.
    window_over_game: bool | None = None
    # A Cheat Engine window hiding could not reach, dismissed because it was on
    # screen over the game. A message dialog is not one of the forms the sweep
    # enumerates, so it used to sit there unseen and uncounted while the game
    # lost its picture. Closing it answers it on the user's behalf, so the count
    # and the last caption are published rather than swallowed. Absent in status
    # written by an earlier bridge, and while nothing has been dismissed.
    dialogs_dismissed: int | None = None
    last_dialog: str | None = None
    # How many times the attached game was asked to come back from minimized
    # after a Cheat Engine window was taken off it. A game that loses the
    # foreground minimizes itself and stays that way once the window is gone:
    # sound and controller keep working and nothing is drawn at all.
    game_restores: int | None = None
    game_activations: int | None = None
    focus_capability: str | None = None
    focus_error: str | None = None
    startup_active_ids: tuple[int, ...] = ()
    focus_discovery_attempts: int | None = None
    focus_candidates: int | None = None
    focus_attempts: int | None = None
    focus_successes: int | None = None
    focus_reason: str | None = None
    # Which call answers "is this window minimized" on this Cheat Engine, or
    # `unavailable`. Nothing is ever asked to restore without it, because for a
    # maximized window the same request means "back to windowed size", so a game
    # that stays dark is attributable to this line. Absent in status written by
    # an earlier bridge and before the question has been asked.
    minimized_query: str | None = None  # one of MINIMIZED_QUERY_VALUES
    # Where establishing the restore capability stopped, as one of
    # RESTORE_CAPABILITY_VALUES. `minimized_query` names a symbol and so can
    # only describe the half that resolves one: it reports `unavailable` both
    # for a Cheat Engine that cannot answer whether a window is minimized and
    # for one that answers perfectly well but cannot post the request back.
    # Absent in status written by an earlier bridge.
    restore_capability: str | None = None
    # What the refused call said, when one refused. The capability above names
    # where it stopped; this is the only thing that says why, and without it a
    # local call that answers nothing is indistinguishable from one that is not
    # there. Bounded free text from Cheat Engine's own error, absent on success.
    restore_error: str | None = None
    # `applied`, `pending` or `failed`. A fresh heartbeat proves the bridge is
    # alive; it says nothing about whether the remembered cheats were restored,
    # so auto-load needs this to tell success from "still waiting for a record
    # an enclosing script has to create" and from an outright failure. Absent in
    # status written by an earlier bridge.
    startup_state: str | None = None
    # Monotonic startup progress, independent of the bounded result window.
    startup_completed: int | None = None
    startup_total: int | None = None
    # The attached game's word size, 32 or 64, once the bridge has attached.
    # Cheat Engine cannot list a 32-bit game's modules on the Wine in Proton 10
    # and 11, so a 32-bit game is where the next three fields mean anything.
    target_bits: int | None = None
    # How many modules Cheat Engine's own list held for the game, and how many
    # the bridge filled in from Wine's psapi for names Cheat Engine could not
    # resolve. Zero filled with a whole own list is a Proton that needs nothing.
    modules_from_ce: int | None = None
    modules_filled: int | None = None
    # How many names Cheat Engine resolved itself to a base other than Wine's
    # 32-bit list gives; Cheat Engine's answer stood. Absent when none did.
    modules_differing: int | None = None
    # Why the last fill stopped, in the bridge's own words; absent when it did not.
    module_fill_error: str | None = None


@dataclass(frozen=True)
class PreparedSession:
    session_id: str
    app_id: int
    ce_sha256: str
    table_sha256: str
    descriptor_path: str
    descriptor_sha256: str
    control_path: str
    status_path: str
    descriptor_windows_path: str
    descriptor_md5: str
    is_shortcut: bool | None = None

    def as_dict(self) -> dict[str, object]:
        return asdict(self)


def _retained_targets(
    existing: Iterable[RuntimeCommand], acknowledged: int
) -> tuple[RuntimeCommand, ...]:
    """The answered retries a compaction keeps, oldest generation first.

    One of them is authorization: the latest is what the bridge's own status is
    checked against, and it is always kept because it is the newest here. The
    rest are provenance, which is a different question with a different answer -
    a program this session pointed at and moved away from still holds what was
    patched into it, and the stop may not say the game was put back until that
    program is proven gone too.

    One entry per program rather than per command, because a session pushed back
    and forth between two of them says nothing new each time, and the bound is
    what keeps a log that must stay parseable from growing with every press.
    Where a session has been pointed at more than that many programs, the oldest
    are what goes, and the stop reports what it could not prove rather than
    claiming the rest.
    """
    answered = sorted(
        (
            command for command in existing
            if command.generation <= acknowledged
            and command.kind == "retry_attach"
            and command.value is not None
        ),
        key=lambda command: command.generation,
    )
    latest: dict[str, RuntimeCommand] = {}
    for command in answered:
        latest[command.value] = command
    kept = sorted(latest.values(), key=lambda command: command.generation)
    return tuple(kept[-RETAINED_TARGET_HISTORY:])


class SessionStore:
    SCHEMA = 3
    LEGACY_SCHEMA = 2

    def __init__(self, state_root: Path, user_home: Path):
        self.root = state_root / "sessions"
        self.user_home = user_home.resolve()

    def prepare(
        self, profile: GameProfile, table_blob: Path, inspection: TableInspection, ce_sha256: str
    ) -> PreparedSession:
        ce_sha256 = _sha(ce_sha256)
        if profile.table_sha256 is None or profile.table_sha256 != inspection.sha256:
            raise ValueError("profile table identity does not match inspected table")
        if profile.execution_consent_sha256 != inspection.sha256:
            raise ValueError("exact-SHA table execution consent is required before session preparation")
        if not profile.target_process:
            raise ValueError("target process is not configured")
        if table_blob.is_symlink() or not table_blob.is_file():
            raise ValueError("verified table blob must be a regular file")

        session_id = str(uuid.uuid4())
        session_root = self.root / str(profile.app_id) / session_id
        descriptor_path = session_root / "descriptor.txt"
        control_path = session_root / "control.txt"
        status_path = session_root / "status.txt"
        table_snapshot_path = session_root / "table.ct"
        metadata_path = session_root / "session.json"
        self._reject_symlinked_session_root(session_root)

        try:
            table_bytes = read_regular_bytes(table_blob, max_bytes=MAX_SESSION_TABLE_BYTES)
        except ValueError as exc:
            raise ValueError(f"verified table blob is unreadable or unstable: {exc}") from exc
        assert table_bytes is not None
        if sha256(table_bytes).hexdigest() != inspection.sha256:
            raise ValueError("verified table blob changed before exact-SHA session snapshot")
        # Execute only a session-local snapshot. The shared content-addressed table
        # store may later be repaired/re-imported, but that must never change the
        # bytes covered by this session's execution consent.
        atomic_write_bytes(table_snapshot_path, table_bytes, mode=0o400)
        snapshot_bytes = read_regular_bytes(table_snapshot_path, max_bytes=MAX_SESSION_TABLE_BYTES)
        assert snapshot_bytes is not None
        if sha256(snapshot_bytes).hexdigest() != inspection.sha256:
            raise ValueError("session table snapshot failed exact SHA-256 verification")

        descriptor = SessionDescriptor(
            session_id=session_id,
            app_id=profile.app_id,
            ce_sha256=ce_sha256,
            table_sha256=inspection.sha256,
            table_path=wine_z_path(table_snapshot_path),
            target_process=profile.target_process,
            control_path=wine_z_path(control_path),
            status_path=wine_z_path(status_path),
            startup=tuple(effective_startup_plan(profile, inspection)),
            is_shortcut=profile.is_shortcut,
            switch_off=switch_off_values(inspection),
            switch_off_owners=switch_off_owners(inspection),
            # From the same inspection the user reviewed and consented to, so
            # the bridge does not have to read the table again to know whether
            # Cheat Engine has a question to ask about it.
            table_has_lua=bool(inspection.has_lua),
        )
        descriptor_bytes = render_descriptor(descriptor)
        descriptor_sha = sha256(descriptor_bytes).hexdigest()
        # CE exposes md5file() publicly but no documented SHA-256 file helper.
        # SHA-256 remains the authoritative host identity; this MD5 is only a
        # bridge-side immediate tamper/race guard before descriptor parsing.
        descriptor_md5 = md5(descriptor_bytes).hexdigest()
        atomic_write_bytes(descriptor_path, descriptor_bytes)
        atomic_write_bytes(control_path, (CONTROL_HEADER + "\n").encode("utf-8"))
        prepared = PreparedSession(
            session_id=session_id,
            app_id=profile.app_id,
            ce_sha256=ce_sha256,
            table_sha256=inspection.sha256,
            descriptor_path=str(descriptor_path),
            descriptor_sha256=descriptor_sha,
            control_path=str(control_path),
            status_path=str(status_path),
            descriptor_windows_path=wine_z_path(descriptor_path),
            descriptor_md5=descriptor_md5,
            is_shortcut=profile.is_shortcut,
        )
        atomic_write_json(metadata_path, {"schema": self.SCHEMA, **prepared.as_dict()})
        self._write_current_pointer(profile.app_id, session_id)
        self.collect_retired_sessions(profile.app_id, keep=session_id)
        return prepared

    def collect_retired_sessions(
        self, app_id: int, *, keep: str | None = None, retain: int = RETAINED_SESSION_HISTORY
    ) -> list[str]:
        """Delete superseded session directories, newest kept as evidence.

        Retiring a session removed only the current pointer and deliberately
        left its directory, so nothing ever collected them. Every prepare writes
        a full exact-SHA `table.ct` snapshot of up to 32 MiB, and the launch,
        stop and table-switch loop prepares one each time, so ordinary play grew
        the managed root without bound long before the inventory limits that
        make diagnostics fail.

        A directory is removed only when its own metadata identifies it, so a
        malformed or foreign entry is left alone for the corrupt-state path to
        report rather than silently deleted. The current session and the most
        recent `retain` others are always kept; a caller that owns a live Cheat
        Engine passes its exact session as `keep`.
        """
        app_id = _positive_int(app_id, "AppID")
        app_root = self.root / str(app_id)
        if app_root.is_symlink() or not app_root.is_dir():
            return []
        current = keep
        if current is None:
            try:
                prepared = self.load_current(app_id)
            except ValueError:
                # Corrupt current state is repaired elsewhere. Never collect
                # against a pointer we could not read.
                return []
            current = prepared.session_id if prepared is not None else None
        candidates: list[tuple[float, str, Path]] = []
        try:
            entries = list(app_root.iterdir())
        except OSError:
            return []
        for entry in entries:
            if entry.is_symlink() or not entry.is_dir() or entry.name == current:
                continue
            metadata_path = entry / "session.json"
            if metadata_path.is_symlink() or not metadata_path.is_file():
                continue
            try:
                metadata = load_json(metadata_path, None, max_bytes=64 * 1024)
                if not isinstance(metadata, dict) or metadata.get("session_id") != entry.name:
                    continue
                if _positive_int(metadata.get("app_id"), "AppID") != app_id:
                    continue
                modified = metadata_path.stat(follow_symlinks=False).st_mtime
            except (OSError, ValueError):
                continue
            candidates.append((modified, entry.name, entry))
        if len(candidates) <= retain:
            return []
        candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
        removed: list[str] = []
        for _, session_id, path in candidates[retain:]:
            try:
                shutil.rmtree(path)
            except OSError:
                continue
            removed.append(session_id)
        return removed

    def load_current(self, app_id: int) -> PreparedSession | None:
        app_id = _positive_int(app_id, "AppID")
        current_path = self.root / str(app_id) / "current.json"
        missing = object()
        try:
            raw = load_json(current_path, missing, max_bytes=64 * 1024)
        except OSError as exc:
            raise ValueError("current session pointer is unreadable") from exc
        if raw is missing:
            return None
        pointer_schema = raw.get("schema") if isinstance(raw, dict) else None
        if (
            not isinstance(raw, dict)
            or set(raw) != {"schema", "session_id"}
            or isinstance(pointer_schema, bool)
            or not isinstance(pointer_schema, int)
            or pointer_schema not in {self.LEGACY_SCHEMA, self.SCHEMA}
        ):
            raise ValueError("current session pointer is corrupt")
        session_id = _uuid(raw.get("session_id"))
        metadata_path = self.root / str(app_id) / session_id / "session.json"
        if metadata_path.is_symlink() or not metadata_path.is_file():
            raise ValueError("current session metadata is missing")
        metadata = load_json(metadata_path, None, max_bytes=64 * 1024)
        required = {
            "schema", "session_id", "app_id", "ce_sha256", "table_sha256", "descriptor_path", "descriptor_sha256",
            "control_path", "status_path", "descriptor_windows_path", "descriptor_md5",
        }
        if pointer_schema == self.SCHEMA:
            required.add("is_shortcut")
        metadata_schema = metadata.get("schema") if isinstance(metadata, dict) else None
        if (
            not isinstance(metadata, dict)
            or set(metadata) != required
            or isinstance(metadata_schema, bool)
            or not isinstance(metadata_schema, int)
            or metadata_schema != pointer_schema
        ):
            raise ValueError("session metadata is corrupt")
        prepared = PreparedSession(
            session_id=_uuid(metadata.get("session_id")),
            app_id=_positive_int(metadata.get("app_id"), "AppID"),
            ce_sha256=_sha(metadata.get("ce_sha256")),
            table_sha256=_sha(metadata.get("table_sha256")),
            descriptor_path=_required_string(metadata.get("descriptor_path"), "descriptor_path"),
            descriptor_sha256=_sha(metadata.get("descriptor_sha256")),
            control_path=_required_string(metadata.get("control_path"), "control_path"),
            status_path=_required_string(metadata.get("status_path"), "status_path"),
            descriptor_windows_path=_required_string(metadata.get("descriptor_windows_path"), "descriptor_windows_path"),
            descriptor_md5=_md5(metadata.get("descriptor_md5")),
            is_shortcut=_strict_bool(metadata.get("is_shortcut"), "is_shortcut") if pointer_schema == self.SCHEMA else None,
        )
        if prepared.app_id != app_id or prepared.session_id != session_id:
            raise ValueError("session metadata identity mismatch")
        self._validate_prepared(prepared)
        return prepared

    def inventory(self) -> dict[str, object]:
        """Return bounded, read-only diagnostics for prepared session state."""
        try:
            mode = self.root.lstat().st_mode
        except FileNotFoundError:
            return {"apps": [], "total_sessions": 0, "errors": []}
        except OSError as exc:
            raise ValueError("managed session root is unreadable") from exc
        if stat.S_ISLNK(mode):
            raise ValueError("managed session root must not be a symlink")
        if not stat.S_ISDIR(mode):
            raise ValueError("managed session root is not a directory")

        apps: list[dict[str, object]] = []
        errors: list[dict[str, object]] = []
        total_sessions = 0
        entries = _bounded_directory_children(
            self.root, MAX_SESSION_INVENTORY_APPS, "session inventory exceeds app-directory limit"
        )
        entries.sort(key=lambda item: item.name)
        for app_path in entries:
            if app_path.is_symlink() or not app_path.is_dir():
                errors.append({"path": app_path.name, "error": "unexpected non-directory or symlink in session root"})
                continue
            try:
                app_id = _parse_int(app_path.name, "session AppID directory", allow_zero=False, max_value=0xFFFFFFFF)
            except ValueError as exc:
                errors.append({"path": app_path.name, "error": str(exc)})
                continue
            session_count = 0
            corrupt_entries = 0
            children = _bounded_directory_children(
                app_path,
                MAX_SESSION_INVENTORY_APP_ENTRIES,
                f"session inventory for AppID {app_id} exceeds per-app entry limit",
            )
            for child in children:
                if child.name == "current.json":
                    if child.is_symlink() or not child.is_file():
                        corrupt_entries += 1
                    continue
                if child.is_symlink() or not child.is_dir():
                    corrupt_entries += 1
                    continue
                try:
                    _uuid(child.name)
                except ValueError:
                    corrupt_entries += 1
                    continue
                session_count += 1
                total_sessions += 1
                if total_sessions > MAX_SESSION_INVENTORY_TOTAL:
                    raise ValueError("session inventory exceeds total-session limit")
            current_session_id: str | None = None
            current_error: str | None = None
            try:
                current = self.load_current(app_id)
                if current is not None:
                    current_session_id = current.session_id
            except ValueError as exc:
                current_error = str(exc)[:512]
            apps.append({
                "app_id": app_id,
                "session_count": session_count,
                "current_session_id": current_session_id,
                "current_error": current_error,
                "corrupt_entries": corrupt_entries,
            })
        return {"apps": apps, "total_sessions": total_sessions, "errors": errors}

    def write_commands(self, prepared: PreparedSession, commands: Iterable[RuntimeCommand]) -> int:
        """Merge new commands without dropping commands the resident bridge may not have consumed yet.

        The control file is a replayable generation log, not a single-message mailbox.
        A Decky/frontend reload can therefore recover the next generation from managed
        state instead of resetting to 1 and silently issuing commands the bridge ignores.
        """
        self._validate_prepared(prepared)
        incoming = tuple(commands)
        if not incoming:
            raise ValueError("at least one runtime command is required")
        control_path = Path(prepared.control_path)
        existing = self._read_control_file(control_path)
        acknowledged = self._acknowledged_generation(prepared, existing)
        pending = tuple(command for command in existing if command.generation > acknowledged)
        # A valueful retry_attach changes the bridge's active target process. Preserve
        # the latest acknowledged target-setting command as durable authorization so
        # later status validation can distinguish an explicit user switch from tamper.
        #
        # And preserve the ones before it, which authorize nothing and are the
        # only record of where this session has been. A retry moves the bridge
        # to another program and leaves the patches it already wrote in the one
        # it moved away from; that program goes on running without a bridge in
        # it, and the stop has to prove it gone before it may say the game was
        # put back. Keeping the latest alone let an ordinary command in between
        # two retries throw the middle program away, after which the proof
        # covered where the session started and where it ended and nothing else.
        retained_targets = _retained_targets(existing, acknowledged)
        # Generation 0 is reserved for bridge-generated startup results.
        floor = max(0, acknowledged, max((command.generation for command in pending), default=-1))
        expected = floor + 1
        if incoming[0].generation < expected:
            raise ValueError(f"runtime command generation is stale; next generation is {expected}")
        if incoming[0].generation > expected:
            raise ValueError(f"runtime command generation skipped ahead; next generation is {expected}")
        previous = floor
        for command in incoming:
            if command.generation != previous + 1:
                raise ValueError("runtime command generations must be consecutive")
            previous = command.generation
        merged = retained_targets + pending + incoming
        data = render_control(merged)
        atomic_write_bytes(control_path, data)
        return previous + 1

    def next_generation(self, prepared: PreparedSession) -> int:
        self._validate_prepared(prepared)
        existing = self._read_control_file(Path(prepared.control_path))
        acknowledged = self._acknowledged_generation(prepared, existing)
        highest = max(0, acknowledged, max((command.generation for command in existing), default=-1))
        if highest >= 0x7FFFFFFF:
            raise ValueError("runtime command generation space is exhausted; prepare a new session")
        return highest + 1

    def _read_control_file(self, path: Path) -> tuple[RuntimeCommand, ...]:
        try:
            data = read_regular_bytes(path, max_bytes=MAX_PROTOCOL_BYTES, allow_missing=True)
        except ValueError as exc:
            raise ValueError(f"runtime control path is invalid: {exc}") from exc
        if data is None:
            return ()
        return parse_control(data)

    def _acknowledged_generation(
        self, prepared: PreparedSession, existing: tuple[RuntimeCommand, ...] | None = None
    ) -> int:
        status = self.read_status(prepared)
        if status is None:
            return -1
        acknowledged = max((result.generation for result in status.results), default=-1)
        if acknowledged > 0:
            issued = existing if existing is not None else self._read_control_file(Path(prepared.control_path))
            highest_issued = max((command.generation for command in issued), default=0)
            if acknowledged > highest_issued:
                raise ValueError("runtime status acknowledges a generation absent from the control log")
        return acknowledged

    def validated_descriptor(self, prepared: PreparedSession) -> SessionDescriptor:
        """Return the exact verified immutable descriptor for a prepared session."""
        return self._validate_prepared(prepared)

    def read_status(self, prepared: PreparedSession) -> RuntimeStatus | None:
        return self.read_status_observation(prepared)[0]

    def session_targets(self, prepared: PreparedSession) -> tuple[str, ...]:
        """Every executable this session has been pointed at, first one first.

        The descriptor names the one it started with, and each retried attach
        names another. A caller that has to prove the game this session changed
        is gone has to prove it of all of them: the patches written before a
        retry moved the bridge are still in the executable it moved away from,
        and that program keeps running perfectly well without a bridge in it.

        Every retry in the log counts, answered or not. One the bridge never
        reached moved nothing and so had nothing patched into it, which makes
        including it a name too many rather than a name too few - and the one
        direction this may be wrong in is the one that costs a warning instead
        of hiding one.

        Bounded by what the log keeps. `write_commands` retains one answered
        retry per program up to `RETAINED_TARGET_HISTORY`, so compaction no
        longer throws away the program a session passed through between two
        retries; a session pointed at more programs than that loses the oldest,
        and what that costs is a name this cannot prove absent rather than a
        claim that it is.
        """
        descriptor = self._validate_prepared(prepared)
        retries = self._retry_commands(Path(prepared.control_path))
        return tuple(dict.fromkeys([descriptor.target_process, *(command.value for command in retries)]))

    def session_target(self, prepared: PreparedSession) -> str:
        """The one executable this session is pointed at now.

        Which is the descriptor's until a retried attach moves it, and the last
        retry in the log afterwards, answered or not: the bridge takes the name
        from the command whether the attach that follows succeeds or fails, so
        that is where the session is pointed either way.

        Not the same question as `session_targets`. What the session may have
        left changed is every name it has held; what is worth watching to know
        the game is still there is the one it holds now.
        """
        descriptor = self._validate_prepared(prepared)
        retries = self._retry_commands(Path(prepared.control_path))
        return retries[-1].value if retries else descriptor.target_process

    def _retry_commands(self, control_path: Path) -> list[RuntimeCommand]:
        """Every target-setting retry in the log, oldest generation first.

        Ordered by the generation rather than by where the line sits, because
        which retry is the latest is the whole of what a caller asks this, and
        the file's order is a property of how the log was last merged.
        """
        return sorted(
            (
                command
                for command in self._read_control_file(control_path)
                if command.kind == "retry_attach" and command.value
            ),
            key=lambda command: command.generation,
        )

    def status_mtime_ns(self, prepared: PreparedSession) -> int | None:
        """Return the heartbeat's write time without parsing or trusting its bytes.

        Ownership proofs only need to know when the bridge last wrote, and a
        heartbeat whose content no longer parses must not be able to withdraw a
        confirmed-exit proof and wedge the session it belongs to.
        """
        self._validate_prepared(prepared)
        status_path = Path(prepared.status_path)
        try:
            info = status_path.lstat()
        except FileNotFoundError:
            return None
        except OSError as exc:
            raise ValueError(f"runtime status path is invalid: {exc}") from exc
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("runtime status path is not a regular file")
        return info.st_mtime_ns

    def read_status_observation(self, prepared: PreparedSession) -> tuple[RuntimeStatus | None, int | None]:
        """Read status content and mtime from the same descriptor to avoid replace races."""
        descriptor = self._validate_prepared(prepared)
        status_path = Path(prepared.status_path)
        data, info = self._read_status_bytes(status_path)
        if data is None or info is None:
            return None, None
        status = parse_status(data)
        if status.session_id != prepared.session_id:
            raise ValueError("runtime status session identity mismatch")
        if status.app_id != prepared.app_id:
            raise ValueError("runtime status AppID mismatch")
        if status.ce_sha256 != prepared.ce_sha256:
            raise ValueError("runtime status CE SHA mismatch")
        if status.table_sha256 != prepared.table_sha256:
            raise ValueError("runtime status table SHA mismatch")
        if status.descriptor_sha256 != prepared.descriptor_sha256:
            raise ValueError("runtime status descriptor SHA mismatch")
        control = self._read_control_file(Path(prepared.control_path))
        issued_by_generation = {command.generation: command for command in control}
        highest_issued = max((command.generation for command in control), default=0)
        for result in status.results:
            if result.generation <= 0:
                continue
            if result.generation > highest_issued:
                raise ValueError("runtime status acknowledges a generation absent from the control log")
            issued = issued_by_generation.get(result.generation)
            if issued is not None and result.record_id != issued.record_id:
                raise ValueError("runtime status result MemoryRecord identity does not match the control log")
        acknowledged = max((result.generation for result in status.results), default=-1)
        authorized = [
            command for command in control
            if command.kind == "retry_attach" and command.value is not None and command.generation <= acknowledged
        ]
        expected_runtime_target = max(authorized, key=lambda command: command.generation).value if authorized else descriptor.target_process
        if status.target_process != expected_runtime_target:
            raise ValueError("runtime status target process mismatch")
        if status.attached != (status.opened_process_id > 0):
            raise ValueError("runtime status attach/PID state is inconsistent")
        return status, info.st_mtime_ns

    def _read_status_bytes(self, status_path: Path) -> tuple[bytes | None, os.stat_result | None]:
        """Read the status file, tolerating the bridge's non-atomic replace window.

        CE's Lua runs under Wine, where `rename` cannot overwrite an existing
        name, so the bridge must unlink `status.txt` before renaming its staged
        `.tmp` into place. Treating that sub-millisecond gap as "no status" would
        report a live attached bridge as disconnected and abort an in-flight
        runtime batch. The staged file's presence distinguishes that window from
        a session whose bridge has never written a heartbeat; only then is one
        bounded re-read attempted, and the staged bytes are never trusted.
        """
        try:
            data, info = read_regular_bytes_with_stat(status_path, max_bytes=MAX_PROTOCOL_BYTES, allow_missing=True)
        except ValueError as exc:
            raise ValueError(f"runtime status path is invalid: {exc}") from exc
        if data is not None and info is not None:
            return data, info
        staged = status_path.with_name(status_path.name + ".tmp")
        try:
            mid_replace = staged.is_file() and not staged.is_symlink()
        except OSError:
            mid_replace = False
        if not mid_replace:
            return None, None
        time.sleep(STATUS_REPLACE_RETRY_SECONDS)
        try:
            return read_regular_bytes_with_stat(status_path, max_bytes=MAX_PROTOCOL_BYTES, allow_missing=True)
        except ValueError as exc:
            raise ValueError(f"runtime status path is invalid: {exc}") from exc

    def _validate_prepared(self, prepared: PreparedSession) -> SessionDescriptor:
        self._validate_paths(prepared)
        descriptor = Path(prepared.descriptor_path)
        try:
            descriptor_bytes = read_regular_bytes(descriptor, max_bytes=MAX_PROTOCOL_BYTES)
        except ValueError as exc:
            raise ValueError(f"session descriptor is missing or invalid: {exc}") from exc
        assert descriptor_bytes is not None
        actual = sha256(descriptor_bytes).hexdigest()
        if actual != prepared.descriptor_sha256:
            raise ValueError("session descriptor failed exact SHA-256 verification")
        if md5(descriptor_bytes).hexdigest() != prepared.descriptor_md5:
            raise ValueError("session descriptor failed bridge MD5 integrity verification")
        parsed = parse_descriptor(descriptor_bytes)
        if (
            parsed.session_id != prepared.session_id
            or parsed.app_id != prepared.app_id
            or parsed.ce_sha256 != prepared.ce_sha256
            or parsed.table_sha256 != prepared.table_sha256
            or parsed.is_shortcut != prepared.is_shortcut
        ):
            raise ValueError("session descriptor identity mismatch")
        if parsed.control_path != wine_z_path(Path(prepared.control_path)):
            raise ValueError("session descriptor control path mismatch")
        if parsed.status_path != wine_z_path(Path(prepared.status_path)):
            raise ValueError("session descriptor status path mismatch")
        expected_table = Path(prepared.descriptor_path).parent / "table.ct"
        if parsed.table_path != wine_z_path(expected_table):
            raise ValueError("session descriptor table path mismatch")
        try:
            table_bytes = read_regular_bytes(expected_table, max_bytes=MAX_SESSION_TABLE_BYTES)
        except ValueError as exc:
            raise ValueError(f"session table snapshot is missing or invalid: {exc}") from exc
        assert table_bytes is not None
        if sha256(table_bytes).hexdigest() != prepared.table_sha256:
            raise ValueError("session table snapshot failed exact SHA-256 verification")
        return parsed

    def _validate_paths(self, prepared: PreparedSession) -> None:
        app_id = _positive_int(prepared.app_id, "AppID")
        session_id = _uuid(prepared.session_id)
        expected_root = self.root / str(app_id) / session_id
        self._reject_symlinked_session_root(expected_root)
        expected = {
            "descriptor_path": expected_root / "descriptor.txt",
            "control_path": expected_root / "control.txt",
            "status_path": expected_root / "status.txt",
        }
        for field, path in expected.items():
            actual = Path(getattr(prepared, field)).expanduser().absolute()
            if actual != path.expanduser().absolute():
                raise ValueError(f"session {field} escaped the managed session root")
        if prepared.descriptor_windows_path != wine_z_path(expected["descriptor_path"]):
            raise ValueError("session descriptor Windows path mismatch")

    def _reject_symlinked_session_root(self, expected_root: Path) -> None:
        root_abs = self.root.expanduser().absolute()
        root_resolved = self.root.expanduser().resolve(strict=False)
        if root_resolved != root_abs:
            raise ValueError("managed session root resolves through a symlink")
        expected_abs = expected_root.expanduser().absolute()
        expected_resolved = expected_root.expanduser().resolve(strict=False)
        if expected_resolved != expected_abs:
            raise ValueError("managed session path resolves through a symlink")
        for candidate in (self.root, expected_root.parent, expected_root):
            if candidate.exists() and candidate.is_symlink():
                raise ValueError("managed session path contains a symlink")

    def discard_current_pointer(self, app_id: int) -> dict[str, object]:
        """Remove a current-session pointer without trusting what it contains.

        Strict parsing of `current.json` and `session.json` is correct, but every
        ordinary recovery path went through the same read: runtime status,
        session preparation, retirement and profile deletion all start from
        `load_current()`. A malformed pointer therefore blocked fresh session
        preparation for that game indefinitely, even with no process running and
        a healthy table, profile and config - and the only repair was deleting
        files from a terminal.

        This is the separately authorized repair. The caller proves no owned
        Cheat Engine can still reference the session; this does not read the
        payload, so a corrupt one cannot make the repair fail. The session
        directory is left in place as evidence.
        """
        app_id = _positive_int(app_id, "AppID")
        pointer = self.root / str(app_id) / "current.json"
        was_symlink = pointer.is_symlink()
        if not was_symlink and not pointer.exists():
            return {"discarded": False, "was_symlink": False}
        if not was_symlink and not pointer.is_file():
            raise ValueError("current session pointer is not a regular file or symlink")
        durable_unlink(pointer)
        return {"discarded": True, "was_symlink": was_symlink}

    def _write_current_pointer(self, app_id: int, session_id: str) -> None:
        current = self.root / str(app_id) / "current.json"
        atomic_write_json(current, {"schema": self.SCHEMA, "session_id": session_id})


def render_descriptor(descriptor: SessionDescriptor) -> bytes:
    _uuid(descriptor.session_id)
    target_process = _process_name(descriptor.target_process, "target process")
    for field_name, value in (("table_path", descriptor.table_path), ("control_path", descriptor.control_path), ("status_path", descriptor.status_path)):
        _wine_z_protocol_path(value, field_name)
    if len(descriptor.startup) > MAX_STARTUP_ACTIONS:
        raise ValueError("too many startup actions")
    lines = [
        DESCRIPTOR_HEADER,
        _field("session_id", descriptor.session_id),
        _field("app_id", str(_positive_int(descriptor.app_id, "AppID"))),
        _field("is_shortcut", "1" if _strict_bool(descriptor.is_shortcut, "is_shortcut") else "0"),
        _field("ce_sha256", _sha(descriptor.ce_sha256)),
        _field("table_sha256", _sha(descriptor.table_sha256)),
        _field("table_path", descriptor.table_path),
        _field("target_process", target_process),
        _field("control_path", descriptor.control_path),
        _field("status_path", descriptor.status_path),
        _field("table_has_lua", "1" if _strict_bool(descriptor.table_has_lua, "table_has_lua") else "0"),
    ]
    seen_startup: set[tuple[int, str]] = set()
    for action in descriptor.startup:
        if action.kind not in {"active", "value"}:
            raise ValueError("unsupported startup action kind")
        _record_id(action.record_id)
        if action.kind == "active" and action.value not in {"0", "1"}:
            raise ValueError("startup active value must be '0' or '1'")
        startup_key = (action.record_id, action.kind)
        if startup_key in seen_startup:
            raise ValueError("duplicate startup action for MemoryRecord")
        seen_startup.add(startup_key)
        if action.proof and (action.kind != "active" or action.value != "1"):
            raise ValueError("startup proof eligibility requires an activation")
        lines.append("A\t{}\t{}\t{}\t{}".format(
            action.record_id, action.kind, percent_encode(action.value), "1" if action.proof else "0"))
    if len(descriptor.switch_off) > MAX_SWITCH_OFF_VALUES:
        raise ValueError("too many switch off values")
    owners = dict(descriptor.switch_off_owners)
    if len(owners) != len(descriptor.switch_off_owners) or not owners.keys() <= {record_id for record_id, _ in descriptor.switch_off}:
        raise ValueError("switch off owner is repeated or has no switch off value")
    seen_switch: set[int] = set()
    for record_id, value in descriptor.switch_off:
        _record_id(record_id)
        if record_id in seen_switch:
            raise ValueError("duplicate switch off value for MemoryRecord")
        seen_switch.add(record_id)
        if not value or utf8_len(value) > MAX_RUNTIME_COMMAND_VALUE_BYTES:
            raise ValueError("switch off value is empty or too large")
        line = "S\t{}\t{}".format(record_id, percent_encode(value))
        if record_id in owners:
            line += "\t{}".format(_record_id(owners[record_id]))
        lines.append(line)
    return _bounded_lines(lines)


def parse_descriptor(data: bytes) -> SessionDescriptor:
    lines = _decode_lines(data, DESCRIPTOR_HEADER)
    fields: dict[str, str] = {}
    startup: list[StartupAction] = []
    switch_off: list[tuple[int, str]] = []
    switch_off_owners: list[tuple[int, int]] = []
    seen_startup: set[tuple[int, str]] = set()
    seen_switch: set[int] = set()
    for line in lines[1:]:
        parts = line.split("\t")
        if parts[0] == "F" and len(parts) == 3:
            key = parts[1]
            if key in fields:
                raise ValueError(f"duplicate descriptor field: {key}")
            fields[key] = percent_decode(parts[2])
        elif parts[0] == "A" and len(parts) in (4, 5):
            rid = _parse_int(parts[1], "MemoryRecord ID", allow_zero=True, max_value=0x7FFFFFFF)
            kind = parts[2]
            if kind not in {"active", "value"}:
                raise ValueError("unsupported startup action kind")
            value = percent_decode(parts[3])
            if kind == "active" and value not in {"0", "1"}:
                raise ValueError("startup active value must be '0' or '1'")
            # A session prepared by an earlier build states no eligibility. Such
            # a session is retired as stale rather than launched, so the only
            # thing the absent column costs is advisory proof.
            proof = len(parts) == 5 and parts[4] == "1"
            if len(parts) == 5 and parts[4] not in {"0", "1"}:
                raise ValueError("startup proof eligibility must be '0' or '1'")
            if proof and (kind != "active" or value != "1"):
                raise ValueError("startup proof eligibility requires an activation")
            startup_key = (rid, kind)
            if startup_key in seen_startup:
                raise ValueError("duplicate startup action for MemoryRecord")
            seen_startup.add(startup_key)
            startup.append(StartupAction(rid, kind, value, (), proof))
            if len(startup) > MAX_STARTUP_ACTIONS:
                raise ValueError("too many startup actions")
        elif parts[0] == "S" and len(parts) in (3, 4):
            rid = _parse_int(parts[1], "MemoryRecord ID", allow_zero=True, max_value=0x7FFFFFFF)
            value = percent_decode(parts[2])
            if not value:
                raise ValueError("switch off value is empty")
            if rid in seen_switch:
                raise ValueError("duplicate switch off value for MemoryRecord")
            seen_switch.add(rid)
            switch_off.append((rid, value))
            if len(parts) == 4:
                switch_off_owners.append((rid, _parse_int(parts[3], "MemoryRecord ID", allow_zero=True, max_value=0x7FFFFFFF)))
            if len(switch_off) > MAX_SWITCH_OFF_VALUES:
                raise ValueError("too many switch off values")
        else:
            raise ValueError("invalid descriptor line")
    required = {"session_id", "app_id", "ce_sha256", "table_sha256", "table_path", "target_process", "control_path", "status_path"}
    allowed = required | {"is_shortcut", "table_has_lua"}
    if not required.issubset(fields) or not set(fields).issubset(allowed):
        raise ValueError("descriptor fields are incomplete or unknown")
    _uuid(fields["session_id"])
    app_id = _parse_int(fields["app_id"], "AppID", allow_zero=False, max_value=0xFFFFFFFF)
    target_process = _process_name(fields["target_process"], "target process")
    for field_name in ("table_path", "control_path", "status_path"):
        _wine_z_protocol_path(fields[field_name], field_name)
    # By name: this carries optional fields now, and a positional call here is
    # one dataclass field away from handing a value to whatever was declared
    # beside it.
    return SessionDescriptor(
        session_id=fields["session_id"],
        app_id=app_id,
        ce_sha256=_sha(fields["ce_sha256"]),
        table_sha256=_sha(fields["table_sha256"]),
        table_path=fields["table_path"],
        target_process=target_process,
        control_path=fields["control_path"],
        status_path=fields["status_path"],
        startup=tuple(startup),
        is_shortcut=None if "is_shortcut" not in fields else _parse_bool(fields["is_shortcut"], "is_shortcut"),
        switch_off=tuple(switch_off),
        switch_off_owners=tuple(switch_off_owners),
        table_has_lua=None if "table_has_lua" not in fields else _parse_bool(fields["table_has_lua"], "table_has_lua"),
    )


def render_control(commands: Iterable[RuntimeCommand]) -> bytes:
    items = list(commands)
    if len(items) > MAX_COMMANDS:
        raise ValueError("too many runtime commands")
    lines = [CONTROL_HEADER]
    previous = -1
    for command in items:
        generation = _positive_int(command.generation, "generation", allow_zero=False)
        if generation <= previous:
            raise ValueError("runtime command generations must be strictly increasing")
        previous = generation
        _validate_runtime_command(command.kind, command.record_id, command.value, command.target_pid)
        rid = "-" if command.record_id is None else str(_record_id(command.record_id))
        value = "-" if command.value is None else percent_encode(command.value)
        if command.kind in {"query", "set_active", "set_value"} and command.record_id is None:
            raise ValueError("record command requires MemoryRecord ID")
        if command.kind in WHOLE_SESSION_COMMAND_KINDS and command.record_id is not None:
            raise ValueError(f"{command.kind} does not accept a MemoryRecord ID")
        if command.kind == "set_active" and command.value not in {"0", "1"}:
            raise ValueError("set_active value must be '0' or '1'")
        if command.kind == "set_value" and command.value is None:
            raise ValueError("set_value requires a value")
        if command.kind in {"query", "list_processes", "quiesce"} and command.value is not None:
            raise ValueError(f"{command.kind} does not accept a value")
        if command.kind == "retry_attach" and command.value is not None:
            _process_name(command.value, "retry_attach target")
        target_pid = "-" if command.target_pid is None else str(_positive_int(command.target_pid, "target PID"))
        lines.append(f"C\t{generation}\t{command.kind}\t{rid}\t{value}\t{target_pid}")
    return _bounded_lines(lines)


def parse_control(data: bytes) -> tuple[RuntimeCommand, ...]:
    lines = _decode_lines(data, CONTROL_HEADER)
    commands: list[RuntimeCommand] = []
    previous = -1
    for line in lines[1:]:
        parts = line.split("\t")
        if len(parts) != 6 or parts[0] != "C":
            raise ValueError("invalid control line")
        generation = _parse_int(parts[1], "generation", allow_zero=False, max_value=0x7FFFFFFF)
        if generation <= previous:
            raise ValueError("runtime command generations must be strictly increasing")
        previous = generation
        kind = parts[2]
        if kind not in RUNTIME_COMMAND_KINDS:
            raise ValueError("unsupported runtime command")
        rid = None if parts[3] == "-" else _parse_int(parts[3], "MemoryRecord ID", allow_zero=True, max_value=0x7FFFFFFF)
        value = None if parts[4] == "-" else percent_decode(parts[4])
        target_pid = None if parts[5] == "-" else _parse_int(parts[5], "target PID", allow_zero=False, max_value=0xFFFFFFFF)
        if kind in {"query", "set_active", "set_value"} and rid is None:
            raise ValueError("record command requires MemoryRecord ID")
        if kind in WHOLE_SESSION_COMMAND_KINDS and rid is not None:
            raise ValueError(f"{kind} does not accept a MemoryRecord ID")
        if kind == "set_active" and value not in {"0", "1"}:
            raise ValueError("set_active value must be '0' or '1'")
        if kind == "set_value" and value is None:
            raise ValueError("set_value requires a value")
        if kind in {"query", "list_processes", "quiesce"} and value is not None:
            raise ValueError(f"{kind} does not accept a value")
        if kind == "retry_attach" and value is not None:
            _process_name(value, "retry_attach target")
        _validate_runtime_command(kind, rid, value, target_pid)
        commands.append(RuntimeCommand(generation, kind, rid, value, target_pid))
        if len(commands) > MAX_COMMANDS:
            raise ValueError("too many runtime commands")
    return tuple(commands)


# Diagnostic fields an earlier bridge wrote that this one does not. They are
# accepted and ignored so a Cheat Engine that outlived a plugin update keeps a
# readable heartbeat: rejecting the whole status over one retired diagnostic
# turns a healthy session into "runtime protocol state is unreadable", which
# reads to a user as corruption and takes live control with it.
#
# `table_path_matches` was the path in CE's save dialog. It was only ever
# evidence about a table CE opened from its command line, which CE Decky no
# longer asks for; `table_load_state` is what there is to know now.
# Fields an earlier bridge published that this one no longer does. A status
# file left behind by a previous plugin version stays readable, so a stale
# session is reported as stale rather than as unparseable.
LEGACY_STATUS_FIELDS = frozenset({"table_path_matches", "windows_unsuppressed"})


def parse_status(data: bytes) -> RuntimeStatus:
    lines = _decode_lines(data, STATUS_HEADER)
    fields: dict[str, str] = {}
    results: list[RuntimeResult] = []
    startup_active_ids: list[int] = []
    seen_runtime_generations: set[int] = set()
    processes: list[tuple[int, str]] = []
    for line in lines[1:]:
        parts = line.split("\t")
        if parts[0] == "F" and len(parts) == 3:
            if parts[1] in fields:
                raise ValueError(f"duplicate status field: {parts[1]}")
            fields[parts[1]] = percent_decode(parts[2])
        elif parts[0] == "R" and len(parts) in {7, 8}:
            generation = _parse_int(parts[1], "generation", allow_zero=True, max_value=0x7FFFFFFF)
            if generation > 0:
                if generation in seen_runtime_generations:
                    raise ValueError("duplicate runtime result generation")
                seen_runtime_generations.add(generation)
            rid = None if parts[2] == "-" else _parse_int(parts[2], "MemoryRecord ID", allow_zero=True, max_value=0x7FFFFFFF)
            ok = _parse_bool(parts[3], "result ok")
            active = None if parts[4] == "-" else _parse_bool(parts[4], "result active")
            value = None if parts[5] == "-" else _bounded_decoded(percent_decode(parts[5]), "result value", MAX_STATUS_TEXT_BYTES)
            error = None if parts[6] == "-" else _bounded_decoded(percent_decode(parts[6]), "result error", MAX_STATUS_TEXT_BYTES)
            error_code = None if len(parts) == 7 or parts[7] == "-" else _runtime_error_code(parts[7])
            if ok and error_code is not None:
                raise ValueError("successful runtime result carries an error code")
            results.append(RuntimeResult(generation, rid, ok, active, value, error, error_code))
            if len(results) > MAX_STATUS_RESULTS:
                raise ValueError("status contains too many runtime results")
        elif parts[0] == "S" and len(parts) == 2:
            record_id = _parse_int(parts[1], "startup active record ID", allow_zero=True, max_value=0x7FFFFFFF)
            if record_id in startup_active_ids or len(startup_active_ids) >= 1:
                raise ValueError("invalid startup active summary")
            startup_active_ids.append(record_id)
        elif parts[0] == "P" and len(parts) == 3:
            pid = _parse_int(parts[1], "PID", allow_zero=False, max_value=0xFFFFFFFF)
            name = _process_display_name(percent_decode(parts[2]), "process name")
            processes.append((pid, name))
            if len(processes) > MAX_STATUS_PROCESSES:
                raise ValueError("status contains too many process rows")
        else:
            raise ValueError("invalid status line")
    required = {"session_id", "app_id", "ce_sha256", "table_sha256", "descriptor_sha256", "heartbeat_ms", "attached", "target_process", "opened_process_id"}
    optional = {"focus_capability", "focus_error", "focus_discovery_attempts", "focus_candidates", "focus_attempts", "focus_successes", "focus_reason", "address_list_count", "table_load_state", "table_load_error", "table_load_route", "bridge_phase", "window_suppressions", "table_reopens_skipped", "table_reopens_passed", "unsuppressed_sweeps", "window_over_game", "dialogs_dismissed", "last_dialog", "game_restores", "game_activations", "minimized_query", "restore_capability", "restore_error", "startup_state", "startup_completed", "startup_total", "target_bits", "modules_from_ce", "modules_filled", "modules_differing", "module_fill_error"}
    if not required.issubset(fields) or set(fields) - required - optional - LEGACY_STATUS_FIELDS:
        raise ValueError("status fields are incomplete or unknown")
    attached = _parse_bool(fields["attached"], "attached")
    opened_process_id = _parse_int(fields["opened_process_id"], "opened process ID", allow_zero=True, max_value=0xFFFFFFFF)
    if attached != (opened_process_id > 0):
        raise ValueError("runtime status attach/PID state is inconsistent")
    return RuntimeStatus(
        session_id=_uuid(fields["session_id"]),
        app_id=_parse_int(fields["app_id"], "AppID", allow_zero=False, max_value=0xFFFFFFFF),
        ce_sha256=_sha(fields["ce_sha256"]),
        table_sha256=_sha(fields["table_sha256"]),
        descriptor_sha256=_sha(fields["descriptor_sha256"]),
        heartbeat_ms=_parse_int(fields["heartbeat_ms"], "heartbeat", allow_zero=True, max_value=0x7FFFFFFFFFFFFFFF),
        attached=attached,
        target_process=_process_name(fields["target_process"], "target process"),
        opened_process_id=opened_process_id,
        results=tuple(results),
        processes=tuple(processes),
        address_list_count=None if "address_list_count" not in fields else _parse_int(
            fields["address_list_count"], "AddressList count", allow_zero=True, max_value=0x7FFFFFFF
        ),
        table_load_state=None if "table_load_state" not in fields else _table_load_state(
            fields["table_load_state"]
        ),
        table_load_error=None if "table_load_error" not in fields else _bounded_decoded(
            fields["table_load_error"], "table load error", MAX_STATUS_TEXT_BYTES
        ),
        table_load_route=None if "table_load_route" not in fields else _table_load_route(
            fields["table_load_route"]
        ),
        bridge_phase=None if "bridge_phase" not in fields else _bridge_phase(fields["bridge_phase"]),
        window_suppressions=None if "window_suppressions" not in fields else _parse_int(
            fields["window_suppressions"], "window suppression count", allow_zero=True, max_value=0x7FFFFFFF
        ),
        table_reopens_skipped=None if "table_reopens_skipped" not in fields else _parse_int(
            fields["table_reopens_skipped"], "skipped reopen count", allow_zero=True, max_value=0x7FFFFFFF
        ),
        table_reopens_passed=None if "table_reopens_passed" not in fields else _parse_int(
            fields["table_reopens_passed"], "passed reopen count", allow_zero=True, max_value=0x7FFFFFFF
        ),
        unsuppressed_sweeps=None if "unsuppressed_sweeps" not in fields else _parse_int(
            fields["unsuppressed_sweeps"], "unsuppressed sweep count", allow_zero=True, max_value=0x7FFFFFFF
        ),
        window_over_game=None if "window_over_game" not in fields else _parse_bool(
            fields["window_over_game"], "window over game"
        ),
        dialogs_dismissed=None if "dialogs_dismissed" not in fields else _parse_int(
            fields["dialogs_dismissed"], "dismissed dialog count", allow_zero=True, max_value=0x7FFFFFFF
        ),
        last_dialog=None if "last_dialog" not in fields else _bounded_decoded(
            fields["last_dialog"], "dismissed dialog caption", MAX_STATUS_TEXT_BYTES
        ),
        focus_capability=None if "focus_capability" not in fields else _bounded_decoded(fields["focus_capability"], "focus capability", MAX_STATUS_TEXT_BYTES),
        focus_error=None if "focus_error" not in fields else _bounded_decoded(fields["focus_error"], "focus error", MAX_STATUS_TEXT_BYTES),
        startup_active_ids=tuple(startup_active_ids),
        focus_discovery_attempts=None if "focus_discovery_attempts" not in fields else _parse_int(fields["focus_discovery_attempts"], "focus discovery attempts", allow_zero=True, max_value=20),
        focus_candidates=None if "focus_candidates" not in fields else _parse_int(fields["focus_candidates"], "focus_candidates", allow_zero=True, max_value=0x7FFFFFFF),
        focus_attempts=None if "focus_attempts" not in fields else _parse_int(fields["focus_attempts"], "focus_attempts", allow_zero=True, max_value=0x7FFFFFFF),
        focus_successes=None if "focus_successes" not in fields else _parse_int(fields["focus_successes"], "focus_successes", allow_zero=True, max_value=0x7FFFFFFF),
        focus_reason=None if "focus_reason" not in fields else _focus_reason(fields["focus_reason"]),
        game_activations=None if "game_activations" not in fields else _parse_int(
            fields["game_activations"], "game activation count", allow_zero=True, max_value=0x7FFFFFFF
        ),
        game_restores=None if "game_restores" not in fields else _parse_int(
            fields["game_restores"], "game restore count", allow_zero=True, max_value=0x7FFFFFFF
        ),
        restore_error=None if "restore_error" not in fields else _bounded_decoded(
            fields["restore_error"], "restore error", MAX_STATUS_TEXT_BYTES
        ),
        restore_capability=None if "restore_capability" not in fields else _restore_capability(
            _bounded_decoded(fields["restore_capability"], "restore capability", MAX_STATUS_TEXT_BYTES)
        ),
        minimized_query=None if "minimized_query" not in fields else _minimized_query(
            _bounded_decoded(fields["minimized_query"], "minimized-state query", MAX_STATUS_TEXT_BYTES)
        ),
        startup_state=None if "startup_state" not in fields else _startup_state(fields["startup_state"]),
        startup_completed=None if "startup_completed" not in fields else _parse_int(
            fields["startup_completed"], "startup completed count", allow_zero=True, max_value=MAX_STARTUP_ACTIONS,
        ),
        startup_total=None if "startup_total" not in fields else _parse_int(
            fields["startup_total"], "startup action count", allow_zero=True, max_value=MAX_STARTUP_ACTIONS,
        ),
        target_bits=None if "target_bits" not in fields else _target_bits(fields["target_bits"]),
        modules_from_ce=None if "modules_from_ce" not in fields else _parse_int(
            fields["modules_from_ce"], "Cheat Engine module count", allow_zero=True, max_value=MAX_STATUS_MODULES,
        ),
        modules_filled=None if "modules_filled" not in fields else _parse_int(
            fields["modules_filled"], "filled module count", allow_zero=True, max_value=MAX_STATUS_MODULES,
        ),
        modules_differing=None if "modules_differing" not in fields else _parse_int(
            fields["modules_differing"], "differing module count", allow_zero=True, max_value=MAX_STATUS_MODULES,
        ),
        module_fill_error=None if "module_fill_error" not in fields else _bounded_decoded(
            fields["module_fill_error"], "module fill error", MAX_STATUS_TEXT_BYTES
        ),
    )


# `failed` alone could not distinguish a startup that put the game back from one
# that left an earlier action - very often an enclosing script the user never
# chose - still applied. Older bridges only ever report the first three.
STARTUP_STATES = frozenset({"applied", "pending", "failed", "failed_rolled_back", "failed_partial"})
STARTUP_FAILURE_STATES = frozenset({"failed", "failed_rolled_back", "failed_partial"})


# Whether the bridge has this session's exact table in Cheat Engine's address
# list. Absent in status written by an earlier bridge, which relied on Cheat
# Engine opening the table named on its command line.
TABLE_LOAD_STATES = frozenset({"loaded", "pending", "failed"})


def _table_load_state(value: str) -> str:
    if value not in TABLE_LOAD_STATES:
        raise ValueError("table load state is invalid")
    return value


# How the bridge opened the session's table. `approved` carries the exact-SHA
# execution authorization the user gave in Review into Cheat Engine's own load,
# so the table's Lua script runs and Cheat Engine never asks; `prompted` is the
# older path form, which asks, and whose question is a modal form no one can
# reach over a running game.
TABLE_LOAD_ROUTES = frozenset({"approved", "prompted"})


def _table_load_route(value: str) -> str:
    if value not in TABLE_LOAD_ROUTES:
        raise ValueError("table load route is invalid")
    return value


# Whether the bridge has finished its own synchronous bootstrap.
BRIDGE_PHASES = frozenset({"starting", "ready"})


def _bridge_phase(value: str) -> str:
    if value not in BRIDGE_PHASES:
        raise ValueError("bridge phase is invalid")
    return value


# Which call the bridge proved can answer "is this window minimized", or that
# none can. A game is asked to come back only on a positive answer from one of
# these, so an unrecognised value must not read as a working capability: it
# would suppress the panel's own account of why a game was left dark. Absent in
# status written by an earlier bridge, and before the proof has been made.
MINIMIZED_QUERY_VALUES = frozenset({"user32.IsIconic", "IsIconic", "unavailable"})


# Where establishing the restore capability stopped. `ready` is the only value
# that means a game pushed aside can be asked back; `no-window` and
# `symbols-unresolved` are the two that can still become `ready` without a new
# session, because both are Cheat Engine still starting rather than a refusal.
RESTORE_CAPABILITY_VALUES = frozenset({
    "ready", "no-local-call", "no-window", "symbols-unresolved",
    "iconic-unanswered", "iconic-disagrees", "no-post",
})


def _focus_reason(value: str) -> str:
    if value not in {"idle", "detached", "unavailable", "no-window", "ambiguous", "already-foreground", "owner-changed", "confirmed", "call-error", "refused", "unconfirmed"}:
        raise ValueError("invalid focus reason")
    return value


# The bridge walks at most this many modules of a game, its own bound.
MAX_STATUS_MODULES = 1024


def _target_bits(value: str) -> int:
    if value not in {"32", "64"}:
        raise ValueError("target word size is invalid")
    return int(value)


def _restore_capability(value: str) -> str:
    if value not in RESTORE_CAPABILITY_VALUES:
        raise ValueError("restore capability is invalid")
    return value


def _minimized_query(value: str) -> str:
    if value not in MINIMIZED_QUERY_VALUES:
        raise ValueError("minimized-state query is invalid")
    return value


def _startup_state(value: str) -> str:
    if value not in STARTUP_STATES:
        raise ValueError("startup state is invalid")
    return value


def _runtime_error_code(value: str) -> str:
    allowed = {
        "record_missing", "target_detached", "address_list_unavailable",
        "record_read_failed", "mutation_failed", "attach_failed",
        # Cheat Engine accepted the change, finished, and the record is still
        # not in the requested state. Distinguished from the undifferentiated
        # failure because it is the one a user can act on.
        "activation_rejected",
        # The same record, from a game that had closed by the time it came back:
        # what the user is told then is about the game, not about the table.
        "target_exited",
        # A switch-on refused because Cheat Engine resolved the record's own
        # address to nothing, typically a module it cannot find in the game:
        # about where the cheat points, not about a pattern this build lacks.
        "address_unresolved",
        # A quiesce that could not put every record down. Its own code because
        # what follows from it is not a failure of the stop: the stop proceeds
        # either way, and this is the record of what was left switched on in a
        # game that is about to lose the Cheat Engine that could have undone it.
        "quiesce_unsettled",
        # A record command that arrived while this session's own cheats were
        # being switched off for a stop. Refused rather than performed: the
        # stop kills Cheat Engine when the quiesce answers, so a cheat switched
        # on behind it is one whose `[DISABLE]` never runs.
        "quiesce_in_progress",
    }
    if value not in allowed:
        raise ValueError("runtime result error code is invalid")
    return value


def render_status(status: RuntimeStatus) -> bytes:
    if len(status.results) > MAX_STATUS_RESULTS:
        raise ValueError("status contains too many runtime results")
    if len(status.processes) > MAX_STATUS_PROCESSES:
        raise ValueError("status contains too many process rows")
    if status.attached != (status.opened_process_id > 0):
        raise ValueError("runtime status attach/PID state is inconsistent")
    _process_name(status.target_process, "target process")
    lines = [
        STATUS_HEADER,
        _field("session_id", _uuid(status.session_id)),
        _field("app_id", str(_positive_int(status.app_id, "AppID"))),
        _field("ce_sha256", _sha(status.ce_sha256)),
        _field("table_sha256", _sha(status.table_sha256)),
        _field("descriptor_sha256", _sha(status.descriptor_sha256)),
        _field("heartbeat_ms", str(_positive_int(status.heartbeat_ms, "heartbeat", allow_zero=True))),
        _field("attached", "1" if status.attached else "0"),
        _field("target_process", status.target_process),
        _field("opened_process_id", str(_positive_int(status.opened_process_id, "opened process ID", allow_zero=True))),
    ]
    if status.address_list_count is not None:
        lines.append(_field("address_list_count", str(_positive_int(
            status.address_list_count, "AddressList count", allow_zero=True
        ))))
    if status.table_load_state is not None:
        lines.append(_field("table_load_state", _table_load_state(status.table_load_state)))
    if status.bridge_phase is not None:
        lines.append(_field("bridge_phase", _bridge_phase(status.bridge_phase)))
    if status.table_load_route is not None:
        lines.append(_field("table_load_route", _table_load_route(status.table_load_route)))
    if status.table_load_error is not None:
        lines.append(_field("table_load_error", _bounded_decoded(
            status.table_load_error, "table load error", MAX_STATUS_TEXT_BYTES
        )))
    if status.window_suppressions is not None:
        lines.append(_field("window_suppressions", str(_positive_int(
            status.window_suppressions, "window suppression count", allow_zero=True
        ))))
    for name, label in (
        ("table_reopens_skipped", "skipped reopen count"), ("table_reopens_passed", "passed reopen count"),
    ):
        value = getattr(status, name)
        if value is not None:
            lines.append(_field(name, str(_positive_int(value, label, allow_zero=True))))
    if status.unsuppressed_sweeps is not None:
        lines.append(_field("unsuppressed_sweeps", str(_positive_int(
            status.unsuppressed_sweeps, "unsuppressed sweep count", allow_zero=True
        ))))
    if status.window_over_game is not None:
        lines.append(_field("window_over_game", "1" if status.window_over_game else "0"))
    if status.dialogs_dismissed is not None:
        lines.append(_field("dialogs_dismissed", str(_positive_int(
            status.dialogs_dismissed, "dismissed dialog count", allow_zero=True
        ))))
    if status.last_dialog is not None:
        lines.append(_field("last_dialog", _bounded_decoded(
            status.last_dialog, "dismissed dialog caption", MAX_STATUS_TEXT_BYTES
        )))
    if status.minimized_query is not None:
        lines.append(_field("minimized_query", _minimized_query(status.minimized_query)))
    if status.restore_capability is not None:
        lines.append(_field("restore_capability", _restore_capability(status.restore_capability)))
    if status.restore_error is not None:
        lines.append(_field("restore_error", status.restore_error))
    if len(status.startup_active_ids) > 1 or len(set(status.startup_active_ids)) != len(status.startup_active_ids):
        raise ValueError("invalid startup active summary")
    for record_id in status.startup_active_ids:
        lines.append(f"S\t{_record_id(record_id)}")
    for name in ("focus_capability", "focus_error"):
        value = getattr(status, name)
        if value is not None:
            lines.append(_field(name, value))
    for name in ("focus_discovery_attempts", "focus_candidates", "focus_attempts", "focus_successes"):
        value = getattr(status, name)
        if value is not None:
            lines.append(_field(name, str(_positive_int(value, name, allow_zero=True))))
    if status.focus_reason is not None:
        lines.append(_field("focus_reason", _focus_reason(status.focus_reason)))
    if status.game_activations is not None:
        lines.append(_field("game_activations", str(_positive_int(
            status.game_activations, "game activation count", allow_zero=True
        ))))
    if status.game_restores is not None:
        lines.append(_field("game_restores", str(_positive_int(
            status.game_restores, "game restore count", allow_zero=True
        ))))
    if status.startup_state is not None:
        lines.append(_field("startup_state", _startup_state(status.startup_state)))
    if status.startup_completed is not None:
        lines.append(_field("startup_completed", str(_positive_int(status.startup_completed + 1, "startup completed count") - 1)))
    if status.startup_total is not None:
        lines.append(_field("startup_total", str(_positive_int(status.startup_total + 1, "startup action count") - 1)))
    if status.target_bits is not None:
        lines.append(_field("target_bits", str(_target_bits(str(status.target_bits)))))
    for name, label in (
        ("modules_from_ce", "Cheat Engine module count"), ("modules_filled", "filled module count"),
        ("modules_differing", "differing module count"),
    ):
        value = getattr(status, name)
        if value is not None:
            if value > MAX_STATUS_MODULES:
                raise ValueError(f"{label} is too large")
            lines.append(_field(name, str(_positive_int(value, label, allow_zero=True))))
    if status.module_fill_error is not None:
        lines.append(_field("module_fill_error", _bounded_decoded(
            status.module_fill_error, "module fill error", MAX_STATUS_TEXT_BYTES
        )))
    seen_runtime_generations: set[int] = set()
    for result in status.results:
        generation = _positive_int(result.generation, "generation", allow_zero=True)
        if generation > 0:
            if generation in seen_runtime_generations:
                raise ValueError("duplicate runtime result generation")
            seen_runtime_generations.add(generation)
        rid = "-" if result.record_id is None else str(_record_id(result.record_id))
        active = "-" if result.active is None else ("1" if result.active else "0")
        value_text = None if result.value is None else _bounded_decoded(result.value, "result value", MAX_STATUS_TEXT_BYTES)
        error_text = None if result.error is None else _bounded_decoded(result.error, "result error", MAX_STATUS_TEXT_BYTES)
        error_code = "-" if result.error_code is None else _runtime_error_code(result.error_code)
        if result.ok and result.error_code is not None:
            raise ValueError("successful runtime result carries an error code")
        value = "-" if value_text is None else percent_encode(value_text)
        error = "-" if error_text is None else percent_encode(error_text)
        lines.append(f"R\t{generation}\t{rid}\t{'1' if result.ok else '0'}\t{active}\t{value}\t{error}\t{error_code}")
    for pid, name in status.processes:
        bounded_name = _process_display_name(name, "process name")
        lines.append(f"P\t{_positive_int(pid, 'PID')}\t{percent_encode(bounded_name)}")
    return _bounded_lines(lines)


def _validate_runtime_command(kind: str, record_id: int | None, value: str | None, target_pid: int | None = None) -> None:
    if kind not in RUNTIME_COMMAND_KINDS:
        raise ValueError("unsupported runtime command")
    if record_id is not None:
        _record_id(record_id)
    if value is not None and not isinstance(value, str):
        raise ValueError("runtime command value must be a string or null")
    if value is not None and utf8_len(value, "runtime command value") > MAX_RUNTIME_COMMAND_VALUE_BYTES:
        raise ValueError("runtime command value is too long")
    if kind in {"query", "set_active", "set_value"} and record_id is None:
        raise ValueError("record command requires MemoryRecord ID")
    if kind == "query" and value is not None:
        raise ValueError("query does not accept a value")
    if kind == "set_active" and value not in {"0", "1"}:
        raise ValueError("set_active value must be '0' or '1'")
    if kind == "set_value" and value is None:
        raise ValueError("set_value requires an explicit string value")
    if kind in WHOLE_SESSION_COMMAND_KINDS and record_id is not None:
        raise ValueError(f"{kind} does not accept a MemoryRecord ID")
    if kind in {"list_processes", "quiesce"} and value is not None:
        raise ValueError(f"{kind} does not accept a value")
    if kind == "retry_attach" and value is not None:
        _process_name(value, "retry_attach target")
    if target_pid is not None:
        _positive_int(target_pid, "target PID")
    if kind == "retry_attach":
        if target_pid is not None and value is None:
            raise ValueError("exact-PID retry_attach requires an expected process basename")
    elif target_pid is not None:
        raise ValueError(f"{kind} does not accept a target PID")


def _bounded_decoded(value: str, field: str, max_bytes: int, *, single_line: bool = False) -> str:
    if len(value.encode("utf-8")) > max_bytes:
        raise ValueError(f"{field} is too long")
    if single_line and any(ch in value for ch in ("\x00", "\r", "\n")):
        raise ValueError(f"{field} contains forbidden control characters")
    return value


def _process_display_name(value: str, field: str) -> str:
    if not isinstance(value, str) or not value or utf8_len(value, field) > MAX_STATUS_PROCESS_NAME_BYTES:
        raise ValueError(f"{field} is invalid")
    normalized = unicodedata.normalize("NFC", value)
    if normalized != value:
        raise ValueError(f"{field} must use canonical Unicode normalization")
    if (
        any(ch in value for ch in ("\x00", "\r", "\n"))
        or any(unicodedata.category(ch) in {"Cc", "Cf"} for ch in value)
        or any(unicodedata.bidirectional(ch) in {"RLE", "LRE", "RLO", "LRO", "PDF", "RLI", "LRI", "FSI", "PDI"} for ch in value)
    ):
        raise ValueError(f"{field} contains unsafe display controls")
    return value


def _process_name(value: str, field: str) -> str:
    value = _process_display_name(value, field)
    if "/" in value or "\\" in value or not value.lower().endswith(".exe"):
        raise ValueError(f"{field} must be a basename ending in .exe")
    return value


def percent_encode(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("protocol value must be a string")
    out: list[str] = []
    for byte in utf8_bytes(value, "protocol value"):
        out.append(chr(byte) if byte in _SAFE else f"%{byte:02X}")
    return "".join(out)


def percent_decode(value: str) -> str:
    data = bytearray()
    index = 0
    while index < len(value):
        char = value[index]
        if char == "%":
            if index + 2 >= len(value) or not re.fullmatch(r"[0-9A-Fa-f]{2}", value[index + 1:index + 3]):
                raise ValueError("invalid percent encoding")
            data.append(int(value[index + 1:index + 3], 16))
            index += 3
            continue
        code = ord(char)
        if code > 0x7F or code not in _SAFE:
            raise ValueError("unescaped protocol character")
        data.append(code)
        index += 1
    try:
        return bytes(data).decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("protocol value is not valid UTF-8") from exc


def wine_z_path(path: Path) -> str:
    resolved = path.expanduser().resolve()
    if not resolved.is_absolute():
        raise ValueError("Wine Z path requires an absolute POSIX path")
    return "Z:" + str(resolved).replace("/", "\\")


def _effective_startup_preferences(profile: GameProfile) -> list[StartupPreference]:
    """Merge explicit startup settings with optional last-confirmed runtime state.

    Explicit startup preferences remain backward-compatible. When autoload is enabled,
    the exact-SHA remembered state overlays the same record IDs. This never maps IDs
    across table hashes because ProfileStore restores remembered state per exact SHA.
    """
    if not profile.autoload_enabled:
        return list(profile.startup)
    return _effective_preferences(profile.startup, profile.remembered, profile.configured_values)


def _startup_chosen(profile: GameProfile) -> dict[int, str]:
    """What was remembered or set beside each record, before a typed value goes over it.

    A switch that had a field until 0.9.40 can carry both a number typed there
    and the key its toggle was last left at, and the merge keeps only the
    number. Which of them is the answer is settled with the table at hand, in
    `_startup_value`, which is why both reach it.
    """
    merged = _effective_preferences(profile.startup, profile.remembered) if profile.autoload_enabled else profile.startup
    return {item.record_id: item.value for item in merged if item.value is not None}


def _startup_configured(profile: GameProfile) -> dict[int, str]:
    """The values typed in Configure cheats, which startup reads beside the merge.

    Kept apart from the merged preferences because an off record's value there is
    whatever it held last, while one of these is what the user typed for it, and
    only the second is written for a record startup leaves off.
    """
    # An explicit startup value with no switch state was set to be written at
    # startup by the legacy `set_startup_preference` call, which is as much the
    # user's choice as a typed one, so it is held to the same rule.
    typed = {
        item.record_id: item.value for item in profile.startup
        if item.active is None and item.value is not None
    }
    if not profile.autoload_enabled:
        return typed
    return typed | {item.record_id: item.value for item in profile.configured_values}


def _enclosing_script_ids(control, controls: dict[int, object]) -> list[int]:
    """IDs of the scripts this record sits inside, outermost first.

    A Cheat Engine record inside a script does not exist until that script has
    run, so restoring a remembered child without its parents restores nothing.
    Found by where they sit rather than by what they are called: two sibling
    scripts may both be called `Enable`, and the child of the second is not
    created by the first.

    A script that only attaches Cheat Engine to the game is not one of them:
    it creates nothing, so nothing inside it needs it, and starting it for one
    opens a process by name that can be another than the exact one attached.
    """
    found: list[int] = []
    structure = tuple(control.structure)
    for depth in range(1, len(structure)):
        prefix = structure[:depth]
        for candidate_id, candidate in controls.items():
            if candidate_id == control.id or tuple(candidate.structure) != prefix:
                continue
            if candidate.kind == "group" or candidate.group_header:
                continue
            # Only a script creates what is inside it. A value with records
            # under it creates none of them, and switching it on to reach one
            # froze a cheat nobody asked for.
            if candidate.kind == "script" and not getattr(candidate, "attach_only", False):
                found.append(candidate_id)
            break
    return found


def _detached_owner_id(control: object, controls: dict[int, object]) -> int | None:
    """The script that allocates this record's address, where the table files the record outside it."""
    owner_id = getattr(control, "owner_script_id", None)
    owner = controls.get(owner_id)
    if owner is None or getattr(control, "kind", None) == "script" or getattr(owner, "kind", None) != "script":
        return None
    place = tuple(owner.structure)
    return None if tuple(control.structure)[:len(place)] == place else owner_id


def _needed_script_ids(control: object, controls: dict[int, object], ambiguous: set[int]) -> list[int]:
    """Every script that has to run for this record to exist and for its address to resolve, each after what it needs.

    Two dependencies and not one. The scripts around a record create it, and
    the script that allocates its address makes that address one, and a table
    files a flag beside its script or inside another as readily as under it.
    A script stands at no address, so the owner itself needs only the scripts
    around it, and nothing here can lead back to where it started. An owner
    whose ID two records answer to is not one this can switch on, and is left
    out rather than refused (`_with_needed_scripts`).
    """
    owner_id = _detached_owner_id(control, controls)
    owner = [] if owner_id is None or owner_id in ambiguous else [*_enclosing_script_ids(controls[owner_id], controls), owner_id]
    return list(dict.fromkeys([*owner, *_enclosing_script_ids(control, controls)]))


def _scripts_behind_a_setting(control: object, controls: dict[int, object]) -> list[int]:
    """Every script that has to be running for a value to be written to this record while it is off.

    The scripts around it, whose setting it is, and the one that allocates its
    address wherever that sits: under the first alone the record is there and
    stands at nothing, or at what the allocating script's last run left behind.
    None is ever started for such a write. An owner that cannot be switched on
    by ID is still named, so the write is left out rather than sent on a guess.
    Empty for a record no script encloses, which is a cheat of its own.
    """
    enclosing = _enclosing_script_ids(control, controls)
    owner_id = getattr(control, "owner_script_id", None)
    if not enclosing or owner_id is None or owner_id in enclosing:
        return enclosing
    around = _enclosing_script_ids(controls[owner_id], controls) if owner_id in controls else []
    return list(dict.fromkeys([*enclosing, *around, owner_id]))


def _with_needed_scripts(
    preferences: list[StartupPreference],
    controls: dict[int, object],
    ambiguous: set[int],
) -> list[StartupPreference]:
    """Switch on the scripts every record this selection switches on needs.

    Only for a record it switches on. A value or an off key on a flag of a
    script nobody asked for is no reason to start that script.

    Review note (static review 2026-12-20, F13): the review asked that a flag
    whose owner cannot be resolved be refused before anything is written. Not
    followed, decided by the agent in that round for the maintainer to confirm.
    Where two scripts place the name, nothing says which of them, or whether
    either, gives the address: a third script or the table's Lua may. Where the
    owner is one script whose ID another record of the table shares, it cannot
    be switched on by ID at all, and a cheat remembered on before 0.9.40 would
    then refuse every startup of its game from a row Configure cheats does not
    draw, which no user could answer. In both no script is started for the
    owner, the flag goes as it did before 0.9.40, and Cheat Engine's own answer
    stands. An enclosing script that cannot be addressed is still refused: a
    record under one is never drawn, so it cannot have been chosen.
    """
    by_id = {item.record_id: item for item in preferences}
    for preference in preferences:
        if preference.active is not True:
            continue
        control = controls.get(preference.record_id)
        if control is None:
            continue
        for ancestor_id in _needed_script_ids(control, controls, ambiguous):
            if ancestor_id in ambiguous:
                # The record cannot be created without this script, and the
                # script cannot be addressed: two MemoryRecords in this exact
                # table share its ID, so no command names one of them. Skipping
                # it left a plan that reads as acceptable and then waits for a
                # child Cheat Engine will never materialize, with the timeout
                # blamed on the child. A dependency that cannot be addressed
                # makes the plan invalid, and says which record it was.
                raise ValueError(
                    f"startup MemoryRecord {preference.record_id} needs enclosing script "
                    f"{ancestor_id}, which is ambiguous in exact table SHA"
                )
            existing = by_id.get(ancestor_id)
            if existing is None:
                by_id[ancestor_id] = StartupPreference(ancestor_id, True, None)
            elif existing.active is not True:
                by_id[ancestor_id] = StartupPreference(ancestor_id, True, existing.value)
    return [by_id[key] for key in sorted(by_id)]


def _without_orphan_off_preferences(
    preferences: list[StartupPreference],
    controls: dict[int, object],
) -> list[StartupPreference]:
    """Drop switch-off intent for records this startup will never materialize.

    A record created by a script exists only while that script runs. Remembering
    "off" for one - which `Disable all` used to do for the whole table - made
    the next Auto-load wait for a MemoryRecord that could not appear and then
    report the entire startup as failed, even though every cheat really was off.
    Switching a record off that is already absent is a no-op, so the safe plan
    is the one that never asks for it.
    """
    active_ids = {item.record_id for item in preferences if item.active is True}
    kept: list[StartupPreference] = []
    for preference in preferences:
        if preference.active is not False or preference.value is not None:
            kept.append(preference)
            continue
        control = controls.get(preference.record_id)
        if control is None:
            kept.append(preference)
            continue
        ancestors = _enclosing_script_ids(control, controls)
        if ancestors and not all(ancestor in active_ids for ancestor in ancestors):
            continue
        kept.append(preference)
    return kept


def effective_startup_plan(profile: GameProfile, inspection: TableInspection) -> list[StartupAction]:
    """The exact actions a session prepared from this profile would carry.

    Persistence used to budget the fields a profile stores, but the descriptor is
    built from an expansion of them: enclosing scripts a remembered record needs
    are added here and were never counted, so a profile could be accepted as
    within budget and then make every launch impossible. This is the one
    authority both sides use.
    """
    return _startup_actions(
        _effective_startup_preferences(profile), inspection, _startup_configured(profile), _startup_chosen(profile),
    )


def outside_read_only_list(control, value: str) -> bool:
    """True when this value is one the record's read-only list does not declare."""
    return bool(getattr(control, "dropdown_read_only", False)) and value not in {item[0] for item in control.dropdown_values}


def stored_values_outside_read_only_lists(profile: GameProfile, inspection: TableInspection) -> list[dict[str, object]]:
    """Each value this profile holds that its record's read-only list does not declare.

    Never written by the plan above. Named so a launch can log what it left out:
    such a value was typed while every list still took one, and a report about
    a cheat that stopped doing what it did is answered from that line.
    """
    controls = {control.id: control for control in inspection.controls if control.id is not None}
    found: list[dict[str, object]] = []
    stored = (
        [("startup", item.record_id, item.value) for item in profile.startup]
        + [("remembered", item.record_id, item.value) for item in profile.remembered]
        + [("configured", item.record_id, item.value) for item in profile.configured_values]
    )
    for source, record_id, value in stored:
        control = controls.get(record_id)
        if value is not None and control is not None and outside_read_only_list(control, value):
            found.append({"source": source, "record_id": record_id, "value": value})
    return found


def _held_off_switch_preferences(
    preferences: list[StartupPreference],
    controls: dict[int, object],
    ambiguous: set[int],
) -> list[StartupPreference]:
    """Write the off value to every switch a script would switch on by itself.

    A table's Auto Assembler script declares its own defaults, and one real table
    declares 22 of its 24 flags as on. Auto-load enables that script because a
    remembered cheat needs it, and everything else the script declares comes on
    with it while the panel counts the one cheat that was asked for. The panel
    holds those off for a press it makes itself; without this the next session
    puts them straight back.

    Sorted after the activation it belongs to by the ordering below, because a
    record created by a script has a deeper path than the script and does not
    exist until it has run. These count against the same startup budget as
    everything else, which is what bounds a script with thousands of flags under
    it; no table in the sampled corpus carries a tenth of that.
    """
    return [
        StartupPreference(record_id=record_id, active=None, value=_switch_off_value(control))
        for record_id, control in _settled_defaults(preferences, controls, ambiguous)[0].items()
    ]


def _settled_defaults(
    preferences: list[StartupPreference], controls: dict[int, object], ambiguous: set[int],
) -> tuple[dict[int, object], dict[int, object]]:
    """The switches a script brings on that startup writes off, and the ones it leaves on.

    One flag a table lists twice is one flag: it is written through one of its
    records, and it is not left on because another of them was not written.
    """
    held: dict[int, object] = {}
    left: dict[int, object] = {}
    for record_id, control in _script_default_switches(preferences, controls, ambiguous).items():
        writes = _switch_off_value(control) is not None and _materializes(control, controls, preferences)
        kept = held if writes else left
        # Only a record placed beside another can be one already kept, which
        # keeps a script with thousands of flags from comparing every pair.
        if _storage(control) is None or not any(_storage(other) == _storage(control) for other in kept.values()):
            kept[record_id] = control
    return held, {
        record_id: control for record_id, control in left.items()
        if _storage(control) is None or not any(_holds_all_of(other, control) for other in held.values())
    }


def _storage(control: object) -> tuple[str, int, int] | None:
    return getattr(control, "storage", None)


def _shares_storage(one: object, other: object) -> bool:
    """Whether these two records read and write some of the same memory."""
    first, second = _storage(one), _storage(other)
    return (first is not None and second is not None and first[0] == second[0]
            and first[1] <= second[2] and second[1] <= first[2])


def _holds_all_of(one: object, other: object) -> bool:
    """Whether what is written at the first of these records is all the second one reads."""
    return _shares_storage(one, other) and one.storage[1] <= other.storage[1] and other.storage[2] <= one.storage[2]


def _materializes(control: object, controls: dict[int, object], preferences: list[StartupPreference]) -> bool:
    """Whether every script this record sits inside is one the plan switches on.

    The script that allocates a flag and the scripts that create its record are
    two prerequisites, not one: a table can file a flag inside an unrelated
    script, and starting the allocating one gives the flag its value without
    creating the record. A write to that record waits for something that never
    appears and rolls back the whole startup, so such a flag is not written;
    its value is still on, so it is named instead. No script is started for
    this: holding a default off is hygiene, and a script nobody chose is not.
    """
    on = {preference.record_id for preference in preferences if preference.active is True}
    return all(script_id in on for script_id in _enclosing_script_ids(control, controls))


def _script_default_switches(
    preferences: list[StartupPreference],
    controls: dict[int, object],
    ambiguous: set[int],
) -> dict[int, object]:
    """Every switch a script this plan starts declares on and nobody named.

    The candidates both halves of the rule are drawn from: the ones held off
    and the ones left on, so the two cannot disagree about which is which.

    Named means this plan does something to the switch: switches it on, or
    writes it a value, through its own record or through another that stands in
    the same memory. A table lists one flag twice, and writing it off at the
    second switches off what was chosen at the first. A switch remembered off
    with no key, which is what one that went off with its script is remembered
    as, is named and does nothing:
    making the record inactive releases a freeze and leaves the script's own
    on value in the game. Skipping it for being named switched the cheat the
    user had switched off back on whenever another cheat started its script.

    Only a script declares defaults. A value with records under it allocates
    nothing and runs nothing, so switching one on is no reason to touch the
    flags it happens to hold.
    """
    named = {
        preference.record_id for preference in preferences
        if preference.active is True or preference.value is not None
    }
    settled = [controls[record_id] for record_id in named if _storage(controls.get(record_id)) is not None]
    switched_on = [
        control
        for preference in preferences
        if preference.active is True
        and (control := controls.get(preference.record_id)) is not None
        and getattr(control, "kind", None) == "script"
    ]
    found: dict[int, object] = {}
    for script in switched_on:
        # The script whose start brings this flag's default, as the inspector
        # attributes it: the nearest script declaring it above the record, or
        # the one script allocating it where the record sits elsewhere. Never
        # by name, because a sibling script with the same name brings its own
        # flags; and by place only for a record with no attribution at all.
        script_at = tuple(getattr(script, "structure", ()))
        for record_id, control in controls.items():
            # A record whose ID this table uses twice is refused for the plan it
            # is named in, and this must not name one: an addition of ours would
            # then refuse a whole Auto-load the user's own selection could run.
            if record_id in named or record_id in ambiguous or control is script:
                continue
            at = tuple(getattr(control, "structure", ()))
            owner = getattr(control, "owner_script_id", None)
            inside = len(at) > len(script_at) and at[:len(script_at)] == script_at
            if (owner != getattr(script, "id", None)) if owner is not None else not inside:
                continue
            if _switch_off_key(control) is None or getattr(control, "declared_default", None) != control.switch_on_value:
                continue
            if any(_shares_storage(control, other) for other in settled):
                continue
            found[record_id] = control
    return found


def startup_left_on(profile: GameProfile, inspection: TableInspection) -> tuple[int, ...]:
    """The cheats a session prepared from this profile leaves switched on unasked.

    The other half of `_held_off_switch_preferences`, from the same candidates
    and the same plan: a script startup starts declares these on, and their
    code was not read as surviving being written off, so startup does not
    write them and they run in the game while the panel counts only what the
    user chose. Whoever said the startup succeeded owes the user these names.
    """
    expanded, controls, ambiguous = _startup_expansion(
        _effective_startup_preferences(profile), inspection, _startup_configured(profile), _startup_chosen(profile),
    )
    return tuple(sorted(_settled_defaults(expanded, controls, ambiguous)[1]))


def switch_off_values(inspection: TableInspection) -> tuple[tuple[int, str], ...]:
    """The key that switches each of this table's on/off records off.

    Every record the panel would draw as a switch, whatever its script declares
    and whoever switched it on: the stop has to put down what is on, not what
    was planned. A script record is not one of these - switching it off runs the
    table's own `[DISABLE]`, which is the restore, and writing a value at it
    would be writing to the script's own line rather than to the game.

    A MemoryRecord ID this table uses twice is left out entirely, counted over
    every record rather than over the switches alone: the off key is looked up
    by ID, so an ID shared with any other record means the key that came back
    could belong to that one, and a stop that writes the wrong value into the
    game is worse than one that only releases the freeze.

    A flag that lives in memory one of the table's own scripts allocates is
    here only where its code was read and found to survive being written off.
    The stop has another way to put that one back: the table's own `[DISABLE]`
    removes the patch and the allocation the flag gated. Releasing the record
    and letting the script do the rest is the same outcome without the write
    that can hand the game an offset where it expects an address. A switch whose
    address the game itself owns has no such script behind it, and it still
    needs its off value written or it stays on in the game - wherever the table
    happens to file it. Which of the two a record is comes from its address,
    never from its place in the list: a table groups a plain `game.exe+10`
    switch under a script as readily as the script's own flags, and asking the
    nesting left that switch at its on value after a stop that reported
    success.

    Nor one whose script the stop reaches first. It goes deepest first, so a
    flag filed shallower than the script that allocates it outlives its own
    address, and a write there can only fail and leave a game that was put back
    reported as one to restart. That script's `[DISABLE]` is what puts it down.

    Bounded, and the bound drops the rest rather than refusing the session: what
    a record past it loses is the write after the release, which is what every
    record got before this existed.

    The panel's **Disable all** writes these same keys and no others, handed to
    it with the inspection: a switch this leaves out is released there too, so
    a flag whose off write was not proven safe is never written by either.
    """
    seen: dict[int, int] = {}
    by_id: dict[int, object] = {}
    for control in inspection.controls:
        if control.id is not None:
            seen[control.id] = seen.get(control.id, 0) + 1
            by_id.setdefault(control.id, control)
    found: dict[int, str] = {}
    order: list[tuple[bool, bool, int]] = []
    for control in inspection.controls:
        record_id = control.id
        if record_id is None or seen[record_id] > 1:
            continue
        if control.group_header or control.has_assembler_script:
            continue
        if control.script_owned and control.switch_off_is_safe is not True:
            continue
        owner = by_id.get(_detached_owner_id(control, by_id))
        if owner is not None and len(owner.structure) > len(control.structure):
            continue
        off = _switch_off_key(control)
        if off is not None:
            found[record_id] = off
            order.append((not control.script_owned, control.switch_source != "list", record_id))
    # What the bound drops is a write after a release, so it is dropped last
    # where the record is most surely a cheat: a flag a script of the table
    # allocates, then one its author wrote an on/off list for. A table can
    # carry thousands of one-bit fields of the game's own data beside them.
    kept = (record_id for _owned, _list, record_id in sorted(order)[:MAX_SWITCH_OFF_VALUES])
    return tuple(sorted((record_id, found[record_id]) for record_id in kept))


def switch_off_owners(inspection: TableInspection) -> tuple[tuple[int, int], ...]:
    """The script each flag of `switch_off_values` stands in the memory of, where one of the table's allocates it.

    The stop asks for it at the moment it would write: a script can be off
    already with its flag still on, wherever the table files the flag, and what
    the record reads then is nothing or somebody else's. A flag the inspector
    named no script for stands on the nearest one around it, which is where it
    was found safe to write.
    """
    by_id: dict[int, object] = {}
    for control in inspection.controls:
        if control.id is not None:
            by_id.setdefault(control.id, control)
    found = []
    for record_id, _off in switch_off_values(inspection):
        control = by_id[record_id]
        if not control.script_owned:
            continue
        around = _enclosing_script_ids(control, by_id)
        owner_id = control.owner_script_id if control.owner_script_id is not None else around[-1] if around else None
        if owner_id is not None:
            found.append((record_id, owner_id))
    return tuple(found)


def script_switch_ids(inspection: TableInspection) -> tuple[int, ...]:
    """The on/off records that stand in memory one of the table's scripts allocates.

    What **Disable all** may put back to off although its toggle already says
    off: such a flag is on because a script brought it on or because a cheat
    was released at its on value, and nothing but a cheat reads it. A record in
    the game's own memory holding its on value is as likely the game's own
    state, an item unlocked or a quest completed, and is put back only where
    the user switched it themselves, which the panel knows.
    """
    return tuple(sorted({
        control.id for control in inspection.controls
        if control.id is not None and control.script_owned and _switch_off_key(control) is not None
    }))


def _switch_off_value(control: object) -> str | None:
    """The off key of a switch this record's own script declares as on.

    Only a flag the script declares: its address is a symbol that script
    allocates, so the record resolves once the script has run. Holding off a
    record whose address some other script owns would ask startup for one that
    cannot resolve, and a startup action that fails rolls the whole plan back -
    which would make this hygiene cost the user the cheats they asked for.

    And only a flag whose own code was read and found to survive being written
    off. A hook can turn a pointer into an offset, test the flag and hand the
    game back the offset on the branch taken when it is off; the game dies
    minutes later with nothing to say a table was involved. Apply already leaves
    such a flag alone, and an Auto-load that wrote it anyway would make the
    guarantee depend on which of the two put the cheats on. What was not
    established stays on, and the panel is what names it.
    """
    if getattr(control, "switch_off_is_safe", False) is not True:
        return None
    if getattr(control, "declared_default", None) != getattr(control, "switch_on_value", None):
        return None
    return _switch_off_key(control)


def _switch_off_key(control: object) -> str | None:
    """The key that switches this record off, when it is a switch at all."""
    if not getattr(control, "switch_on_value", None):
        return None
    return getattr(control, "switch_off_value", None) or None


def _startup_expansion(
    preferences: Iterable[StartupPreference], inspection: TableInspection,
    configured: dict[int, str] | None = None, chosen: dict[int, str] | None = None,
) -> tuple[list[StartupPreference], dict[int, object], set[int]]:
    """The preferences a startup plan acts on, before the switches it holds off.

    Each carries the value that will be written and no other, so whoever asks
    what this plan already does to a record is not told of a write that a later
    step leaves out.
    """
    controls = {}
    ambiguous: set[int] = set()
    for control in inspection.controls:
        if control.id is None:
            continue
        if control.id in controls:
            ambiguous.add(control.id)
        else:
            controls[control.id] = control
    # A table author's own "attach to the game" record is machinery, not a
    # cheat: CE Decky has attached to the exact process long before a startup
    # plan runs, and switching it on re-opens that process by name, which can
    # move Cheat Engine off the exact PID it was given. A profile written before
    # this was recognised can still remember one as active, and replaying it
    # every Auto-load is the one thing it must not do. It stays switchable by
    # hand from the picker, where the user is present to see what happened.
    kept = [
        preference for preference in preferences
        if not getattr(controls.get(preference.record_id), "attach_only", False)
    ]
    expanded = _without_orphan_off_preferences(
        _without_values_nothing_reads(_with_needed_scripts(kept, controls, ambiguous), controls, configured or {}),
        controls,
    )
    expanded = [
        preference if (control := controls.get(preference.record_id)) is None
        else replace(preference, value=_startup_value(
            control, preference, (configured or {}).get(preference.record_id), (chosen or {}).get(preference.record_id),
        ))
        for preference in expanded
    ]
    return _without_writes_under_what_is_on(expanded, controls), controls, ambiguous


def _without_writes_under_what_is_on(
    preferences: list[StartupPreference], controls: dict[int, object],
) -> list[StartupPreference]:
    """Drop the value of each record left off whose memory a record switched on holds.

    Cheat Engine freezes what is switched on, so a number written once through
    another record of the same flag either comes straight back or, for the
    moment between, switches off the cheat that was chosen. It is the off key
    of a record remembered off beside the one chosen since, or a number typed
    for it, and both stay in the profile.
    """
    on = [
        controls[item.record_id] for item in preferences
        if item.active is True and _storage(controls.get(item.record_id)) is not None
    ]
    kept: list[StartupPreference] = []
    for preference in preferences:
        control = controls.get(preference.record_id)
        if preference.active is True or preference.value is None or not any(_shares_storage(control, other) for other in on):
            kept.append(preference)
        elif preference.active is not None:
            kept.append(replace(preference, value=None))
    return kept


def same_written_value(left: str, right: str) -> bool:
    """Whether two spellings are one number, as the panel compares them (`sameWrittenValue`).

    Cheat Engine answers in the record's own notation, so the `0` typed for a
    record reads back `00000000` or `0.0`, and the `ff` typed for one shown as
    hexadecimal reads back `000000FF`. Compared as text with the padding and
    the case of its digits dropped rather than through a number, which would
    call two different 64-bit values the same.
    """
    def plain(text: str) -> str:
        text = text.strip()
        digits = re.fullmatch(r"(-?)0*([0-9]+?)(?:\.([0-9]*?)0*)?", text)
        if digits is None:
            hexadecimal = re.fullmatch(r"0*([0-9A-Fa-f]+)", text)
            return hexadecimal.group(1).lower() if hexadecimal else text
        number = digits.group(2) + (f".{digits.group(3)}" if digits.group(3) else "")
        return number if number == "0" else digits.group(1) + number

    return plain(left) == plain(right)


def _startup_value(
    control: object, preference: StartupPreference, typed: str | None, chosen: str | None,
) -> str | None:
    """The value startup writes for this record, with the table's own answer first.

    A record switched on whose value the table settles gets that value whatever
    the profile holds: the one entry of a read-only list, and a switch's on key.
    An activation with nothing written freezes whatever the game holds, and one
    beside the off key freezes the cheat off while it reads as on.

    Except a switch that was a field until 0.9.40 and was frozen at a number
    typed there: freezing a flag at `0` is how such a cheat was kept off. That
    stands until its toggle is used, which leaves the on key in `chosen` and
    decides from then on, over the number still typed in the profile. What was
    remembered beside such a freeze is what Cheat Engine read back, in the
    record's own notation, so the two are compared as the numbers they are.

    A value outside a read-only list was stored before this list was read as
    read-only, when any value could be typed into it, and is never written.
    Refusing it refused every Apply and every Auto-load of the table over one
    record the panel no longer offers a way to edit.
    """
    if preference.active is True:
        if (only := _sole_listed_value(control)) is not None:
            return only
        if on := getattr(control, "switch_on_value", None):
            frozen_at_a_typed_number = (
                getattr(control, "switch_source", None) not in (None, "list")
                and typed is not None and (chosen is None or same_written_value(chosen, typed))
                and not same_written_value(typed, on) and not outside_read_only_list(control, typed)
            )
            return typed if frozen_at_a_typed_number else on
    value = preference.value
    return None if value is not None and outside_read_only_list(control, value) else value


def _sole_listed_value(control: object) -> str | None:
    """The one value a read-only list with a single entry ever takes, as the panel reads it."""
    values = getattr(control, "dropdown_values", ())
    return values[0][0] if getattr(control, "dropdown_read_only", False) and len(values) == 1 else None


def _without_values_nothing_reads(
    preferences: list[StartupPreference],
    controls: dict[int, object],
    configured: dict[int, str],
) -> list[StartupPreference]:
    """Keep a value write only for a record this startup switches on or runs a script for.

    A value is written at startup for two reasons and no others: the record is
    switched on, so the value is what it holds; or the user typed it, and every
    script the record sits inside, and the one that allocates its address
    where the table files it elsewhere, is switched on by this same startup, so the
    value is that script's setting, which the script reads whether or not the
    record itself is frozen. Anything else wrote game memory for a cheat that
    stays off: a value typed for later, or one left beside an off record, became
    a write on every launch, and under a script this startup leaves off it was a
    write to a record that does not exist, which failed the whole Auto-load. The
    value stays in the profile either way; only the startup write is dropped.

    A record startup leaves off under scripts it runs, whether remembered off or
    with no switch state of its own, gets the value typed for it in Configure
    cheats (`configured`), and nothing when none was typed. The value remembered
    beside it is what Cheat Engine last read there: for a cheat switched off,
    what it held while it was on, and for a player's stat, the number it had
    last session, so replaying it because the script runs wrote memory nobody
    chose and put the game back where it was. A
    switch takes no typed value, because its value is its toggle and its on key
    is the cheat on, except one drawn with a field before it was known to be a
    switch (`_typed_for_startup`); what an off switch keeps is its off key: under scripts this
    startup runs, or on a switch no script creates or allocates, which is there
    to be written whatever else startup does.

    Review note (static review 2026-10-21, F5): the maintainer narrowed the live
    unfrozen-write exception on 2026-11-01 to this function's own rule. A live
    edit of a record left off is written once, unfrozen, only as a setting of
    scripts that are all running (`readByRunningScripts` in `uiModel.ts`, which
    finds them as `_enclosing_script_ids` does); a cheat of its own waits for it
    to be switched on, and nothing is frozen that was not itself switched on.

    Review note (static review 2026-10-22, N2): the review asked that a value
    cheat switched off receive no startup write while a sibling keeps its script
    running. Followed for the value read back beside off; not for the value typed
    in Configure cheats, by the maintainer's decision on 2026-10-23: a script's
    setting is often remembered off, and dropping its typed value at Auto-load
    left the script running on its own default. The typed value is written once,
    unfrozen, only under scripts this startup runs; with none typed, nothing is.
    The maintainer extended that on 2026-11-01 to a record with no switch state
    of its own, whose read-back was still being replayed.
    """
    on = {item.record_id for item in preferences if item.active is True}
    kept: list[StartupPreference] = []
    for preference in preferences:
        if preference.active is True:
            kept.append(preference)
            continue
        control = controls.get(preference.record_id)
        if control is None:
            # Not this rule's to judge: the plan below refuses a record the
            # exact table does not have, by name.
            kept.append(preference)
            continue
        enclosing = _enclosing_script_ids(control, controls)
        behind = _scripts_behind_a_setting(control, controls)
        running = bool(behind) and all(script_id in on for script_id in behind)
        off = _switch_off_key(control)
        off_key = (
            preference.value is not None and off is not None and same_written_value(preference.value, off)
            and not _kept_as_a_number(control, preference)
        )
        if off_key:
            preference = replace(preference, value=off)
        if preference.active is not True and not off_key:
            typed = _typed_for_startup(control, preference, configured.get(preference.record_id))
            if running and typed is not None:
                kept.append(replace(preference, value=typed))
            elif preference.value is None:
                kept.append(preference)
            elif preference.active is False:
                kept.append(replace(preference, value=None))
            # With no switch state of its own and nothing typed for it, what is
            # left is a read-back, and it is not written: replaying it put back
            # the number the game held last session over the one it holds now.
            continue
        if (preference.active is None or off_key) and running:
            kept.append(preference)
            continue
        # A switch no script creates and whose address the game owns exists
        # whenever the game does, so its off key is always addressable. Making
        # it inactive alone releases a freeze and leaves it at whatever the
        # game holds, which for a flag written on is the cheat still running.
        if off_key and not enclosing and not getattr(control, "script_owned", False):
            kept.append(preference)
            continue
        # A flag filed beside the script that allocates it exists once that
        # script has run, so its off key is written where startup runs it, and
        # after it; where it does not, there is nothing to write to.
        owner = getattr(control, "owner_script_id", None)
        if off_key and not enclosing and owner is not None and owner in on:
            kept.append(preference)
            continue
        if preference.active is not None:
            kept.append(replace(preference, value=None))
    return kept


def _kept_as_a_number(control: object, preference: StartupPreference) -> bool:
    """Whether a switch that is not on is startup's to treat as the number it was drawn as.

    Until 0.9.40 only a record with an on/off list of its own was a switch, and
    the rest were fields. One whose toggle was never touched still is one here:
    what a profile holds for it was typed or read back, and a `0` read back is
    not somebody's choice of off. Nor is the off key written for one standing
    in the game's own memory: there `0` may be an item still locked or a quest
    still open, and the game's own answer since is the one that is right. A
    flag a script allocates starts at whatever that script declares, so its off
    key is written like any other switch's.
    """
    return (
        getattr(control, "switch_source", None) not in (None, "list")
        and (preference.active is None or not getattr(control, "script_owned", False))
    )


def _typed_for_startup(control: object, preference: StartupPreference, typed: str | None) -> str | None:
    """The value typed for a record that is not on, where it still says what the user wants.

    A switch with a list of its own never had a field, so nothing typed for it
    means anything. For any other switch the typed value is the answer until
    its toggle is touched, and from then on only where the two agree. The one
    value of a read-only list is what its toggle writes for on, so touched and
    off it has none.
    """
    off = _switch_off_key(control)
    if off is None:
        return typed if preference.active is None or _sole_listed_value(control) is None else None
    if getattr(control, "switch_source", None) == "list":
        return None
    return typed if preference.active is None or typed is not None and same_written_value(typed, off) else None


def _startup_actions(
    preferences: Iterable[StartupPreference], inspection: TableInspection,
    configured: dict[int, str] | None = None, chosen: dict[int, str] | None = None,
) -> list[StartupAction]:
    expanded, controls, ambiguous = _startup_expansion(preferences, inspection, configured, chosen)
    actions: list[StartupAction] = []
    # A held-off key joins what the plan already asks of that record, such as
    # making it inactive, so one record carries one value write and at most one
    # activation rather than two preferences for the same ID.
    by_id = {preference.record_id: preference for preference in expanded}
    for held in _held_off_switch_preferences(expanded, controls, ambiguous):
        existing = by_id.get(held.record_id)
        by_id[held.record_id] = held if existing is None else replace(existing, value=held.value)
    expanded = [by_id[key] for key in sorted(by_id)]
    for preference in expanded:
        if preference.record_id in ambiguous:
            raise ValueError(f"startup MemoryRecord {preference.record_id} is ambiguous in exact table SHA")
        control = controls.get(preference.record_id)
        if control is None:
            raise ValueError(f"startup MemoryRecord {preference.record_id} is not present in exact table SHA")
        if control.kind == "group" or control.group_header:
            raise ValueError(f"startup MemoryRecord {preference.record_id} is a presentation-only group header")
        if preference.value is not None:
            actions.append(StartupAction(
                preference.record_id, "value", preference.value, control.path, structure=control.structure,
            ))
        if preference.active is not None:
            actions.append(StartupAction(
                preference.record_id, "active", "1" if preference.active else "0", control.path, structure=control.structure,
            ))
    kind_rank = {"value": 0, "active": 1}
    actions.sort(key=lambda item: (len(item.path), tuple(part.casefold() for part in item.path), item.structure, kind_rank[item.kind], item.record_id))
    actions = _after_detached_owners(actions, controls)
    # An activation with another activation of this plan nested inside it, or on
    # a flag it allocates, is the script that cheat needs, not the cheat:
    # switching it on proves nothing on its own. What is left is what a successful startup may prove.
    activations = [action for action in actions if action.kind == "active" and action.value == "1"]
    needed = {
        action.record_id for action in activations
        if any(len(other.structure) > len(action.structure) and other.structure[:len(action.structure)] == action.structure
               for other in activations)
    } | {_detached_owner_id(controls[action.record_id], controls) for action in activations}
    eligible = {action.record_id for action in activations} - needed
    return [
        replace(action, proof=True) if action.kind == "active" and action.value == "1" and action.record_id in eligible else action
        for action in actions
    ]


def _after_detached_owners(actions: list[StartupAction], controls: dict[int, object]) -> list[StartupAction]:
    """Move each action on a flag outside its own script to just after what it needs.

    Order by place puts a record after the scripts that create it, and never
    after a script beside it or elsewhere in the table, and a flag the table
    files outside the script that allocates it does not resolve until that
    script has run. What it needs is that script and every script it sits
    inside, so it goes after the last of those to start; sorted by place
    alone, its write could land first and fail the whole startup.
    """
    position: dict[int, int] = {}
    for action in actions:
        if action.kind == "active" and action.value == "1":
            position.setdefault(action.record_id, len(position))
    if not position:
        return actions
    started = list(position)
    moving: list[tuple[int, StartupAction]] = []
    kept: list[StartupAction] = []
    for action in actions:
        control = controls.get(action.record_id)
        owner = getattr(control, "owner_script_id", None)
        needs = [owner] + _enclosing_script_ids(control, controls) if control is not None and owner is not None else []
        if owner is None or owner == action.record_id or owner not in position or owner in needs[1:]:
            kept.append(action)
            continue
        last = max(position[script_id] for script_id in needs if script_id in position)
        moving.append((started[last], action))
    if not moving:
        return actions
    ordered: list[StartupAction] = []
    placed: set[int] = set()
    for action in kept:
        ordered.append(action)
        if action.kind == "active" and action.value == "1":
            for index, (after, moved) in enumerate(moving):
                if after == action.record_id and index not in placed:
                    placed.add(index)
                    ordered.append(moved)
    # What waits on a script that was itself moved has no anchor among the
    # actions kept in place. It goes last rather than nowhere: every script it
    # needs has started by then, and an action this dropped would be a choice
    # the startup silently never made.
    ordered.extend(moved for index, (_, moved) in enumerate(moving) if index not in placed)
    return ordered


def _wine_z_protocol_path(value: object, name: str) -> str:
    text = _required_string(value, name)
    if not text.startswith("Z:\\"):
        raise ValueError(f"{name} must use a Wine Z: path")
    return text

def _field(name: str, value: str) -> str:
    if not re.fullmatch(r"[a-z0-9_]+", name):
        raise ValueError("invalid protocol field name")
    return f"F\t{name}\t{percent_encode(value)}"


def _bounded_lines(lines: list[str]) -> bytes:
    data = ("\n".join(lines) + "\n").encode("utf-8")
    if len(data) > MAX_PROTOCOL_BYTES:
        raise ValueError("protocol payload exceeds size limit")
    return data


def _decode_lines(data: bytes, header: str) -> list[str]:
    if len(data) <= 0 or len(data) > MAX_PROTOCOL_BYTES:
        raise ValueError("protocol payload size is invalid")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("protocol payload is not UTF-8") from exc
    if "\r" in text or "\x00" in text:
        raise ValueError("protocol payload contains forbidden control characters")
    lines = text.splitlines()
    if not lines or lines[0] != header:
        raise ValueError("protocol header mismatch")
    if any(not line for line in lines[1:]):
        raise ValueError("empty protocol lines are not allowed")
    return lines


def _required_string(value: object, name: str) -> str:
    if not isinstance(value, str) or not value:
        raise ValueError(f"{name} must be a non-empty string")
    if "\x00" in value or "\r" in value or "\n" in value:
        raise ValueError(f"{name} contains forbidden control characters")
    if utf8_len(value, name) > 16 * 1024:
        raise ValueError(f"{name} is too long")
    return value


def _positive_int(value: object, name: str, *, allow_zero: bool = False) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{name} must be an integer")
    if value < (0 if allow_zero else 1):
        raise ValueError(f"{name} is out of range")
    return value


def _record_id(value: object) -> int:
    number = _positive_int(value, "MemoryRecord ID", allow_zero=True)
    if number > 0x7FFFFFFF:
        raise ValueError("MemoryRecord ID is out of range")
    return number


def _parse_int(text: str, name: str, *, allow_zero: bool, max_value: int) -> int:
    if not re.fullmatch(r"0|[1-9][0-9]*", text):
        raise ValueError(f"{name} is not a canonical decimal integer")
    value = int(text)
    if value < (0 if allow_zero else 1) or value > max_value:
        raise ValueError(f"{name} is out of range")
    return value


def _parse_bool(text: str, name: str) -> bool:
    if text == "1":
        return True
    if text == "0":
        return False
    raise ValueError(f"{name} must be 0 or 1")


def _strict_bool(value: object, name: str) -> bool:
    if not isinstance(value, bool):
        raise ValueError(f"{name} must be a boolean")
    return value


def _bounded_directory_children(path: Path, limit: int, error: str) -> list[Path]:
    if limit <= 0:
        raise ValueError("directory inventory limit must be positive")
    children: list[Path] = []
    # os.scandir yields entries lazily, so the limit applies before an attacker-
    # controlled directory can be materialized into an unbounded Python list.
    with os.scandir(path) as scan:
        for entry in scan:
            if len(children) >= limit:
                raise ValueError(error)
            children.append(Path(entry.path))
    return children


def _sha(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("SHA-256 identity must be a string")
    normalized = value.strip().lower()
    if not _SHA_RE.fullmatch(normalized):
        raise ValueError("SHA-256 identity must be 64 lowercase hexadecimal characters")
    return normalized


def _md5(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("MD5 identity must be a string")
    normalized = value.strip().lower()
    if not re.fullmatch(r"[0-9a-f]{32}", normalized):
        raise ValueError("MD5 identity must be 32 lowercase hexadecimal characters")
    return normalized


def _uuid(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("session_id must be a string UUID")
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError, TypeError) as exc:
        raise ValueError("session_id must be a UUID") from exc
    if str(parsed) != value:
        raise ValueError("session_id must use canonical UUID form")
    return value
