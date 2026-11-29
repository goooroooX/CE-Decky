"""Install one verified CE Decky archive, after this plugin has stopped existing.

Decky replaces the plugin tree and stops its backend as part of the install, so
the process that asks for the install cannot be that backend: it would be killed
in the middle of its own request and could never ask for the frontend reload
that follows. This module is therefore run as a detached child of the backend,
in its own session, and it outlives the plugin that started it.

It decides nothing. The archive it installs was chosen, downloaded and verified
against the release's own checksum file before it was spawned, and it verifies
that digest again off the disk it is about to hand to Decky, because the file
could otherwise have changed between the check and the install. A mismatch
installs nothing.

It leaves two things behind for the backend that comes after it: a result file
saying what happened, which that backend folds into the durable update record
and then deletes, and, when the install failed, the verified archive itself
where the user can reach it, so a failed automatic install still leaves a
working manual route.
"""

from __future__ import annotations

from hashlib import sha256
from pathlib import Path
import argparse
import json
import os
import shutil
import sys
import time

from .decky_control import (
    DEFAULT_DECKY_URL,
    DeckyWebSocket,
    DeckyWebSocketClosed,
    auth_token,
    install_and_confirm,
    loader_plugin_matches,
    next_request_id,
    request_frontend_reload,
)
from .loader_memory import LoaderMemoryGuard, LoaderReading

# What one install may cost before it is reported as not having finished.
INSTALL_TIMEOUT_SECONDS = 180.0
# How long Decky's own inventory may take to show the new version. Decky loads
# a replaced plugin more than once, so this is a wait on a settled answer
# rather than on the first one.
READBACK_TIMEOUT_SECONDS = 90.0
# Every poll is a fresh token and a fresh websocket to a loader that is in the
# middle of replacing this plugin, so the interval is what bounds how much this
# adds to it: about forty-five connections over the whole wait rather than the
# hundred and eighty a half-second interval made.
READBACK_POLL_SECONDS = 2.0
CONNECT_TIMEOUT_SECONDS = 10.0
# The longest this will hold before installing, to keep Steam's webhelper from
# being replaced twice inside Decky's own tolerance. Three replacements in a
# minute make Decky stop its own service on this project's device, and only
# root can start it again.
MAX_SPACING_WAIT_SECONDS = 120.0
MAX_LOG_BYTES = 256 * 1024


class _Log:
    """A bounded plain-text record of one install, written as it happens.

    Its own file, because the plugin's log belongs to a backend that is about
    to be stopped and replaced: anything written there during the install is
    written by a process Decky is in the middle of killing. The support bundle
    collects this file by name.
    """

    def __init__(self, path: Path | None) -> None:
        self.path = path
        self._written = 0

    def __call__(self, event: str, **fields: object) -> None:
        line = json.dumps(
            {"at": round(time.time(), 3), "event": event, **fields},
            separators=(",", ":"), sort_keys=True, default=str,
        )
        if self.path is None or self._written >= MAX_LOG_BYTES:
            return
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with self.path.open("a", encoding="utf-8") as handle:
                handle.write(line + "\n")
            self._written += len(line) + 1
        except OSError:
            # The install is what matters, and it is not failed over a log.
            self.path = None


class LoaderIncident(Exception):
    """Decky's loader exited or ran away; nothing more is asked of it."""

    def __init__(self, reading: LoaderReading) -> None:
        super().__init__(reading.describe())
        self.reading = reading

    def warning(self) -> str:
        """What the user is told, whether or not the install itself landed."""
        return (
            f"{self} while CE Decky was being updated, so CE Decky stopped asking it anything."
            " If the device slows down or stops responding, restart it."
        )[:400]


def _check_loader(guard: LoaderMemoryGuard, log: _Log, phase: str, *, quiet: bool = False) -> None:
    """Read the loader before asking it for anything, and stop on an incident.

    `quiet` is for the readback polls, which would otherwise write one line per
    poll; an incident is written whichever way this is asked.
    """
    reading = guard.read()
    if not quiet or reading.incident:
        log("update_runner.loader_memory", phase=phase, **reading.as_fields())
    if reading.incident:
        raise LoaderIncident(reading)


def _digest(path: Path) -> str:
    digest = sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _await_installed_version(
    decky_url: str, version: str, log: _Log, *, attempts: int = 0, guard: LoaderMemoryGuard | None = None,
) -> bool:
    """Whether Decky's own inventory settles on this version.

    Raises nothing but `LoaderIncident`, and that only when `guard` is given:
    every poll reads the loader first, and one that has exited or run away is
    not asked again.

    `attempts` bounds the ask by tries rather than by the wait above, for the
    one caller that is already on its way out: a failure being double checked
    against what actually got installed should cost a moment, not a minute.
    """
    deadline = time.monotonic() + READBACK_TIMEOUT_SECONDS
    tried = 0
    last: str | None = None
    while time.monotonic() < deadline and (attempts <= 0 or tried < attempts):
        tried += 1
        if guard is not None:
            _check_loader(guard, log, "readback", quiet=True)
        try:
            token = auth_token(decky_url, CONNECT_TIMEOUT_SECONDS)
            with DeckyWebSocket.connect(decky_url, token, CONNECT_TIMEOUT_SECONDS) as ws:
                # A drawn id, because this answer is what decides that the
                # install landed, and Decky's replies are not private to the
                # socket that asked for them.
                matches = loader_plugin_matches(ws, next_request_id())
            if len(matches) == 1 and matches[0].get("version") == version and matches[0].get("disabled") is not True:
                return True
            last = f"loader reports {len(matches)} entries, version {matches[0].get('version') if matches else None}"
        except (OSError, RuntimeError) as exc:
            last = str(exc)[:200]
        time.sleep(READBACK_POLL_SECONDS)
    log("update_runner.readback_unsettled", detail=last)
    return False


def _wait_out_spacing(not_before: float, log: _Log) -> None:
    owed = min(max(not_before - time.time(), 0.0), MAX_SPACING_WAIT_SECONDS)
    if owed <= 0:
        return
    log("update_runner.spacing_wait", seconds=round(owed, 1))
    time.sleep(owed)


def _preserve_for_manual_install(
    archive: Path, destination: Path | None, log: _Log, *, verified: bool,
) -> str | None:
    """Keep the verified archive where the user can install it by hand.

    The automatic route has just failed, and the bytes it failed with are known
    good: they carry the digest the release itself states. Throwing them away
    would leave the user with nothing but a download to repeat, so they are
    moved somewhere reachable and the path is reported. One file, replaced by
    the next attempt.

    `verified` is what separates that from the other failure. Bytes that did
    not match the release's digest are not an update, and offering them for a
    manual install would hand the user the one thing every check here exists to
    refuse. They are deleted instead.
    """
    if not verified:
        archive.unlink(missing_ok=True)
        return None
    if destination is None or not archive.is_file():
        return None
    try:
        destination.parent.mkdir(parents=True, exist_ok=True)
        if destination.is_symlink():
            destination.unlink()
        shutil.move(str(archive), str(destination))
        return str(destination)
    except OSError as exc:
        log("update_runner.preserve_failed", detail=str(exc)[:200])
        return None


def run(args: argparse.Namespace) -> dict[str, object]:
    log = _Log(Path(args.log) if args.log else None)
    archive = Path(args.archive)
    keep = Path(args.keep_on_failure) if args.keep_on_failure else None
    result: dict[str, object] = {
        # Who this is the outcome of. The backend that reads it may not be the
        # one that started this install, and a result can outlive the attempt
        # it belongs to, so it says which attempt it is rather than being taken
        # for whichever one is pending when it is found.
        "attempt": args.attempt,
        # What the archive it was given is. The backend proves the file it finds
        # afterwards against this, because one file is reused by every attempt.
        "digest": args.digest,
        "version": args.version,
        "finished_at": None,
        "ok": False,
        "error": None,
        "restart_requested": False,
        "archive_kept_at": None,
        # What was seen of Decky's loader when it was the reason this stopped
        # asking it anything, in the user's terms. Its own field, because an
        # install that had already landed is still a success the user has to
        # be told something about: the restart was not asked for, and the
        # loader it was not asked of may be about to take the device down.
        "loader_incident": None,
    }
    log("update_runner.started", attempt=args.attempt, version=args.version, archive=archive.name, pid=os.getpid())
    verified = False
    # Whether Decky was asked to install. Past this point a failure here is not
    # the same as an install that did not happen, and the two must not be
    # reported as one thing.
    requested = False
    try:
        # Read once here, before anything is asked of the loader, so every later
        # reading has the loader's own size before this install to compare with.
        # Inside the handler, because a runner that dies here writes no result.
        guard = LoaderMemoryGuard()
        if not archive.is_file() or archive.is_symlink():
            raise RuntimeError("the staged update archive is missing")
        observed = _digest(archive)
        if observed != args.digest:
            raise RuntimeError("the staged update archive no longer matches its verified digest")
        verified = True
        # Decky is handed a `file://` URI and opens the path inside it. A path
        # this cannot represent without percent-encoding is one the loader may
        # open somewhere else or not at all, so it is refused here, where the
        # archive can still be kept for a manual install, rather than discovered
        # as an install that silently did nothing.
        if archive.as_uri()[len("file://"):] != str(archive):
            raise RuntimeError(f"this path cannot be handed to Decky as a file URI: {archive}")
        _wait_out_spacing(args.not_before, log)
        _check_loader(guard, log, "before_install")
        token = auth_token(args.decky_url, CONNECT_TIMEOUT_SECONDS)
        started = time.monotonic()
        requested = True
        try:
            with DeckyWebSocket.connect(args.decky_url, token, INSTALL_TIMEOUT_SECONDS) as ws:
                install_and_confirm(ws, archive.as_uri(), args.version, args.digest, True)
            log("update_runner.install_replied", waited_ms=int((time.monotonic() - started) * 1000))
        except DeckyWebSocketClosed:
            # Decky routinely closes this socket while replacing the very
            # plugin that opened it. The inventory below is what says whether
            # the install happened, and it is the only thing that can.
            log("update_runner.install_socket_closed", waited_ms=int((time.monotonic() - started) * 1000))
        _check_loader(guard, log, "after_install")
        if not _await_installed_version(args.decky_url, args.version, log, guard=guard):
            raise RuntimeError("Decky did not report this plugin at the new version")
        result["ok"] = True
        # The restart is one more request of the loader, and the one that
        # replaces Steam's webhelper: it is not made of a loader that is failing.
        _check_loader(guard, log, "before_restart")
        try:
            token = auth_token(args.decky_url, CONNECT_TIMEOUT_SECONDS)
            with DeckyWebSocket.connect(args.decky_url, token, CONNECT_TIMEOUT_SECONDS) as ws:
                request_frontend_reload(ws)
            result["restart_requested"] = True
        except DeckyWebSocketClosed:
            # Decky closes the calling socket while performing this restart, so
            # a closed socket here is the ordinary outcome of a request that
            # was accepted.
            result["restart_requested"] = True
        except (OSError, RuntimeError) as exc:
            log("update_runner.restart_failed", detail=str(exc)[:200])
        # Read like every other phase, so a loader that exits or runs away
        # while the restart is being performed is a warning beside the success
        # rather than a line in this log alone. The restart already asked for
        # stays asked for.
        _check_loader(guard, log, "after_restart")
        archive.unlink(missing_ok=True)
    except LoaderIncident as incident:
        # Nothing more is asked of the loader: not the inventory once more, not
        # the restart. An install that had already settled stays a success,
        # because the new version is what is on disk; one that had not keeps its
        # verified archive for a manual install, like any other failure.
        log("update_runner.loader_incident", **incident.reading.as_fields())
        result["loader_incident"] = incident.warning()
        if result["ok"]:
            archive.unlink(missing_ok=True)
        else:
            result["error"] = incident.warning()
            result["archive_kept_at"] = _preserve_for_manual_install(archive, keep, log, verified=verified)
    except Exception as exc:  # noqa: BLE001 - every outcome is reported, never raised at a dead parent
        # A failure after Decky was asked is not proof that nothing was
        # installed: the request can be accepted and this process can still
        # fall over reading the answer. Ask the inventory once more before
        # reporting a failure, because reporting one for an install that landed
        # sends the user to install by hand what they already have.
        # The guard still applies: this is four more connections, and a loader
        # that has exited or run away since is asked none of them. Caught here
        # rather than let out, because escaping this handler writes no result.
        overtaken = False
        stopped: LoaderIncident | None = None
        if requested:
            try:
                overtaken = _await_installed_version(args.decky_url, args.version, log, attempts=4, guard=guard)
            except LoaderIncident as incident:
                log("update_runner.loader_incident", **incident.reading.as_fields())
                stopped = incident
        if overtaken:
            log("update_runner.failure_overtaken_by_install", detail=str(exc)[:200])
            result["ok"] = True
            result["error"] = None
            archive.unlink(missing_ok=True)
        elif stopped is not None:
            # The loader is the reason nothing more was asked, and what the
            # install first failed with stays beside it as the detail.
            result["loader_incident"] = stopped.warning()
            result["error"] = f"{stopped.warning()} The install had already failed: {str(exc)[:200]}"[:600]
            result["archive_kept_at"] = _preserve_for_manual_install(archive, keep, log, verified=verified)
        else:
            result["error"] = str(exc)[:400]
            result["archive_kept_at"] = _preserve_for_manual_install(archive, keep, log, verified=verified)
    result["finished_at"] = time.time()
    log(
        "update_runner.finished", ok=result["ok"], error=result["error"], restart=result["restart_requested"],
        loader_incident=result["loader_incident"] is not None,
    )
    _write_result(Path(args.result), result, log)
    return result


def _write_result(path: Path, result: dict[str, object], log: _Log) -> None:
    """Leave the outcome where the next backend will look for it.

    Written with a temporary file and a rename so the backend that reads it
    never sees half of it, and deliberately not through the update record the
    backend owns: the new backend is loading while this is finishing, and two
    writers of one file is how one of them loses what the other said.
    """
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        staging = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        staging.write_text(json.dumps({"schema": 1, **result}, sort_keys=True), encoding="utf-8")
        os.replace(staging, path)
    except OSError as exc:
        log("update_runner.result_not_written", detail=str(exc)[:200])


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Install one verified CE Decky archive through Decky's own loader.")
    parser.add_argument("--archive", required=True)
    parser.add_argument("--digest", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--result", required=True)
    parser.add_argument("--log")
    parser.add_argument("--keep-on-failure")
    parser.add_argument("--decky-url", default=DEFAULT_DECKY_URL)
    parser.add_argument("--not-before", type=float, default=0.0)
    parser.add_argument("--attempt", default=None)
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(list(sys.argv[1:] if argv is None else argv))
    return 0 if run(args)["ok"] else 1


if __name__ == "__main__":  # pragma: no cover - process entry point
    raise SystemExit(main())
