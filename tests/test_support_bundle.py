"""The archive a bug report is attached to.

Every case here is one thing a maintainer has to be able to rely on when the
device is not available: that the archive exists at all when part of the plugin
state is broken, that it says what it could not read, that it stays inside its
size budget, and that it does not carry a secret out to a public issue.
"""

from __future__ import annotations

from hashlib import sha256
from pathlib import Path
import json
import os
import logging
import threading
import zipfile

import pytest

from ce_decky import __version__
from ce_decky.catalog import CatalogService
from ce_decky.paths import PluginPaths
from ce_decky.service import PluginService
from ce_decky.support_bundle import (
    BUNDLE_PREFIX,
    MAX_RETAINED_BUNDLES,
    MAX_TOTAL_BYTES,
    create_support_bundle,
    managed_child,
    normalize_frontend_log,
    read_bounded,
)


CT_BYTES = (
    b'<CheatTable CheatEngineTableVersion="45"><CheatEntries>'
    b'<CheatEntry><ID>1</ID><Description>"Health"</Description>'
    b'<VariableType>4 Bytes</VariableType><Address>game.exe+10</Address></CheatEntry>'
    b'</CheatEntries></CheatTable>'
)


def _service(tmp_path: Path) -> tuple[PluginService, PluginPaths]:
    paths = PluginPaths.for_tests(tmp_path)
    service = PluginService(paths, logging.getLogger("support-bundle-test"))
    service.initialize()
    return service, paths


def _archive(result: dict[str, object]) -> zipfile.ZipFile:
    return zipfile.ZipFile(Path(str(result["path"])))


def test_runtime_import_diagnostics_reach_the_existing_bounded_log_member(tmp_path: Path):
    from ce_decky.activity_log import log_activity
    service, paths = _service(tmp_path)
    logger = logging.getLogger("runtime-support-bundle-test")
    handler = logging.FileHandler(paths.log_dir / "runtime.log", encoding="utf-8")
    previous_level = logger.level
    logger.setLevel(logging.INFO)
    logger.addHandler(handler)
    try:
        log_activity(logger, "info", "backend.initialize_started", python="3.14.8", decky="v3.3.0", pathlib_types_fallback=True)
        handler.flush()
        with _archive(service.create_support_bundle([], 0)) as archive:
            record = archive.read("logs/plugin/runtime.log")
        assert b"python=3.14.8" in record and b"decky=v3.3.0" in record
        assert b"pathlib_types_fallback=true" in record
    finally:
        logger.removeHandler(handler)
        handler.close()
        logger.setLevel(previous_level)


def test_bundle_collects_exact_artifact_resolution_provenance(tmp_path: Path):
    service, _ = _service(tmp_path)
    service.artifact_resolutions.record("vgtimes", "game-a:file-1", "a" * 64, "b" * 64)
    service.table_compatibility.record(10, "b" * 64, "game.exe", {"pe_version": "1"}, failure_epoch="0" * 32)
    with _archive(service.create_support_bundle([], 0)) as archive:
        payload = json.loads(archive.read("state/artifact_resolutions.json"))
        assert payload["entries"][0]["table_sha256"] == "b" * 64
        compatibility = json.loads(archive.read("state/table_compatibility.json"))
        assert compatibility["entries"][0]["pe_version"] == "1"
        assert compatibility["entries"][0]["comparison"] == "version-build"


def test_bundle_carries_the_executable_comparison_and_the_record_before_it_was_rewritten(tmp_path: Path):
    from ce_decky.table_compatibility import BACKUP_NAME
    service, paths = _service(tmp_path)
    original = json.dumps({"schema": 3, "entries": [{
        "app_id": 10, "table_sha256": "b" * 64, "target_process": "game.exe", "pe_version": None,
        "steam_build_id": None, "last_working_at": 1700000000, "invalidated": False,
        "failure_epoch": "0" * 32, "executable_path": None}]}).encode()
    (paths.state_root / "table_compatibility.json").write_bytes(original)
    service.initialize()
    service.table_compatibility.record(20, "c" * 64, "game.exe", {"executable_sha256": "d" * 64}, failure_epoch="0" * 32)
    with _archive(service.create_support_bundle([], 0)) as archive:
        assert archive.read(f"state/{BACKUP_NAME}") == original
        entries = json.loads(archive.read("state/table_compatibility.json"))["entries"]
        assert [(row["comparison"], row["executable_sha256"]) for row in entries] == [
            ("version-build", None), ("executable-sha256", "d" * 64)]
        # Nothing of the executable itself: a digest is all a record carries.
        assert not [name for name in archive.namelist() if name.endswith(".exe")]


def test_bundle_lands_in_the_user_home_with_the_files_a_report_needs(tmp_path: Path):
    service, paths = _service(tmp_path)
    (paths.log_dir / "2026-09-01 10.00.00.log").write_text("activity event=backend.initialized\n", encoding="utf-8")
    (paths.state_root / "ce-launch").mkdir(parents=True, exist_ok=True)
    (paths.state_root / "ce-launch" / "10.log").write_text("wine: could not load\n", encoding="utf-8")
    github_index = {"schema": 1, "queries": [{"query": "Example", "fetched": 1, "used": 1, "items": []}]}
    (paths.cache_root / "github-repository-index.json").write_text(json.dumps(github_index), encoding="utf-8")

    result = service.create_support_bundle([], 0)

    written = Path(str(result["path"]))
    assert written.parent == paths.user_home
    assert written.name.startswith(f"{BUNDLE_PREFIX}-{__version__}-")
    assert written.suffix == ".zip"
    with _archive(result) as archive:
        names = set(archive.namelist())
        # The three files a person opens first, then the evidence itself.
        assert {"README.txt", "summary.txt", "manifest.json"} <= names
        assert "diagnostics/status.json" in names
        assert "diagnostics/self_test.json" in names
        assert "diagnostics/environment.json" in names
        assert "logs/frontend.json" in names
        assert "state/config.json" in names
        assert json.loads(archive.read("state/github-repository-index.json")) == github_index
        assert "logs/plugin/2026-09-01 10.00.00.log" in names
        assert "logs/ce-launch/10.log" in names
        assert b"could not load" in archive.read("logs/ce-launch/10.log")
        manifest = json.loads(archive.read("manifest.json"))
        assert manifest["version"] == __version__
        assert manifest["archive"] == written.name


def test_bundle_carries_what_the_bridge_established_about_a_games_modules(tmp_path: Path):
    """A 32-bit game's module fill is read from the session's own status file.

    The report that led to it carried a bundle in which nothing said whether
    Cheat Engine had found the game's modules at all, so the cause could not be
    read from it. The fields live in `status.txt`, which is what has to arrive.
    """
    service, paths = _service(tmp_path)
    session = paths.state_root / "sessions" / "10" / "00000000-0000-4000-8000-000000000001"
    session.mkdir(parents=True)
    (session / "status.txt").write_bytes(
        b"CEDECKY-STATUS-1\nF\ttarget_bits\t32\nF\tmodules_from_ce\t0\nF\tmodules_filled\t46\n"
    )
    with _archive(service.create_support_bundle([], 0)) as archive:
        carried = archive.read("state/sessions/10/00000000-0000-4000-8000-000000000001/status.txt")
    assert b"F\ttarget_bits\t32" in carried and b"F\tmodules_filled\t46" in carried


def test_bundle_names_the_proton_tools_discovery_refused_and_why(tmp_path: Path):
    """A game under a tool CE Decky cannot use is refused as matching nothing.

    Which tool that was, and why it was turned away, used to be visible only on
    the device; the launch capability the archive carries now says both.
    """
    service, paths = _service(tmp_path)
    broken = paths.user_home / ".local/share/Steam/compatibilitytools.d/Proton-GE-Latest"
    broken.mkdir(parents=True)
    (broken / "proton").write_text("#!/usr/bin/env python3\n", encoding="utf-8")
    os.chmod(broken / "proton", 0o644)

    with _archive(service.create_support_bundle([], 0)) as archive:
        launch = json.loads(archive.read("diagnostics/ce_launch.json"))
    capability = launch[0]["capability"]
    assert capability["refused_proton_tools"] == [{
        "name": "Proton-GE-Latest", "path": str(broken), "source": "compatibilitytools.d",
        "reason": "its proton script is not executable",
    }]


def test_bundle_carries_the_search_marker_the_background_pass_turns_on(tmp_path: Path):
    """Whether the listing refresh was armed is a question about one small file.

    The marker rides in the listing index as well, and that file is a third of a
    megabyte and is deliberately not collected, so without this one a report
    cannot say whether the background pass was owed at all - and a crawl that
    was never owed a pass reads exactly like a crawl that was broken.

    Written through the catalog itself rather than by hand, which is what holds
    the collected path and the file the plugin writes equal.
    """
    service, paths = _service(tmp_path)
    catalog = CatalogService(None, paths.cache_root / "provider-results.json")  # type: ignore[arg-type]
    # One search, and nothing else: the marker is written as it happens.
    catalog._note_search_activity()
    assert catalog._searched_persisted_at == catalog._searched_at

    with _archive(service.create_support_bundle([], 0)) as archive:
        payload = json.loads(archive.read("state/fearless-search.json"))
    assert payload["searched"] == pytest.approx(catalog._searched_persisted_at)


def test_bundle_is_still_written_when_plugin_state_cannot_be_read(tmp_path: Path):
    """The unreadable file is normally the defect, so it must not also block the report."""
    service, paths = _service(tmp_path)
    (paths.state_root / "profiles.json").write_text("{ this is not json", encoding="utf-8")

    result = service.create_support_bundle([], 0)

    with _archive(result) as archive:
        status = json.loads(archive.read("diagnostics/status.json"))
        assert status["profile_state_reason"]
        assert status["plugin_dir"] == str(paths.plugin_dir)
        # The corrupt bytes themselves travel with the report, because what is
        # in the file is the question a maintainer will actually have.
        assert archive.read("state/profiles.json").startswith(b"{ this is not json")
        assert "PASS" in archive.read("summary.txt").decode("utf-8") or "FAIL" in archive.read("summary.txt").decode("utf-8")


def test_bundle_records_why_a_member_is_missing_rather_than_dropping_it_silently(tmp_path: Path):
    service, paths = _service(tmp_path)
    # A symlink where a state file belongs is refused by every bounded read in
    # this plugin, and the refusal is the interesting part.
    target = tmp_path / "elsewhere.json"
    target.write_text("{}", encoding="utf-8")
    (paths.state_root / "blocked_tables.json").symlink_to(target)

    result = service.create_support_bundle([], 0)

    notes = {str(note["member"]): str(note["reason"]) for note in result["notes"]}
    assert "state/blocked_tables.json" in notes
    assert "symlink" in notes["state/blocked_tables.json"]
    with _archive(result) as archive:
        assert "state/blocked_tables.json" not in archive.namelist()
        assert json.loads(archive.read("manifest.json"))["notes"]


def test_panel_log_is_carried_through_with_its_shape_enforced(tmp_path: Path):
    service, _ = _service(tmp_path)
    entries = [
        {"at": "2026-09-01T10:00:00Z", "level": "error", "event": "panel.action_failed",
         "fields": {"action": "activateTable", "message": "no such table"}},
        "not an entry",
        {"at": "2026-09-01T10:00:01Z", "level": "nonsense", "event": "panel.mounted", "fields": None},
    ]

    result = service.create_support_bundle(entries, 3)

    with _archive(result) as archive:
        panel = json.loads(archive.read("logs/frontend.json"))
    assert panel["dropped"] == 3
    assert [item["event"] for item in panel["entries"]] == ["panel.action_failed", "panel.mounted"]
    assert panel["entries"][0]["fields"]["message"] == "no such table"
    # An unknown level is recorded as ordinary rather than passed through.
    assert panel["entries"][1]["level"] == "info"


def test_panel_log_arguments_that_are_not_a_log_produce_an_empty_one(tmp_path: Path):
    service, _ = _service(tmp_path)

    result = service.create_support_bundle("not a list", "not a number")

    with _archive(result) as archive:
        panel = json.loads(archive.read("logs/frontend.json"))
    assert panel == {"dropped": 0, "entries": []}


def test_user_interaction_and_operation_outcome_survive_bundle_collection(tmp_path: Path):
    service, _ = _service(tmp_path)
    fields = {"action": "imported_tables_modal.use", "interaction": "17", "table_sha": "a" * 64}
    entries = [
        {"at": "2026-09-09T10:00:00Z", "level": "info", "event": "ui.action", "fields": fields},
        {"at": "2026-09-09T10:00:01Z", "level": "error", "event": "ui.operation_failed",
         "fields": {**fields, "operation": "manage.select", "message": "write refused"}},
    ]
    result = service.create_support_bundle(entries, 7)
    with _archive(result) as archive:
        panel = json.loads(archive.read("logs/frontend.json"))
    assert panel == {"entries": entries, "dropped": 7}


def test_normalize_frontend_log_strips_control_characters_and_bounds_fields():
    entries = normalize_frontend_log([
        {"at": "x", "level": "info", "event": "e‮en", "fields": {"k": "a\nb" + "c" * 1000}},
    ])
    assert "‮" not in entries[0]["event"]
    assert "\n" not in entries[0]["fields"]["k"]
    assert len(entries[0]["fields"]["k"]) <= 320


def test_archive_privacy_statement_is_in_the_archive_itself(tmp_path: Path):
    """A user is told what they are about to publish inside the thing they publish."""
    service, _ = _service(tmp_path)

    result = service.create_support_bundle([], 0)

    with _archive(result) as archive:
        readme = archive.read("README.txt").decode("utf-8")
    assert "No password" in readme
    assert "GitHub issue" in readme
    assert "tables/" in readme


def test_older_bundles_are_pruned_so_the_home_directory_does_not_fill_up(tmp_path: Path):
    """Reproducing a problem takes several presses, and each one writes a file."""
    service, paths = _service(tmp_path)
    for index in range(MAX_RETAINED_BUNDLES + 3):
        stale = paths.user_home / f"{BUNDLE_PREFIX}-{__version__}-2026010{index}-000000.zip"
        stale.write_bytes(b"PK\x05\x06" + bytes(18))
        os.utime(stale, (1_700_000_000 + index, 1_700_000_000 + index))
    # Never removed: it is not one of ours, whatever its extension.
    keeper = paths.user_home / "my-save-backup.zip"
    keeper.write_bytes(b"PK\x05\x06" + bytes(18))

    result = service.create_support_bundle([], 0)

    remaining = sorted(path.name for path in paths.user_home.glob(f"{BUNDLE_PREFIX}-*.zip"))
    assert len(remaining) == MAX_RETAINED_BUNDLES
    # The one just written is newest, so it is always among the survivors.
    assert Path(str(result["path"])).name in remaining
    assert result["removed_older_bundles"]
    assert keeper.is_file()


def test_read_bounded_takes_the_tail_of_a_log_and_the_head_of_a_state_file(tmp_path: Path):
    path = tmp_path / "big.log"
    path.write_bytes(b"A" * 100 + b"B" * 100)

    tail, truncated_tail = read_bounded(path, max_bytes=100, tail=True)
    head, truncated_head = read_bounded(path, max_bytes=100, tail=False)

    assert tail == b"B" * 100 and truncated_tail is True
    assert head == b"A" * 100 and truncated_head is True
    assert read_bounded(tmp_path / "absent", max_bytes=10, tail=True) == (None, False)


def test_a_single_oversized_file_cannot_spend_the_whole_bundle_budget(tmp_path: Path):
    paths = PluginPaths.for_tests(tmp_path)
    paths.ensure()
    # Well past the whole-bundle budget, in one file the collector would
    # otherwise take at its own per-file limit.
    (paths.log_dir / "huge.log").write_bytes(b"L" * (2 * 1024 * 1024))

    result = create_support_bundle(
        paths,
        status=None, diagnostics=None, self_test=None, session_inventory=None,
        runtime=[], launch_capabilities=[], provider_diagnostics=None, provider_sources=None, blocked_tables=None,
        frontend_log=[], frontend_dropped=0, version=__version__,
    )

    assert int(result["uncompressed_bytes"]) <= MAX_TOTAL_BYTES
    with _archive(result) as archive:
        # Truncated to the per-file tail limit rather than refused outright.
        assert len(archive.read("logs/plugin/huge.log")) == 1024 * 1024
    # In the archive and readable, so it is typed as trimmed rather than as a
    # member the reader has to be told is missing.
    truncated = [note for note in result["notes"] if note["kind"] == "truncated"]
    assert [note["member"] for note in truncated] == ["logs/plugin/huge.log"]


def test_the_bundle_path_is_never_written_through_a_symlink(tmp_path: Path):
    """A claimed name is created exclusively, so an existing link is never followed."""
    paths = PluginPaths.for_tests(tmp_path)
    paths.ensure()
    elsewhere = tmp_path / "outside"
    elsewhere.mkdir()

    def attempt() -> dict:
        return create_support_bundle(
            paths,
            status=None, diagnostics=None, self_test=None, session_inventory=None,
            runtime=[], launch_capabilities=[], provider_diagnostics=None, provider_sources=None, blocked_tables=None,
            frontend_log=[], frontend_dropped=0, version=__version__, now=1_800_000_000.0,
        )

    # Take the name the fixed clock produces, then plant a link at it.
    planted = Path(str(attempt()["path"]))
    planted.unlink()
    planted.symlink_to(elsewhere / "captured.zip")

    result = attempt()

    # The link is left exactly as it was found and the archive took a name of
    # its own, rather than being written through it into another directory.
    assert not (elsewhere / "captured.zip").exists()
    assert planted.is_symlink()
    assert Path(str(result["path"])) != planted
    with zipfile.ZipFile(Path(str(result["path"]))) as archive:
        assert archive.testzip() is None


def test_a_secret_shaped_field_never_reaches_the_archive_from_the_rpc(tmp_path: Path):
    """The panel redacts these before recording; this is the boundary saying so too.

    An RPC argument is a trust boundary whatever is expected on the other side
    of it, and the cost of being wrong is a credential inside a file the user
    attaches to a public issue.
    """
    service, _ = _service(tmp_path)
    entries = [{
        "at": "2026-09-01T10:00:00Z", "level": "info", "event": "panel.archive_opened",
        "fields": {
            "password": "hunter2", "api_key": "k-123", "Authorization": "Bearer abc",
            "session_cookie": "sid=9", "lock_token": "t-1", "member": "table.CT",
        },
    }]

    result = service.create_support_bundle(entries, 0)

    with _archive(result) as archive:
        raw = archive.read("logs/frontend.json").decode("utf-8")
        fields = json.loads(raw)["entries"][0]["fields"]
    for name in ("password", "api_key", "Authorization", "session_cookie", "lock_token"):
        assert fields[name] == "<redacted>", name
    assert fields["member"] == "table.CT"
    for secret in ("hunter2", "k-123", "Bearer abc", "sid=9", "t-1"):
        assert secret not in raw


def test_two_bundles_racing_for_the_same_name_both_survive(tmp_path: Path):
    """Asking whether a name is free and using it are two steps; a race runs them interleaved.

    Both writers saw the name free, both wrote, and the second replaced the
    first: two RPCs returned the same path and one archive was gone. A barrier
    is what makes this a race rather than a sequence, so the test would pass
    against the old code without one.
    """
    paths = PluginPaths.for_tests(tmp_path)
    paths.ensure()
    # Deliberately under the retention limit: every finished bundle prunes the
    # oldest beyond it, and a racer whose archive is legitimately pruned would
    # look exactly like one that lost a name race.
    racers = MAX_RETAINED_BUNDLES - 1
    barrier = threading.Barrier(racers)
    produced: list[dict[str, object]] = []
    failures: list[BaseException] = []
    lock = threading.Lock()

    def collect() -> None:
        try:
            barrier.wait(timeout=30)
            result = create_support_bundle(
                paths,
                status=None, diagnostics=None, self_test=None, session_inventory=None,
                runtime=[], launch_capabilities=[], provider_diagnostics=None, provider_sources=None, blocked_tables=None,
                frontend_log=[], frontend_dropped=0, version=__version__,
                # One fixed instant, so every racer derives the same name and
                # they have to be separated by the claim rather than by a clock.
                now=1_800_000_000.0,
            )
        except BaseException as exc:  # noqa: BLE001 - reported on the main thread
            with lock:
                failures.append(exc)
            return
        with lock:
            produced.append(result)

    threads = [threading.Thread(target=collect) for _ in range(racers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)

    assert not failures, failures
    written = [str(item["path"]) for item in produced]
    assert len(written) == racers
    # Every racer got a path of its own, and every path still holds a complete
    # archive naming itself rather than one another writer replaced.
    assert len(set(written)) == racers
    for path in written:
        with zipfile.ZipFile(Path(path)) as archive:
            assert archive.testzip() is None
            assert json.loads(archive.read("manifest.json"))["archive"] == Path(path).name
    # No staging file and no empty claim is left behind.
    assert not list(paths.user_home.glob(".*partial"))
    assert all(Path(path).stat().st_size > 0 for path in written)


def test_current_state_and_tables_survive_a_budget_spent_on_logs(tmp_path: Path):
    """A reload-heavy day of log tails must not crowd out the irreplaceable half.

    Logs can ask for far more of the one whole-bundle budget than everything
    else put together, and they are the one part that can be reconstructed from
    nothing else only in the sense that nobody needs the oldest of them.
    """
    service, paths = _service(tmp_path)
    digest = sha256(CT_BYTES).hexdigest()
    source = tmp_path / "table.CT"
    source.write_bytes(CT_BYTES)
    service.import_table(str(source))
    service.save_profile(10, "Example", False, digest, "game.exe")
    for index in range(25):
        (paths.log_dir / f"2026-09-01 {index:02d}.00.00.log").write_bytes(b"L" * (1024 * 1024))

    result = service.create_support_bundle([], 0)

    with _archive(result) as archive:
        names = set(archive.namelist())
    assert "state/config.json" in names
    assert "state/profiles.json" in names
    assert f"tables/{digest[:16]}.ct" in names
    assert int(result["uncompressed_bytes"]) <= MAX_TOTAL_BYTES


def test_a_symlinked_directory_inside_the_table_tree_is_never_followed(tmp_path: Path):
    """Only the final component is protected by the bounded reader's own O_NOFOLLOW."""
    service, paths = _service(tmp_path)
    digest = sha256(CT_BYTES).hexdigest()
    source = tmp_path / "table.CT"
    source.write_bytes(CT_BYTES)
    service.import_table(str(source))
    service.save_profile(10, "Example", False, digest, "game.exe")

    # Replace the digest directory with a link to somewhere else entirely.
    blob_dir = paths.tables_root / "sha256" / digest[:2] / digest
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "table.CT").write_bytes(b"not the managed table")
    for item in blob_dir.iterdir():
        item.unlink()
    blob_dir.rmdir()
    blob_dir.symlink_to(elsewhere)

    result = service.create_support_bundle([], 0)

    with _archive(result) as archive:
        assert f"tables/{digest[:16]}.ct" not in archive.namelist()
    assert any("symlink" in str(note["reason"]) for note in result["notes"])


def test_managed_child_refuses_a_symlinked_parent_and_allows_an_ordinary_one(tmp_path: Path):
    root = tmp_path / "root"
    (root / "a" / "b").mkdir(parents=True)
    (root / "a" / "b" / "file").write_bytes(b"x")
    assert managed_child(root, "a", "b", "file").read_bytes() == b"x"
    # A missing final component is the caller's business, not a walk failure.
    assert not managed_child(root, "a", "b", "absent").exists()

    (root / "link").symlink_to(root / "a")
    with pytest.raises(ValueError, match="symlink"):
        managed_child(root, "link", "b", "file")
    with pytest.raises(ValueError, match="missing"):
        managed_child(root, "nope", "b", "file")


def test_the_bundle_says_which_table_sources_were_switched_off(tmp_path: Path):
    """A report that a game finds no tables is unanswerable without it.

    A source that was never asked and a source that was asked and found nothing
    produce the same empty answer in every other file in the archive, so the
    choice itself, the merged per-source view and a plain-text line all have to
    be there.
    """
    service, paths = _service(tmp_path)
    service.set_provider_enabled("github", False)

    result = service.create_support_bundle([], 0)

    with _archive(result) as archive:
        names = set(archive.namelist())
        assert {"diagnostics/provider_sources.json", "state/provider_sources.json"} <= names
        merged = json.loads(archive.read("diagnostics/provider_sources.json"))
        off = {row["provider"] for row in merged["sources"] if not row["enabled"]}
        assert off == {"github"}
        assert merged["enabled_count"] == merged["total"] - 1
        # The durable record itself, so the merged view can be checked against
        # what is actually on disk.
        assert json.loads(archive.read("state/provider_sources.json"))["disabled"] == ["github"]
        summary = archive.read("summary.txt").decode("utf-8")
        assert "Table sources" in summary
        assert "OFF github" in summary
        assert "on  fearless" in summary


def test_the_bundle_carries_each_kept_reason_behind_a_sources_error_count(tmp_path: Path):
    """A report reading "3 errors" is answerable only with what they were."""
    service, _paths = _service(tmp_path)
    service.provider_diagnostics.record_failure("vgtimes", error="HTTP 503 from the listing", http_status=503, now=1_700_000_000.0)
    service.provider_diagnostics.record_search_success("vgtimes", results=1, latency_ms=5.0, http_status=200)

    result = service.create_support_bundle([], 0)

    with _archive(result) as archive:
        merged = json.loads(archive.read("diagnostics/provider_sources.json"))
        row = next(item for item in merged["sources"] if item["provider"] == "vgtimes")
        assert row["last_error"] is None
        assert row["recent_errors"] == [{"at": 1_700_000_000.0, "kind": "search", "http_status": 503, "error": "HTTP 503 from the listing"}]
        providers = json.loads(archive.read("diagnostics/providers.json"))
        assert providers["providers"]["vgtimes"]["recent_errors"] == row["recent_errors"]
        summary = archive.read("summary.txt").decode("utf-8")
        assert "error 2023-11-14T22:13:20Z search HTTP 503: HTTP 503 from the listing" in summary


def test_the_bundle_says_when_the_source_choice_could_not_be_read(tmp_path: Path):
    service, paths = _service(tmp_path)
    (paths.state_root / "provider_sources.json").write_text(
        json.dumps({"schema": 99, "disabled": []}), encoding="utf-8",
    )

    result = service.create_support_bundle([], 0)

    with _archive(result) as archive:
        merged = json.loads(archive.read("diagnostics/provider_sources.json"))
        assert merged["selection_reason"]
        # Fail-open, so every source still reports as on while it cannot be read.
        assert merged["enabled_count"] == merged["total"]
        assert "UNREADABLE source selection" in archive.read("summary.txt").decode("utf-8")


def test_the_bundle_says_which_of_the_backends_loops_was_awake(tmp_path: Path):
    """A report about a hot device or a flat battery is answered here or nowhere.

    CPU for the whole backend process is one figure over several loops, so it
    cannot say which of them ran. The counted paths reach the archive as their
    own field and as a plain-text block, and the archive is what a released bug
    report is made of.
    """
    from ce_decky import poll_counters

    service, _paths = _service(tmp_path)
    poll_counters.reset()
    try:
        for _ in range(3):
            with poll_counters.timed(poll_counters.SUPERVISOR_TARGET_SCAN):
                pass

        result = service.create_support_bundle([], 0)

        with _archive(result) as archive:
            counters = json.loads(archive.read("diagnostics/diagnostics.json"))["poll_counters"]
            assert set(counters["paths"]) == set(poll_counters.PATHS)
            assert counters["paths"][poll_counters.SUPERVISOR_TARGET_SCAN]["calls"] == 3
            summary = archive.read("summary.txt").decode("utf-8")
            assert "Backend polling" in summary
            assert f"{poll_counters.SUPERVISOR_TARGET_SCAN} calls=3" in summary
    finally:
        poll_counters.reset()


def test_startup_orphan_recovery_reaches_catalogue_and_support_log(tmp_path):
    service, paths = _service(tmp_path)
    source = tmp_path / "original.CT"
    source.write_bytes(CT_BYTES)
    artifact = service.table_store.import_ct(str(source))
    (service.table_store.meta_root / f"{artifact.sha256}.json").unlink()
    source.unlink()
    logger = logging.getLogger("orphan-recovery-support-test")
    logger.setLevel(logging.INFO)
    handler = logging.FileHandler(paths.log_dir / "recovery.log")
    logger.addHandler(handler)
    try:
        restarted = PluginService(paths, logger)
        restarted.initialize()
        handler.flush()
        result = restarted.create_support_bundle([], 0)
        with _archive(result) as bundle:
            status = json.loads(bundle.read("diagnostics/status.json"))
            recovered = next(row for row in status["tables"] if row["sha256"] == artifact.sha256)
            assert recovered["available"] is True
            assert recovered["origins"] == []
            assert recovered["imported_at"] is None
            assert any(b"table.orphan_recovered" in bundle.read(name) for name in bundle.namelist() if name.endswith(".log"))
    finally:
        logger.removeHandler(handler)
        handler.close()


def test_bundle_carries_what_an_update_did_while_the_plugin_was_being_replaced(tmp_path: Path):
    """A self-update finishes in a process the plugin logs know nothing about.

    Decky stops this backend to replace it, so the installer runs detached and
    the only account of what it did is its own record plus the durable update
    file. A report about an update that failed halfway is written from these
    two or from nothing.
    """
    service, paths = _service(tmp_path)
    service.preferences.set(mascot_visible=False)
    service.plugin_updates.state.update(
        checked_at=1.0, latest_version="0.9.28", last_error=None,
        install={"version": "0.9.28", "started_at": 2.0},
    )
    # The moment the panel was last opened, which is what armed the check: a
    # report that a device was never offered an update is answered from it.
    service.plugin_updates.note_panel_opened()
    (paths.log_dir / "plugin-update-runner.jsonl").write_text(
        '{"at":3.0,"event":"update_runner.started","version":"0.9.28"}\n', encoding="utf-8",
    )
    with _archive(service.create_support_bundle([], 0)) as archive:
        state = json.loads(archive.read("state/plugin-update.json"))
        preferences = json.loads(archive.read("state/preferences.json"))
        runner = archive.read("logs/plugin-update-runner.jsonl").decode("utf-8")
    assert state["latest_version"] == "0.9.28"
    assert state["install"]["version"] == "0.9.28"
    assert isinstance(state["active_at"], float)
    assert "update_runner.started" in runner
    assert preferences["mascot_visible"] is False


def test_bundle_carries_the_loader_warning_an_update_left_and_the_attempt_it_settled(tmp_path: Path):
    service, paths = _service(tmp_path)
    updates = service.plugin_updates
    updates.state.update(install={"attempt": "a" * 32, "version": updates.current_version, "started_at": 2.0})
    # Settled by the version running, then the runner's report with what it saw.
    updates.consume_runner_result()
    with _archive(service.create_support_bundle([], 0)) as archive:
        settled = json.loads(archive.read("state/plugin-update.json"))
    assert settled["settled_attempt"] == "a" * 32
    assert settled["last_result"]["restart_requested"] is None

    updates.result_path.write_text(json.dumps({
        "schema": 1, "attempt": "a" * 32, "version": updates.current_version, "ok": True, "error": None,
        "archive_kept_at": None, "finished_at": 5.0, "restart_requested": False,
        "loader_incident": "Decky's loader exited while CE Decky was being updated",
    }), encoding="utf-8")
    updates.consume_runner_result()
    with _archive(service.create_support_bundle([], 0)) as archive:
        folded = json.loads(archive.read("state/plugin-update.json"))
    assert folded["last_result"]["loader_incident"].startswith("Decky's loader exited")


def test_the_bundle_says_what_cheat_engine_held_and_what_the_machine_had_left(tmp_path: Path):
    """A report of Cheat Engine growing to gigabytes arrived with neither figure.

    Each launch's memory travels in `ce_launch.json` as the launcher's own
    snapshot, live and ended, including a Cheat Engine taken over after a
    reload, whose record only starts there and says so. The summary digests it
    beside the machine's memory at collection.
    """
    paths = PluginPaths.for_tests(tmp_path)
    paths.ensure()
    gib = 1024 * 1024
    ended = {
        "session": "6602cdcb-34f", "app_id": 220, "window": "launch", "state": "ended",
        "ended": "exited", "exit_code": 0, "requested": False, "machine_read": "after_exit",
        "exit_machine": {"mem_total_kib": 16 * gib, "mem_available_kib": 16 * gib // 50},
        "samples": 120, "first_rss_kib": gib // 2, "peak_rss_kib": 6 * gib, "growth_mib_per_hour": 5632.0,
        "last": {"rss_kib": 6 * gib, "largest_rss_kib": 6 * gib - 1024, "rss_anon_kib": 5 * gib, "threads": 61},
        "first_at": 1000.0,
        "warnings": [
            {"level": "warning", "at": 1729.0, "ce_mib": 2562},
            {"level": "critical", "at": 3552.0, "ce_mib": 8483},
        ],
    }
    live = {
        "session": "a1930304-c34", "app_id": 220, "window": "since_reload", "state": "live",
        "samples": 3, "first_rss_kib": gib, "peak_rss_kib": gib, "growth_mib_per_hour": None,
        "last": {"rss_kib": gib, "largest_rss_kib": gib, "threads": 40},
    }
    # Every game's capability carries the same snapshot; one line each.
    capabilities = [
        {"app_id": 220, "capability": {"memory": {"live": [live], "ended": [ended]}}},
        {"app_id": 230, "capability": {"memory": {"live": [live], "ended": [ended]}}},
    ]

    result = create_support_bundle(
        paths,
        status=None, diagnostics=None, self_test=None, session_inventory=None,
        runtime=[], launch_capabilities=capabilities, provider_diagnostics=None, provider_sources=None,
        blocked_tables=None, frontend_log=[], frontend_dropped=0, version=__version__,
    )

    with _archive(result) as archive:
        machine = json.loads(archive.read("diagnostics/memory.json"))
        assert isinstance(machine["mem_total_kib"], int) and machine["mem_total_kib"] > 0
        launch = json.loads(archive.read("diagnostics/ce_launch.json"))
        assert launch[0]["capability"]["memory"]["ended"][0]["peak_rss_kib"] == 6 * gib
        summary = archive.read("summary.txt").decode("utf-8")
    assert "\nMemory\n  machine available=" in summary
    rows = [line for line in summary.splitlines() if line.startswith("  ce app ")]
    assert rows == [
        "  ce app 220 session a1930304-c34 live (since reload) rss=1024 MiB (largest 1024 MiB, heap ?, threads 40)"
        " peak=1024 MiB first=1024 MiB growth=? samples=3",
        "  ce app 220 session 6602cdcb-34f ended (since launch) rss=6144 MiB (largest 6143 MiB, heap 5120 MiB, threads 61)"
        " peak=6144 MiB first=512 MiB growth=+5632.0 MiB/h samples=120"
        " warned=warning@+729s/2562MiB,critical@+2552s/8483MiB; ended=exited exit_code=0 requested=no"
        " machine after_exit: available=327 MiB (2.0%) swap_free=?",
    ]


def test_a_tables_reopens_of_its_game_reach_the_bundle_and_its_summary(tmp_path: Path):
    """A memory report is checked first for a table that keeps reopening its game."""
    paths = PluginPaths.for_tests(tmp_path)
    paths.ensure()
    bridge = {"attached": True, "opened_process_id": 555, "target_process": "game.exe", "table_load_state": "loaded"}
    runtime = [
        {"app_id": 220, "envelope": {"connected": True, "status": {**bridge, "table_reopens_skipped": 1200, "table_reopens_passed": 1}}},
        {"app_id": 230, "envelope": {"connected": True, "status": dict(bridge)}},
    ]
    result = create_support_bundle(
        paths,
        status=None, diagnostics=None, self_test=None, session_inventory=None,
        runtime=runtime, launch_capabilities=[], provider_diagnostics=None, provider_sources=None,
        blocked_tables=None, frontend_log=[], frontend_dropped=0, version=__version__,
    )
    with _archive(result) as archive:
        collected = json.loads(archive.read("diagnostics/runtime.json"))
        summary = archive.read("summary.txt").decode("utf-8")
    assert collected[0]["envelope"]["status"]["table_reopens_skipped"] == 1200
    rows = [line for line in summary.splitlines() if line.startswith("  app ")]
    assert rows[0].endswith(" table_reopens=skipped:1200/passed:1")
    assert "table_reopens" not in rows[1]
