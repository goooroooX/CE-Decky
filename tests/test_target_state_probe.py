from __future__ import annotations

from pathlib import Path

import pytest

from ce_decky.profiles import ProfileStore
from ce_decky.session_protocol import PreparedSession, RuntimeStatus
from scripts import target_state_probe


def _fake_process(proc: Path, pid: int, *entries: bytes) -> None:
    root = proc / str(pid)
    root.mkdir(parents=True)
    (root / "environ").write_bytes(b"\0".join(entries) + b"\0")


def test_target_state_probe_is_bounded_read_only_and_hides_installer_marker(tmp_path: Path):
    home = tmp_path / "home"
    settings = tmp_path / "settings"
    proc = tmp_path / "proc"
    home.mkdir()
    settings.mkdir()
    proc.mkdir()
    state = home / ".cheat-engine-decky" / "state"
    state.mkdir(parents=True)

    # Loading the default config is enough to prove the probe does not create or
    # rewrite config state on its own.
    config_path = settings / "config.json"
    before_config_exists = config_path.exists()
    ProfileStore(state / "profiles.json").upsert(
        app_id=77,
        name="Safe Game",
        is_shortcut=False,
        table_sha256=None,
        target_process=None,
    )
    _fake_process(
        proc,
        123,
        b"CE_DECKY_MANAGED_INSTALLER=do-not-emit-this-value",
        b"UNRELATED_SECRET=must-not-leak",
    )

    report = target_state_probe.probe(home, settings, 77, proc)

    assert report["schema"] == 1
    assert report["config"]["configured"] is False
    assert report["profile"]["app_id"] == 77
    assert report["runtime"]["state"] == "absent"
    assert report["owned_ce_launch"]["state"] == "absent"
    assert report["managed_installer_processes"] == [{"pid": 123, "pgid": 123}]
    assert config_path.exists() is before_config_exists
    serialized = str(report)
    assert "do-not-emit-this-value" not in serialized
    assert "must-not-leak" not in serialized


def test_target_state_probe_reports_profile_parse_failure_as_evidence(tmp_path: Path):
    home = tmp_path / "home"
    settings = tmp_path / "settings"
    proc = tmp_path / "proc"
    home.mkdir()
    settings.mkdir()
    proc.mkdir()
    state = home / ".cheat-engine-decky" / "state"
    state.mkdir(parents=True)
    (state / "profiles.json").write_text("{broken", encoding="utf-8")

    report = target_state_probe.probe(home, settings, 9, proc)

    assert report["profile_count"] == 0
    assert report["profile_state_error"]
    assert report["profile"] is None
    assert report["runtime"]["state"] == "absent"


class _RuntimeStoreStub:
    def __init__(self, prepared: PreparedSession, status: RuntimeStatus, target_process: str):
        self.prepared = prepared
        self.status = status
        self.target_process = target_process

    def load_current(self, app_id: int):
        assert app_id == self.prepared.app_id
        return self.prepared

    def validated_descriptor(self, prepared: PreparedSession):
        assert prepared == self.prepared
        return type("Descriptor", (), {"target_process": self.target_process})()

    def read_status_observation(self, prepared: PreparedSession):
        assert prepared == self.prepared
        import time
        return self.status, time.time_ns()

    def next_generation(self, prepared: PreparedSession):
        assert prepared == self.prepared
        return 7


def _runtime_fixture(tmp_path: Path, *, is_shortcut: bool | None = False):
    state = tmp_path / "state"
    state.mkdir(exist_ok=True)
    profiles = ProfileStore(state / "profiles.json")
    profile = profiles.upsert(
        app_id=77,
        name="Safe Game",
        is_shortcut=False,
        table_sha256="b" * 64,
        target_process="game.exe",
    )
    profile = profiles.set_execution_consent(app_id=77, table_sha256="b" * 64, consent=True)
    prepared = PreparedSession(
        session_id="123e4567-e89b-42d3-a456-426614174000",
        app_id=77,
        ce_sha256="c" * 64,
        table_sha256="b" * 64,
        descriptor_path=str(tmp_path / "descriptor.txt"),
        descriptor_sha256="d" * 64,
        control_path=str(tmp_path / "control.txt"),
        status_path=str(tmp_path / "status.txt"),
        descriptor_windows_path="Z:\\safe\\descriptor.txt",
        descriptor_md5="e" * 32,
        is_shortcut=is_shortcut,
    )
    status = RuntimeStatus(
        prepared.session_id, 77, "c" * 64, "b" * 64, "d" * 64, 1, True, "game.exe", 4242, (), (), 17, "loaded"
    )
    return profile, prepared, status


def test_target_state_probe_marks_legacy_prepared_identity_stale(tmp_path: Path):
    profile, prepared, status = _runtime_fixture(tmp_path, is_shortcut=None)
    report = target_state_probe._runtime_snapshot(
        _RuntimeStoreStub(prepared, status, "game.exe"), profile, "c" * 64, 77, {"state": "matched", "record": None}
    )
    assert report["identity_current"] is False
    assert report["connected"] is False
    assert report["state"] == "stale"
    assert report["status"]["address_list_count"] == 17
    assert report["status"]["table_load_state"] == "loaded"


def test_target_state_probe_does_not_call_a_proven_gone_owned_launch_connected(tmp_path: Path):
    profile, prepared, status = _runtime_fixture(tmp_path)
    report = target_state_probe._runtime_snapshot(
        _RuntimeStoreStub(prepared, status, "game.exe"),
        profile,
        "c" * 64,
        77,
        {"state": "gone_or_reused", "record": {"session_id": prepared.session_id}},
    )
    assert report["identity_current"] is True
    assert report["status_fresh"] is True
    assert report["connected"] is False
    assert report["terminal_reason"] == "owned_bridge_process_gone"


def _target_home(tmp_path: Path) -> tuple[Path, Path]:
    home = tmp_path / "home"
    settings = tmp_path / "settings"
    home.mkdir()
    settings.mkdir()
    (home / ".cheat-engine-decky" / "state").mkdir(parents=True)
    (tmp_path / "proc").mkdir(exist_ok=True)
    return home, settings


def _game_process(proc_root: Path, pid: int, app_id: int) -> None:
    directory = proc_root / str(pid)
    directory.mkdir(parents=True)
    (directory / "environ").write_bytes(f"SteamAppId={app_id}\x00PATH=/usr/bin\x00".encode())
    (directory / "cmdline").write_bytes(b"/usr/bin/game\x00")


def test_the_report_says_which_appids_are_running(tmp_path: Path):
    """Without it there is no tracked route from a running game to its profile.

    The probe correlates by AppID, and the AppID was the one thing nothing
    tracked could answer, so finding one meant an ad-hoc snippet against the
    production module every time a measurement needed it.
    """
    home, settings = _target_home(tmp_path)
    proc_root = tmp_path / "proc"
    _game_process(proc_root, 4321, app_id=620)

    report = target_state_probe.probe(home, settings, None, proc_root)

    assert report["running_app_ids"] == [620]
    assert report["running_app_ids_error"] is None


def test_every_profile_says_what_it_selects_without_being_asked_for_one(tmp_path: Path):
    home, settings = _target_home(tmp_path)
    store = ProfileStore(home / ".cheat-engine-decky" / "state" / "profiles.json")
    store.upsert(app_id=620, name="A", is_shortcut=False, table_sha256="a" * 64, target_process="a.exe")
    store.upsert(app_id=621, name="B", is_shortcut=False, table_sha256="b" * 64, target_process="b.exe")

    report = target_state_probe.probe(home, settings, None, tmp_path / "proc")

    # A count answers nothing a setup question asks.
    assert report["profile_count"] == 2
    assert report["profiles_reported"] == 2
    assert {row["app_id"]: row["table_sha256"] for row in report["profiles"]} == {
        620: "a" * 64, 621: "b" * 64,
    }
    assert all(row["target_process"] for row in report["profiles"])


def test_the_profile_list_is_bounded(tmp_path: Path, monkeypatch):
    home, settings = _target_home(tmp_path)
    store = ProfileStore(home / ".cheat-engine-decky" / "state" / "profiles.json")
    for index in range(6):
        store.upsert(
            app_id=700 + index, name=f"G{index}", is_shortcut=False,
            table_sha256=f"{index:064d}", target_process="g.exe",
        )
    monkeypatch.setattr(target_state_probe, "MAX_REPORTED_PROFILES", 4)

    report = target_state_probe.probe(home, settings, None, tmp_path / "proc")

    assert report["profile_count"] == 6
    assert report["profiles_reported"] == 4
    assert len(report["profiles"]) == 4


def test_a_profile_store_that_cannot_be_read_reports_no_profiles_and_says_why(tmp_path: Path):
    home, settings = _target_home(tmp_path)
    (home / ".cheat-engine-decky" / "state" / "profiles.json").write_text("{ not json", encoding="utf-8")

    report = target_state_probe.probe(home, settings, None, tmp_path / "proc")

    assert report["profiles"] == []
    assert report["profile_state_error"]


def test_the_running_game_is_inside_the_bound_however_its_name_sorts(tmp_path: Path):
    """The cap must not sort out the one profile the report was reached for.

    Profiles come back sorted by name and the cap took the first of them, so a
    device with more profiles than the cap could report an AppID as running and
    omit that AppID's profile because its name sorts late. That is exactly the
    second call this field exists to remove.
    """
    home, settings = _target_home(tmp_path)
    store = ProfileStore(home / ".cheat-engine-decky" / "state" / "profiles.json")
    for index in range(6):
        store.upsert(
            app_id=800 + index, name=f"A{index}", is_shortcut=False,
            table_sha256=f"{index:064d}", target_process="a.exe",
        )
    store.upsert(app_id=900, name="zzz last by name", is_shortcut=False,
                 table_sha256="f" * 64, target_process="z.exe")
    proc_root = tmp_path / "proc"
    _game_process(proc_root, 4321, app_id=900)

    report = target_state_probe.probe(home, settings, None, proc_root)

    reported = [row["app_id"] for row in report["profiles"]]
    assert report["running_app_ids"] == [900]
    assert reported[0] == 900, "the running game leads the bounded list"
    assert len(reported) == len(set(reported)), "no profile is reported twice"
    assert report["profiles_reported"] == len(reported)


def test_the_bound_still_holds_with_the_running_game_inside_it(tmp_path: Path, monkeypatch):
    home, settings = _target_home(tmp_path)
    store = ProfileStore(home / ".cheat-engine-decky" / "state" / "profiles.json")
    for index in range(8):
        store.upsert(
            app_id=800 + index, name=f"A{index}", is_shortcut=False,
            table_sha256=f"{index:064d}", target_process="a.exe",
        )
    proc_root = tmp_path / "proc"
    _game_process(proc_root, 4321, app_id=807)
    monkeypatch.setattr(target_state_probe, "MAX_REPORTED_PROFILES", 3)

    report = target_state_probe.probe(home, settings, None, proc_root)

    reported = [row["app_id"] for row in report["profiles"]]
    assert len(reported) == 3
    assert reported[0] == 807
    assert report["profile_count"] == 8
    assert report["profiles_reported"] == 3


def test_an_unreadable_profile_store_claims_no_profile_for_a_running_game(tmp_path: Path):
    """A missing profile and an unreadable store are different answers."""
    home, settings = _target_home(tmp_path)
    (home / ".cheat-engine-decky" / "state" / "profiles.json").write_text("{ not json", encoding="utf-8")
    proc_root = tmp_path / "proc"
    _game_process(proc_root, 4321, app_id=900)

    report = target_state_probe.probe(home, settings, None, proc_root)

    assert report["running_app_ids"] == [900]
    assert report["profiles"] == []
    assert report["profiles_reported"] == 0
    assert report["profile_state_error"]


def test_the_report_says_which_games_a_stop_holds(tmp_path: Path):
    """The holds a stop takes are what the device checks after one, and nothing else read them."""
    from ce_decky.game_run_holds import GameRunHolds, new_hold
    home, settings = _target_home(tmp_path)
    state = home / ".cheat-engine-decky" / "state"
    state.mkdir(parents=True, exist_ok=True)
    GameRunHolds(state / "game_run_holds.json").save({
        10: {"dirty": new_hold(10, "dirty", ("game.exe",), None, 2), "stopped": new_hold(10, "stopped", ("game.exe",), None)},
    })
    report = target_state_probe.probe(home, settings, None, tmp_path / "proc")
    assert [(item["app_id"], item["kind"], item["unsettled"], item["targets"]) for item in report["run_holds"]] == [
        (10, "dirty", 2, ["game.exe"]), (10, "stopped", 0, ["game.exe"]),
    ]
    assert report["run_holds_error"] is None
    # A file the backend refuses every start on is said to be one.
    (state / "game_run_holds.json").write_text('{"schema": 99}')
    report = target_state_probe.probe(home, settings, None, tmp_path / "proc")
    assert report["run_holds"] == [] and report["run_holds_error"]


def test_the_appid_profile_names_each_remembered_record_and_pin(tmp_path: Path):
    # Which cheats the next Auto-load replays is each remembered record's own
    # state and value; counts alone sent that question to profiles.json by hand.
    from ce_decky.profiles import StartupPreference

    home, settings, proc = tmp_path / "home", tmp_path / "settings", tmp_path / "proc"
    for path in (home, settings, proc):
        path.mkdir()
    state = home / ".cheat-engine-decky" / "state"
    state.mkdir(parents=True)
    store = ProfileStore(state / "profiles.json")
    sha = "a" * 64
    store.upsert(app_id=77, name="Safe Game", is_shortcut=False, table_sha256=sha, target_process=None)
    store.set_remembered(app_id=77, table_sha256=sha, states=[StartupPreference(5, True, None), StartupPreference(6, False, "100")])
    store.set_pinned(app_id=77, table_sha256=sha, record_id=5, pinned=True)

    report = target_state_probe.probe(home, settings, 77, proc)

    assert report["profile"]["remembered"] == [
        {"record_id": 5, "active": True, "value": None},
        {"record_id": 6, "active": False, "value": "100"},
    ]
    assert report["profile"]["pinned"] == [5]
    assert report["profile"]["configured_values"] == []
    assert report["profile"]["startup"] == []
    assert "remembered" not in report["profiles"][0]


PLAN_TABLE = """<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="45">
  <CheatEntries>
    <CheatEntry>
      <ID>1</ID><Description>Enable</Description><VariableType>Auto Assembler Script</VariableType>
      <AssemblerScript>[ENABLE]</AssemblerScript>
      <CheatEntries>
        <CheatEntry>
          <ID>2</ID><Description>Health</Description><VariableType>4 Bytes</VariableType>
          <Address>game.exe+1234</Address>
        </CheatEntry>
        <CheatEntry>
          <ID>3</ID><Description>Ammo</Description><VariableType>4 Bytes</VariableType>
          <Address>game.exe+5678</Address>
        </CheatEntry>
      </CheatEntries>
    </CheatEntry>
  </CheatEntries>
</CheatTable>
"""


def test_the_startup_plan_is_the_planners_own_record_by_record(tmp_path: Path):
    # Which values Auto-load writes and which scripts it starts was answered by
    # a count, and the rest was reasoned out by hand from the profile.
    from ce_decky.profiles import ConfiguredValue, StartupPreference
    from ce_decky.table_store import TableStore

    home, settings, proc = tmp_path / "home", tmp_path / "settings", tmp_path / "proc"
    for path in (home, settings, proc):
        path.mkdir()
    managed = home / ".cheat-engine-decky"
    (managed / "state").mkdir(parents=True)
    source = tmp_path / "plan.CT"
    source.write_text(PLAN_TABLE, encoding="utf-8")
    sha = TableStore(managed / "tables").import_ct(str(source)).sha256
    store = ProfileStore(managed / "state" / "profiles.json")
    store.upsert(app_id=78, name="Safe Game", is_shortcut=False, table_sha256=sha, target_process=None)
    store.set_remembered(app_id=78, table_sha256=sha, states=[StartupPreference(3, True, "5"), StartupPreference(2, False, None)])
    store.set_configured_values(app_id=78, table_sha256=sha, values=[ConfiguredValue(2, "250")])

    report = target_state_probe.probe(home, settings, 78, proc, startup_plan=True)

    plan = report["startup_plan"]
    assert plan["error"] is None and plan["autoload_enabled"] is False
    steps = [(item["record_id"], item["kind"], item["value"]) for item in plan["actions"]]
    assert (1, "active", "1") in steps
    assert (3, "value", "5") in steps and (3, "active", "1") in steps
    assert (2, "value", "250") in steps, "a setting typed in Configure under a script startup runs"
    assert plan["action_count"] == len(steps)
    assert next(item["label"] for item in plan["actions"] if item["record_id"] == 3) == "Enable › Ammo"
    assert report["profile"]["configured_values"] == [{"record_id": 2, "value": "250"}]
    assert plan["left_on"] == []

    # Without the flag the table is not read at all.
    assert "startup_plan" not in target_state_probe.probe(home, settings, 78, proc)


def test_without_an_appid_the_startup_plan_is_every_profiles(tmp_path: Path):
    from ce_decky.profiles import StartupPreference
    from ce_decky.table_store import TableStore

    home, settings, proc = tmp_path / "home", tmp_path / "settings", tmp_path / "proc"
    for path in (home, settings, proc):
        path.mkdir()
    managed = home / ".cheat-engine-decky"
    (managed / "state").mkdir(parents=True)
    source = tmp_path / "plan.CT"
    source.write_text(PLAN_TABLE, encoding="utf-8")
    sha = TableStore(managed / "tables").import_ct(str(source)).sha256
    store = ProfileStore(managed / "state" / "profiles.json")
    store.upsert(app_id=78, name="Safe Game", is_shortcut=False, table_sha256=sha, target_process=None)
    store.set_remembered(app_id=78, table_sha256=sha, states=[StartupPreference(3, True, "5")])
    store.upsert(app_id=79, name="Safe Game", is_shortcut=False, table_sha256=None, target_process=None)

    plans = target_state_probe.probe(home, settings, None, proc, startup_plan=True)["startup_plans"]

    assert set(plans) == {"78", "79"}
    assert (3, "value", "5") in [(item["record_id"], item["kind"], item["value"]) for item in plans["78"]["actions"]]
    assert plans["79"]["error"] == "no table is selected"
    assert "startup_plans" not in target_state_probe.probe(home, settings, None, proc)


def test_two_revisions_plans_are_compared_game_by_game():
    def plan(*actions, error=None, left_on=()):
        return {"actions": [{"record_id": r, "kind": k, "value": v, "label": "renamed" if r == 9 else "x"} for r, k, v in actions],
                "error": error, "left_on": [{"record_id": record} for record in left_on]}
    before = {"1": plan((3, "value", "5"), (3, "active", "1")), "2": plan((9, "active", "1")), "4": plan()}
    after = {"1": plan((3, "active", "1"), left_on=(7,)), "2": plan((9, "active", "1")), "5": plan(error="gone")}

    diff = target_state_probe.compare_plans(before, after)

    assert diff["games"]["1"] == {"removed": [(3, "value", "5")], "added": [], "left_on": [[], [7]]}
    # A label is how an action reads, not what it does.
    assert diff["games"]["2"] == "same"
    assert diff["only_baseline"] == ["4"] and diff["only_candidate"] == ["5"] and diff["same"] is False
    # The same actions in another order are another plan.
    swapped = {"1": plan((3, "active", "1"), (3, "value", "5"))}
    assert target_state_probe.compare_plans({"1": before["1"]}, swapped)["games"]["1"] == {"reordered": True}
    assert target_state_probe.compare_plans({"2": before["2"]}, {"2": after["2"]})["same"] is True


def test_a_baseline_needs_the_startup_plan(capsys):
    with pytest.raises(SystemExit):
        target_state_probe.main(["--baseline", "HEAD"])
    assert "--baseline compares startup plans" in capsys.readouterr().err


def test_the_appid_report_names_the_selected_tables_verified_file(tmp_path: Path):
    from ce_decky.table_store import TableStore

    home, settings, proc = tmp_path / "home", tmp_path / "settings", tmp_path / "proc"
    for path in (home, settings, proc):
        path.mkdir()
    managed = home / ".cheat-engine-decky"
    (managed / "state").mkdir(parents=True)
    source = tmp_path / "plan.CT"
    source.write_text(PLAN_TABLE, encoding="utf-8")
    sha = TableStore(managed / "tables").import_ct(str(source)).sha256
    store = ProfileStore(managed / "state" / "profiles.json")
    store.upsert(app_id=78, name="Safe Game", is_shortcut=False, table_sha256=sha, target_process=None)
    store.upsert(app_id=79, name="Safe Game", is_shortcut=False, table_sha256="b" * 64, target_process=None)

    selected = target_state_probe.probe(home, settings, 78, proc)["selected_table"]
    assert selected["error"] is None
    assert Path(selected["path"]).read_text(encoding="utf-8") == PLAN_TABLE

    missing = target_state_probe.probe(home, settings, 79, proc)["selected_table"]
    assert missing["path"] is None and missing["error"]
    assert target_state_probe.probe(home, settings, 80, proc)["selected_table"]["path"] is None


def test_a_startup_plan_for_a_table_the_store_does_not_hold_says_so(tmp_path: Path):
    home, settings, proc = tmp_path / "home", tmp_path / "settings", tmp_path / "proc"
    for path in (home, settings, proc):
        path.mkdir()
    state = home / ".cheat-engine-decky" / "state"
    state.mkdir(parents=True)
    ProfileStore(state / "profiles.json").upsert(
        app_id=79, name="Safe Game", is_shortcut=False, table_sha256="b" * 64, target_process=None,
    )

    plan = target_state_probe.probe(home, settings, 79, proc, startup_plan=True)["startup_plan"]

    assert plan["actions"] == [] and plan["error"]


def test_omitted_paths_come_from_the_install_authority(monkeypatch, tmp_path: Path):
    from scripts import target_plugin_install

    monkeypatch.setattr(target_plugin_install, "resolve_install_authority", lambda: {
        "source": "live_backend", "user_home": str(tmp_path / "home"), "settings_dir": str(tmp_path / "settings"),
    })

    assert target_state_probe._paths(None, None) == (tmp_path / "home", tmp_path / "settings", "authority:live_backend")
    # A path given on the command line wins over the authority's.
    assert target_state_probe._paths(tmp_path / "mine", None)[0] == tmp_path / "mine"
    assert target_state_probe._paths(tmp_path / "a", tmp_path / "b") == (tmp_path / "a", tmp_path / "b", "arguments")

    monkeypatch.setattr(target_plugin_install, "resolve_install_authority", lambda: {"source": "recorded_install", "user_home": None, "settings_dir": None})
    with pytest.raises(ValueError, match="pass --home"):
        target_state_probe._paths(None, None)


def test_every_profile_says_whether_this_device_holds_its_game(tmp_path: Path, monkeypatch):
    """A profile outlives its game, so the list is not a list of what can be started here."""
    home, settings = _target_home(tmp_path)
    store = ProfileStore(home / ".cheat-engine-decky" / "state" / "profiles.json")
    store.upsert(app_id=620, name="A", is_shortcut=False, table_sha256=None, target_process=None)
    store.upsert(app_id=621, name="B", is_shortcut=False, table_sha256=None, target_process=None)
    store.upsert(app_id=3000000123, name="C", is_shortcut=True, table_sha256=None, target_process=None)
    store.upsert(app_id=3000000124, name="D", is_shortcut=True, table_sha256=None, target_process=None)
    monkeypatch.setattr(target_state_probe, "local_library", lambda _home: {
        "steam_app_ids": [620], "unstartable_app_ids": [], "shortcut_app_ids": [3000000123],
        "reason": None, "shortcuts_reason": None,
    })
    monkeypatch.setattr(target_state_probe, "shortcut_program", lambda _home, app_id: "/store/bin/launcher")

    report = target_state_probe.probe(home, settings, 3000000123, tmp_path / "proc")

    rows = {row["app_id"]: row for row in report["profiles"]}
    assert {app_id: row["on_device"] for app_id, row in rows.items()} == {
        620: True, 621: False, 3000000123: True, 3000000124: False,
    }
    assert rows[3000000123]["starts"] == "/store/bin/launcher" and rows[3000000124]["starts"] is None
    assert rows[3000000123]["starts_the_game"] is False
    assert "starts" not in rows[620]
    assert report["profile"]["on_device"] is True and report["profile"]["starts"] == "/store/bin/launcher"

    # Read in part: what was listed is there, and an absence is not an answer.
    monkeypatch.setattr(target_state_probe, "local_library", lambda _home: {
        "steam_app_ids": [620], "unstartable_app_ids": [], "shortcut_app_ids": [3000000123],
        "reason": "partial", "shortcuts_reason": "partial",
    })
    rows = {row["app_id"]: row["on_device"] for row in target_state_probe.probe(home, settings, None, tmp_path / "proc")["profiles"]}
    assert rows == {620: True, 621: None, 3000000123: True, 3000000124: None}


def test_every_profile_says_which_of_its_tables_are_held_worked_and_do_not_work(tmp_path: Path, monkeypatch):
    """Which game a device check can use turns on these, and reading three state files by hand was the route."""
    from ce_decky.table_blocklist import CAUSE_REFUSED, TableBlocklist
    from ce_decky.table_compatibility import TableCompatibility

    home, settings = _target_home(tmp_path)
    state = home / ".cheat-engine-decky" / "state"
    a, b, c = "a" * 64, "b" * 64, "c" * 64
    store = ProfileStore(state / "profiles.json")
    for digest in (a, b, c):
        store.upsert(app_id=620, name="A", is_shortcut=False, table_sha256=digest, target_process="a.exe")
    compatibility = TableCompatibility(state / "table_compatibility.json")
    for digest in (a, b):
        compatibility.record(620, digest, "a.exe", {"pe_version": "1.0"}, failure_epoch="0" * 32)
    # A failure recorded after b worked is what undoes b's record.
    TableBlocklist(state / "blocked_tables.json").block(sha256=b, reason="refused", app_id=620, cause=CAUSE_REFUSED)
    monkeypatch.setattr(target_state_probe.TableStore, "list_tables",
                        lambda self: [{"sha256": a, "filename": "a.CT"}, {"sha256": b, "filename": "b.CT"}])

    report = target_state_probe.probe(home, settings, 620, tmp_path / "proc")

    assert report["table_evidence_errors"] == {}
    row = report["profiles"][0]
    assert (row["tables_held"], row["tables_worked"], row["tables_not_working"]) == (2, 1, 1)
    tables = {item["sha256"]: item for item in report["profile"]["tables"]}
    assert tables[a]["filename"] == "a.CT" and tables[a]["worked"]["pe_version"] == "1.0" and tables[a]["not_working"] is None
    assert tables[b]["worked"] is None and tables[b]["not_working"] == CAUSE_REFUSED
    assert tables[c] == {"sha256": c, "filename": None, "held": False, "worked": None, "not_working": None}


def test_a_state_file_that_cannot_be_read_gives_no_count_rather_than_zero(tmp_path: Path):
    home, settings = _target_home(tmp_path)
    state = home / ".cheat-engine-decky" / "state"
    ProfileStore(state / "profiles.json").upsert(app_id=620, name="A", is_shortcut=False, table_sha256="a" * 64, target_process=None)
    state.mkdir(parents=True, exist_ok=True)
    (state / "table_compatibility.json").write_text("{", encoding="utf-8")

    report = target_state_probe.probe(home, settings, None, tmp_path / "proc")

    assert "table_compatibility" in report["table_evidence_errors"]
    assert report["profiles"][0]["tables_worked"] is None


def test_the_compatibility_migration_is_previewed_and_then_confirmed_without_touching_the_device(tmp_path: Path):
    import json
    from ce_decky.table_compatibility import BACKUP_NAME, TableCompatibility
    home = tmp_path / "home"
    state = home / ".cheat-engine-decky" / "state"
    state.mkdir(parents=True)
    store = state / "table_compatibility.json"
    original = json.dumps({"schema": 3, "entries": [{
        "app_id": 10, "table_sha256": "a" * 64, "target_process": "game.exe", "pe_version": "1",
        "steam_build_id": None, "last_working_at": 1700000000, "invalidated": False,
        "failure_epoch": "0" * 32, "executable_path": None}]}).encode()
    store.write_bytes(original)
    evidence = tmp_path / "build" / "incidents" / "compat"

    previewed = target_state_probe.compatibility_migration(home, evidence)
    assert (previewed["phase"], previewed["schema_on_disk"], previewed["rows_read"]) == ("previewed", 3, 1)
    # Read only: the device's file is exactly as it was.
    assert store.read_bytes() == original and not (state / BACKUP_NAME).exists()

    # What the new backend does at load, and then the confirmation.
    TableCompatibility(store).migrate(state / BACKUP_NAME)
    verified = target_state_probe.compatibility_migration(home, evidence)
    assert verified["phase"] == "verified" and verified["schema_on_disk"] == 4
    assert verified["matches_preview"] is True and verified["backup_is_original"] is True

    # A file that is not what the preview said is reported, not passed.
    TableCompatibility(store).record(20, "b" * 64, "game.exe", {"pe_version": "2"}, failure_epoch="0" * 32)
    assert target_state_probe.compatibility_migration(home, evidence)["matches_preview"] is False


def _check_library(monkeypatch, *, steam=(), shortcuts=None):
    """The library both the probe and the launcher's own refusal are asked about."""
    from scripts import target_game_launch

    programs = dict(shortcuts or {})
    library = {"steam_app_ids": list(steam), "unstartable_app_ids": [], "shortcut_app_ids": list(programs),
               "reason": None, "shortcuts_reason": None}
    for module in (target_state_probe, target_game_launch):
        monkeypatch.setattr(module, "local_library", lambda _home: library)
        monkeypatch.setattr(module, "shortcut_program", lambda _home, app_id: programs.get(app_id))


def test_device_check_names_the_games_a_check_can_be_run_on_and_why_not_the_rest(tmp_path: Path, monkeypatch):
    from ce_decky.profiles import StartupPreference
    from ce_decky.table_blocklist import CAUSE_REFUSED, TableBlocklist
    from ce_decky.table_compatibility import TableCompatibility
    from ce_decky.table_store import TableStore

    home, _settings = _target_home(tmp_path)
    managed = home / ".cheat-engine-decky"
    state = managed / "state"
    shas = []
    for name in ("a", "b", "marked"):
        source = tmp_path / f"{name}.CT"
        source.write_text(PLAN_TABLE.replace("<CheatTable", f"<!--{name}--><CheatTable", 1), encoding="utf-8")
        shas.append(TableStore(managed / "tables").import_ct(str(source)).sha256)
    good, other, marked = shas
    store = ProfileStore(state / "profiles.json")
    compatibility = TableCompatibility(state / "table_compatibility.json")

    def game(app_id, name, *, shortcut=False, table=good, consent=True, worked=True, target="a.exe"):
        store.upsert(app_id=app_id, name=name, is_shortcut=shortcut, table_sha256=table, target_process=target)
        if table and consent:
            store.set_execution_consent(app_id=app_id, table_sha256=table, consent=True)
        if table and worked:
            compatibility.record(app_id, table, target or "a.exe", {"pe_version": "1.0"}, failure_epoch="0" * 32)

    game(620, "Replays nothing more")
    game(621, "Replays a value")
    store.set_remembered(app_id=621, table_sha256=good, states=[StartupPreference(3, True, "5")])
    game(622, "Not here")
    game(3000000123, "Store game", shortcut=True)
    game(3000000124, "Own program", shortcut=True)
    game(623, "Never worked", worked=False)
    game(628, "Another worked")
    game(628, "Another worked", table=other, worked=False)
    game(624, "Not authorized", consent=False)
    game(625, "Marked", table=marked)
    game(626, "No table", table=None)
    game(627, "No target", target=None)
    TableBlocklist(state / "blocked_tables.json").block(sha256=marked, reason="refused", app_id=625, cause=CAUSE_REFUSED)
    _check_library(monkeypatch, steam=[620, 621, 623, 624, 625, 626, 627, 628],
                   shortcuts={3000000123: "/store/bin/launcher", 3000000124: "/games/x/A.exe"})
    _fake_process(tmp_path / "proc", 500, b"SteamAppId=620", b"STEAM_COMPAT_APP_ID=620")

    report = target_state_probe.device_check(home, tmp_path / "proc")

    fits = {row["app_id"]: row for row in report["fits"]}
    assert set(fits) == {620, 621, 3000000124}
    # What replays most comes first, because it is what a check has to work with.
    assert report["fits"][0]["app_id"] == 621 and fits[621]["replays"]["values"] == 1
    assert fits[621]["table"] == "a.CT" and fits[621]["table_sha256"] == good
    assert fits[3000000124]["starts"] == "/games/x/A.exe"
    against = {row["app_id"]: " ".join(row["against"]) for row in report["does_not_fit"]}
    assert set(against) == {622, 3000000123, 623, 624, 625, 626, 627, 628}
    assert "manifest" in against[622] and "launcher" in against[3000000123]
    assert "though another of its tables has" in against[628] and "another" not in against[623]
    assert "no record of working" in against[623] and "not authorized" in against[624]
    assert "marked not working" in against[625] and "no table" in against[626]
    assert "no target process" in against[627]


def test_device_check_counts_an_unreadable_record_against_a_game_rather_than_guessing(tmp_path: Path, monkeypatch):
    home, _settings = _target_home(tmp_path)
    state = home / ".cheat-engine-decky" / "state"
    ProfileStore(state / "profiles.json").upsert(
        app_id=620, name="A", is_shortcut=False, table_sha256="a" * 64, target_process="a.exe")
    (state / "table_compatibility.json").write_text("{", encoding="utf-8")
    _check_library(monkeypatch, steam=[620])

    report = target_state_probe.device_check(home, tmp_path / "proc")

    assert report["fits"] == [] and "table_compatibility" in report["table_evidence_errors"]
    assert "whether its table worked is unknown: that record could not be read" in report["does_not_fit"][0]["against"]


def test_device_check_is_a_mode_of_its_own(capsys):
    with pytest.raises(SystemExit):
        target_state_probe.main(["--device-check", "--appid", "620"])
    assert "mode of its own" in capsys.readouterr().err
