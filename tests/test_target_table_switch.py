"""The table switch helper runs the production RPCs in the one order that works."""
from __future__ import annotations

import json

import pytest

from scripts import target_table_switch as switcher

APP = 10
OLD = "a" * 64
NEW = "b" * 64
TOOL = "t" * 64
PROFILE = {"app_id": APP, "name": "A game", "is_shortcut": True, "target_process": "game.exe", "table_sha256": OLD}
CLEAN = {"asked": True, "cleanup_confirmed": True, "records_unsettled": []}


class FakeBackend:
    def __init__(self, *, running=True, connected=None, recovered=False, consented=False, quiesce=CLEAN,
                 stopped=True, loads_after=1, owner_state="matched", ownership_error=None, tool=TOOL,
                 inspect_error=None, blocked=()):
        self.calls: list[tuple[str, list]] = []
        self.running = running
        self.connected = running if connected is None else connected
        self.recovered = recovered
        self.consented = consented
        self.quiesce = quiesce
        self.stopped = stopped
        self.loads_after = loads_after
        self.owner_state = owner_state
        self.ownership_error = ownership_error
        self.tool = tool
        self.inspect_error = inspect_error
        self.blocked = list(blocked)
        self.launched = False
        self.polls = 0

    def methods(self):
        return [method for method, _ in self.calls]

    def __call__(self, method, args):
        self.calls.append((method, args))
        if method == "list_profiles":
            return [PROFILE, {**PROFILE, "app_id": 99}]
        if method == "inspect_table_sha":
            if self.inspect_error:
                raise RuntimeError(f"Decky RPC failed: {self.inspect_error}")
            return {"controls": []}
        if method == "list_blocked_tables":
            return {"schema": 1, "tables": self.blocked}
        if method == "get_runtime_status":
            if not self.launched:
                # No `owned_launch_state` here: the backend's runtime status
                # never carried one, which is what the helper used to read.
                return {"connected": self.connected, "prepared": {"table_sha256": OLD} if self.running else None}
            self.polls += 1
            loaded = self.polls >= self.loads_after
            return {"connected": loaded, "status": {"attached": loaded, "table_load_state": "loaded" if loaded else "loading",
                                                    "table_sha256": NEW, "session_id": "s-new", "opened_process_id": 7}}
        if method == "get_ce_launch_capability":
            owners = ([{"app_id": APP, "state": self.owner_state, "recovered": self.recovered}]
                      if self.running else [])
            return {"observed_proton_tool": {"name": "Proton X", "tool_id": self.tool} if self.tool else None,
                    "owned_launch_owners": owners, "ownership_state_error": self.ownership_error}
        if method == "stop_ce_for_game":
            if self.recovered:
                return {"stopped": self.stopped, "operation": None, "recovered": True, "quiesce": self.quiesce}
            return {"stopped": self.stopped, "operation": {"state": "stopped"}, "recovered": False, "quiesce": self.quiesce}
        if method == "save_profile":
            return {"table_sha256": args[3], "execution_consent_sha256": NEW if self.consented else None}
        if method == "set_execution_consent":
            return {"table_sha256": NEW, "execution_consent_sha256": NEW}
        if method == "launch_ce_for_game":
            self.launched = True
            return {"state": "starting", "session_id": "s-new", "error": None}
        raise AssertionError(f"unexpected RPC {method}")


def test_a_switch_proves_the_destination_stops_selects_consents_launches_and_waits_in_that_order():
    backend = FakeBackend(loads_after=3)
    report = switcher.switch(APP, NEW, backend, consent=True, sleep=lambda _s: None)

    assert report["ok"] is True and report["launched"] is True and report["session_id"] == "s-new"
    assert backend.methods()[:8] == ["list_profiles", "inspect_table_sha", "list_blocked_tables", "get_runtime_status",
                                     "get_ce_launch_capability", "stop_ce_for_game", "save_profile",
                                     "set_execution_consent"]
    assert backend.methods()[8] == "launch_ce_for_game"
    assert backend.calls[1][1] == [NEW, APP]
    # The stop names the table the running session holds and holds Auto-load,
    # so an open panel cannot start the old table again before the selection;
    # the launch is a press, which is what lifts that hold.
    assert backend.calls[5][1] == [APP, OLD, True]
    assert backend.calls[6][1] == [APP, "A game", True, NEW, "game.exe"]
    assert backend.calls[8][1] == [APP, TOOL, False]
    assert backend.methods().count("launch_ce_for_game") == 1
    assert backend.polls == 3


@pytest.mark.parametrize("connected", [True, False])
def test_a_recovered_cheat_engine_is_stopped_and_switched_whether_or_not_its_bridge_answers(connected):
    backend = FakeBackend(recovered=True, connected=connected)
    report = switcher.switch(APP, NEW, backend, consent=True, sleep=lambda _s: None)

    assert report["ok"] is True and report["launched"] is True
    assert backend.methods().count("stop_ce_for_game") == 1
    stop = next(step for step in report["steps"] if step["step"] == "stop")
    assert stop["stopped"] is True and stop["recovered"] is True and stop["state"] is None


@pytest.mark.parametrize("recovered", [True, False])
def test_a_stop_that_did_not_prove_cheat_engine_gone_changes_nothing(recovered):
    backend = FakeBackend(recovered=recovered, stopped=False)
    with pytest.raises(switcher.SwitchRefused, match="not proven stopped"):
        switcher.switch(APP, NEW, backend, consent=True, sleep=lambda _s: None)
    assert "save_profile" not in backend.methods() and "set_execution_consent" not in backend.methods()


@pytest.mark.parametrize("quiesce", [
    {"asked": True, "cleanup_confirmed": False, "records_unsettled": [5]},
    {"asked": False, "reason": "bridge raised", "cleanup_confirmed": False},
    {"asked": True, "answered": False, "cleanup_confirmed": False, "records_unsettled": []},
    {"asked": True, "cleanup_confirmed": True, "records_unsettled": [5]},
    {"asked": False, "cleanup_confirmed": None},
    # No verdict at all, which is what a backend with no bridge to ask
    # answers: not proof that nothing was up.
    None,
])
def test_a_stop_without_a_confirmed_clean_game_ends_the_switch_before_anything_is_selected(quiesce):
    backend = FakeBackend(quiesce=quiesce)
    with pytest.raises(switcher.SwitchRefused, match="put down"):
        switcher.switch(APP, NEW, backend, consent=True, sleep=lambda _s: None)
    assert "save_profile" not in backend.methods() and "set_execution_consent" not in backend.methods()


def test_a_stop_of_a_cheat_engine_that_never_started_counts_as_clean():
    backend = FakeBackend(quiesce={"asked": False, "answered": False, "reason": "Cheat Engine had not started",
                                   "cleanup_confirmed": True, "records_unsettled": []})
    assert switcher.switch(APP, NEW, backend, consent=True, sleep=lambda _s: None)["launched"] is True


@pytest.mark.parametrize("backend", [
    FakeBackend(ownership_error="record directory unreadable"),
    FakeBackend(owner_state="unreadable"),
    FakeBackend(owner_state="invalid", connected=False),
], ids=["inventory", "unreadable", "invalid"])
def test_ownership_that_cannot_be_read_stops_nothing(backend):
    with pytest.raises(switcher.SwitchRefused, match="ownership"):
        switcher.switch(APP, NEW, backend, consent=True, sleep=lambda _s: None)
    assert "stop_ce_for_game" not in backend.methods() and "save_profile" not in backend.methods()


@pytest.mark.parametrize(("backend", "match"), [
    (FakeBackend(inspect_error="table blob is unavailable"), "destination table cannot be used"),
    (FakeBackend(blocked=[{"sha256": NEW, "cause": "refused"}]), "marked as not working"),
    (FakeBackend(tool=None), "no Proton build"),
], ids=["missing-or-damaged", "not-working", "no-proton"])
def test_a_destination_that_cannot_be_used_leaves_the_running_cheat_engine_alone(backend, match):
    with pytest.raises(switcher.SwitchRefused, match=match):
        switcher.switch(APP, NEW, backend, consent=True, sleep=lambda _s: None)
    assert "stop_ce_for_game" not in backend.methods() and "save_profile" not in backend.methods()


def test_a_lost_answer_is_not_reported_as_a_destination_the_backend_refused():
    class Closed(FakeBackend):
        def __call__(self, method, args):
            if method == "inspect_table_sha":
                self.calls.append((method, args))
                raise switcher.target_plugin_rpc.DeckyWebSocketClosed("socket closed")
            return super().__call__(method, args)

    backend = Closed()
    with pytest.raises(switcher.target_plugin_rpc.DeckyWebSocketClosed):
        switcher.switch(APP, NEW, backend, consent=True, sleep=lambda _s: None)
    assert "stop_ce_for_game" not in backend.methods()


def test_a_launch_whose_answer_was_lost_is_decided_by_the_bridge_reporting_the_table():
    # The socket closed under the launch while Cheat Engine went on to start:
    # the switch waits for the bridge rather than reporting a failure, and a
    # reading lost while it waits is one wait spent.
    class Lost(FakeBackend):
        def __call__(self, method, args):
            if method == "launch_ce_for_game":
                self.calls.append((method, args))
                self.launched = True
                raise switcher.target_plugin_rpc.DeckyWebSocketClosed("socket closed")
            if method == "get_runtime_status" and self.launched and self.polls == 0 and not getattr(self, "dropped", False):
                self.calls.append((method, args))
                self.dropped = True
                raise switcher.target_plugin_rpc.DeckyWebSocketClosed("socket closed")
            return super().__call__(method, args)

    backend = Lost(loads_after=2)
    report = switcher.switch(APP, NEW, backend, consent=True, sleep=lambda _s: None)
    assert report["ok"] is True and report["launched"] is True
    launch = next(step for step in report["steps"] if step["step"] == "launch")
    assert launch["answer_lost"] == "socket closed"
    assert backend.methods().count("launch_ce_for_game") == 1


def test_a_launch_whose_answer_was_lost_still_fails_when_the_table_never_loads():
    class Lost(FakeBackend):
        def __call__(self, method, args):
            if method == "launch_ce_for_game":
                self.calls.append((method, args))
                self.launched = True
                raise switcher.target_plugin_rpc.DeckyWebSocketClosed("socket closed")
            return super().__call__(method, args)

    with pytest.raises(switcher.SwitchRefused, match="may still be starting"):
        switcher.switch(APP, NEW, Lost(loads_after=10**6), consent=True, sleep=lambda _s: None)


def test_a_mark_that_is_not_a_compatibility_failure_refuses_nothing():
    backend = FakeBackend(blocked=[{"sha256": NEW, "cause": "gone"},{"sha256": OLD, "cause": "refused"}])
    assert switcher.switch(APP, NEW, backend, consent=True, sleep=lambda _s: None)["ok"] is True


def test_without_consent_the_table_is_selected_nothing_is_launched_and_no_proton_is_needed():
    backend = FakeBackend(running=False, tool=None)
    report = switcher.switch(APP, NEW, backend, sleep=lambda _s: None)

    assert report["launched"] is False
    assert "stop_ce_for_game" not in backend.methods() and "set_execution_consent" not in backend.methods()
    assert "launch_ce_for_game" not in backend.methods()


def test_without_consent_a_running_cheat_engine_is_stopped_with_auto_load_still_held():
    backend = FakeBackend()
    report = switcher.switch(APP, NEW, backend, sleep=lambda _s: None)

    assert report["launched"] is False
    assert next(args for method, args in backend.calls if method == "stop_ce_for_game") == [APP, OLD, True]
    assert "launch_ce_for_game" not in backend.methods()


def test_a_bridge_that_never_reports_the_table_is_not_a_success():
    backend = FakeBackend(loads_after=10**6)
    with pytest.raises(switcher.SwitchRefused, match="may still be starting"):
        switcher.switch(APP, NEW, backend, consent=True, sleep=lambda _s: None)


def test_identity_is_exact():
    with pytest.raises(switcher.SwitchRefused):
        switcher.switch(APP, "B" * 64, FakeBackend(), sleep=lambda _s: None)
    with pytest.raises(switcher.SwitchRefused):
        switcher.switch(0, NEW, FakeBackend(), sleep=lambda _s: None)


P, M, T, X, OTHER_TABLE = "1" * 64, "2" * 64, "3" * 64, "4" * 64, "5" * 64


class RestoreBackend:
    """A game mid-test: Cheat Engine running on the test's table T, selected with consent."""

    def __init__(self, *, before_table=None, before_consent=None, before_autoload=False):
        self.calls: list[tuple[str, list]] = []
        self.profiles = {
            APP: {"app_id": APP, "name": "A game", "is_shortcut": True, "target_process": "game.exe",
                  "table_sha256": T, "execution_consent_sha256": T, "autoload_enabled": False,
                  "previous_table_sha256": before_table or P, "table_library": [P, T],
                  "table_history": {P: {}, T: {}}},
            99: {"app_id": 99, "name": "Another", "is_shortcut": False, "target_process": "other.exe",
                 "table_sha256": OTHER_TABLE, "execution_consent_sha256": None, "autoload_enabled": False,
                 "previous_table_sha256": None, "table_library": [OTHER_TABLE], "table_history": {}},
        }
        # M is the maintainer's from before; X they imported during the test.
        self.store = {P, M, T, X, OTHER_TABLE}
        self.prepared = {"session_id": "s-test", "table_sha256": T}
        self.running = True
        # What a stop with Auto-load held leaves for the rest of the game's run.
        self.autoload_held = False
        self.holds_unreadable = False
        self.refuses_cheats = False
        self.before = {"name": "A game", "is_shortcut": True, "target_process": "game.exe",
                       "table_sha256": before_table, "execution_consent_sha256": before_consent,
                       "autoload_enabled": before_autoload, "previous_table_sha256": P,
                       "table_library": [P], "table_history": [P],
                       "remembered": [], "configured_values": [], "startup": [], "pinned": []}

    def recorded(self, app_id=APP):
        return {"schema": 1, "app_id": app_id, "profile": dict(self.before),
                "tables_held": sorted({P, M, OTHER_TABLE})}

    def methods(self):
        return [method for method, _ in self.calls]

    def __call__(self, method, args):
        self.calls.append((method, args))
        game = self.profiles[APP]
        if method == "list_profiles":
            return [dict(profile) for profile in self.profiles.values()]
        if method == "get_status":
            return {"tables": [{"sha256": digest} for digest in sorted(self.store)]}
        if method == "get_runtime_status":
            return {"connected": self.running, "prepared": self.prepared}
        if method == "get_ce_launch_capability":
            owners = [{"app_id": APP, "state": "matched"}] if self.running else []
            return {"observed_proton_tool": {"tool_id": TOOL}, "owned_launch_owners": owners, "ownership_state_error": None,
                    "run_holds": {"autoload_held": self.autoload_held, "unreadable": self.holds_unreadable}}
        if method == "stop_ce_for_game":
            self.running = False
            self.autoload_held = self.autoload_held or args[2] is True
            return {"stopped": True, "operation": {"state": "stopped"}, "quiesce": CLEAN}
        if method == "retire_session":
            self.prepared = None
            return {"retired": True}
        if method == "set_execution_consent":
            assert args[1] == game["table_sha256"], "consent is only ever for the selected table"
            game["execution_consent_sha256"] = args[1] if args[2] else None
            return dict(game)
        if method == "save_profile":
            if args[3] != game["table_sha256"]:
                game["previous_table_sha256"] = game["table_sha256"]
                game["execution_consent_sha256"] = None
            game["table_sha256"] = args[3]
            return dict(game)
        if method == "set_autoload":
            game["autoload_enabled"] = args[2]
            if args[2]:
                # The backend's own answer to switching it on: the Stop is lifted.
                self.autoload_held = False
            return dict(game)
        if method in ("set_remembered_cheats", "set_configured_values"):
            assert args[1] == game["table_sha256"], "cheats are only ever kept for the selected table"
            if self.refuses_cheats:
                raise RuntimeError("that value is not one the list declares")
            game[{"set_remembered_cheats": "remembered"}.get(method, "configured_values")] = args[2]
            return dict(game)
        if method == "delete_table":
            self.store.discard(args[0])
            return {"sha256": args[0]}
        raise AssertionError(f"unexpected RPC {method}")


def test_restore_stops_withdraws_deselects_and_deletes_only_what_the_test_brought():
    backend = RestoreBackend()
    report = switcher.restore(APP, backend.recorded(), backend, test_tables=[T])

    assert report["ok"] is True
    assert report["restored"] == list(switcher.RESTORED_FIELDS)
    assert next(args for method, args in backend.calls if method == "stop_ce_for_game") == [APP, T, True]
    assert next(args for method, args in backend.calls if method == "retire_session") == [APP, "s-test"]
    assert next(args for method, args in backend.calls if method == "set_execution_consent") == [APP, T, False]
    assert next(args for method, args in backend.calls if method == "save_profile")[3] is None
    # The test's own table goes; the maintainer's, old and new, and the one
    # another game selects stay.
    assert [args for method, args in backend.calls if method == "delete_table"] == [[T]]
    assert backend.store == {P, M, X, OTHER_TABLE}
    assert {"step": "kept", "table_sha256": X, "reason": "not named as one the test produced"} in report["steps"]
    # What no call can put back is named rather than claimed.
    assert set(report["not_restored"]) == {"previous_table_sha256", "table_library", "table_history"}
    assert report["not_restored"]["previous_table_sha256"] == {"before": P, "after": T}


def test_restore_gives_the_maintainers_consent_and_auto_load_back_to_their_table():
    # The game has exited since the test, so no stop holds Auto-load any more.
    backend = RestoreBackend(before_table=P, before_consent=P, before_autoload=True)
    backend.running = False
    report = switcher.restore(APP, backend.recorded(), backend)

    assert report["ok"] is True
    consents = [args for method, args in backend.calls if method == "set_execution_consent"]
    assert consents == [[APP, T, False], [APP, P, True]]
    assert [args for method, args in backend.calls if method == "set_autoload"] == [[APP, P, True]]
    game = backend.profiles[APP]
    assert (game["table_sha256"], game["execution_consent_sha256"], game["autoload_enabled"]) == (P, P, True)


def test_a_snapshot_of_another_game_restores_nothing():
    backend = RestoreBackend()
    with pytest.raises(switcher.SwitchRefused, match="this AppID"):
        switcher.restore(APP, backend.recorded(app_id=99), backend)
    assert backend.calls == []


def test_a_table_the_test_brought_that_a_profile_now_selects_is_kept():
    backend = RestoreBackend()
    backend.profiles[99]["table_sha256"] = T
    report = switcher.restore(APP, backend.recorded(), backend, test_tables=[T])

    assert "delete_table" not in backend.methods()
    assert {"step": "kept", "table_sha256": T, "reason": "a profile selects it"} in report["steps"]


def test_the_snapshot_is_written_before_the_switch_and_never_over_an_earlier_one(tmp_path, monkeypatch):
    backend = FakeBackend()
    order: list[str] = []
    monkeypatch.setattr(switcher.host_platform, "require", lambda *a, **k: None)
    monkeypatch.setattr(switcher, "snapshot", lambda app_id, rpc: order.append("snapshot") or {"schema": 1, "app_id": app_id})
    monkeypatch.setattr(switcher, "switch", lambda *a, **k: order.append("switch") or {"ok": True})
    monkeypatch.setattr(switcher.target_plugin_rpc, "call", lambda method, values, *rest: backend(method, values))
    recorded = tmp_path / "before.json"
    assert switcher.main(["--appid", str(APP), "--table-sha", NEW, "--snapshot", str(recorded)]) == 0
    assert order == ["snapshot", "switch"] and recorded.is_file()

    order.clear()
    assert switcher.main(["--appid", str(APP), "--table-sha", NEW, "--snapshot", str(recorded)]) == 2
    assert "switch" not in order


def test_a_snapshot_alone_records_and_changes_nothing(tmp_path, monkeypatch):
    # The form taken before the test imports a table: only reads reach the backend.
    backend = RestoreBackend()
    monkeypatch.setattr(switcher.host_platform, "require", lambda *a, **k: None)
    monkeypatch.setattr(switcher.target_plugin_rpc, "call", lambda method, values, *rest: backend(method, values))
    recorded = tmp_path / "before.json"
    assert switcher.main(["--appid", str(APP), "--snapshot", str(recorded)]) == 0
    assert set(backend.methods()) <= {"list_profiles", "get_status"}
    assert json.loads(recorded.read_text(encoding="utf-8"))["profile"]["table_sha256"] == T


def test_a_snapshot_the_backend_could_not_answer_leaves_no_file(tmp_path, monkeypatch):
    monkeypatch.setattr(switcher.host_platform, "require", lambda *a, **k: None)

    def unreachable(*_args):
        raise OSError("Decky is not answering")

    monkeypatch.setattr(switcher.target_plugin_rpc, "call", unreachable)
    recorded = tmp_path / "before.json"
    assert switcher.main(["--appid", str(APP), "--snapshot", str(recorded)]) == 2
    assert not recorded.exists()


def test_a_snapshot_put_straight_back_changes_nothing():
    backend = RestoreBackend()
    backend.running, backend.prepared = False, None
    recorded = switcher.snapshot(APP, backend)
    assert recorded["profile"]["table_sha256"] == T and recorded["profile"]["table_history"] == [P, T]
    assert recorded["tables_held"] == sorted(backend.store)

    backend.calls.clear()
    report = switcher.restore(APP, recorded, backend)
    assert report == {**report, "ok": True, "not_restored": {}}
    assert not {"stop_ce_for_game", "retire_session", "set_execution_consent", "save_profile",
                "set_autoload", "delete_table"} & set(backend.methods())


@pytest.mark.parametrize("holds", ["stopped", "unreadable"])
def test_restore_leaves_auto_load_off_while_a_stop_holds_it(holds):
    # Switching it on would answer the stop, and the panel could start Cheat
    # Engine again in the game that is still running.
    backend = RestoreBackend(before_table=P, before_consent=P, before_autoload=True)
    if holds == "unreadable":
        backend.running = False
        backend.holds_unreadable = True
    report = switcher.restore(APP, backend.recorded(), backend)

    assert "set_autoload" not in backend.methods()
    assert backend.profiles[APP]["autoload_enabled"] is False
    assert backend.autoload_held is (holds == "stopped")
    assert report["ok"] is True and "autoload_enabled" not in report["restored"]
    assert report["not_restored"]["autoload_enabled"]["after"] is False
    assert "once the game exits" in report["not_restored"]["autoload_enabled"]["reason"]


def test_restore_deletes_only_a_named_test_table_nobody_else_holds():
    # After the snapshot the maintainer imported X for this game, which puts it
    # in this game's library exactly as the test's own table T is; Y is a test
    # table another game's library has since taken in, though it selects none.
    y = "6" * 64
    backend = RestoreBackend()
    backend.store |= {y}
    backend.profiles[APP]["table_library"] = [P, T, X]
    backend.profiles[99]["table_library"] = [OTHER_TABLE, y]
    gone = "7" * 64
    report = switcher.restore(APP, backend.recorded(), backend, test_tables=[T, y, M, gone])

    assert [args for method, args in backend.calls if method == "delete_table"] == [[T]]
    kept = {step["table_sha256"]: step["reason"] for step in report["steps"] if step["step"] == "kept"}
    assert kept == {
        X: "not named as one the test produced",
        y: "another game's library holds it",
        M: "the store held it before the test",
        gone: "the store does not hold it",
    }


def test_restore_without_named_test_tables_deletes_nothing():
    backend = RestoreBackend()
    switcher.restore(APP, backend.recorded(), backend)
    assert "delete_table" not in backend.methods()


def test_a_test_table_is_named_only_with_restore_and_by_its_exact_sha():
    with pytest.raises(SystemExit):
        switcher.main(["--appid", str(APP), "--table-sha", NEW, "--test-table", T])
    with pytest.raises(switcher.SwitchRefused, match="exact SHA-256"):
        switcher.restore(APP, RestoreBackend().recorded(), RestoreBackend(), test_tables=["T"])


def test_selected_starts_the_table_the_game_already_has(monkeypatch):
    """Starting Cheat Engine for the current table needs no lookup of its SHA first."""
    backend = FakeBackend()
    switched: list[str] = []
    monkeypatch.setattr(switcher.host_platform, "require", lambda *a, **k: None)
    monkeypatch.setattr(switcher, "switch", lambda app_id, sha, *a, **k: switched.append(sha) or {"ok": True})
    monkeypatch.setattr(switcher.target_plugin_rpc, "call", lambda method, values, *rest: backend(method, values))
    assert switcher.main(["--appid", str(APP), "--selected"]) == 0
    assert switched == [OLD]


def test_selected_refuses_a_game_with_no_table_and_never_guesses(monkeypatch):
    backend = FakeBackend()
    monkeypatch.setattr(switcher.host_platform, "require", lambda *a, **k: None)
    monkeypatch.setattr(switcher, "switch", lambda *a, **k: pytest.fail("nothing to switch to"))
    monkeypatch.setattr(switcher, "_profile", lambda rpc, app_id: {**PROFILE, "table_sha256": None})
    monkeypatch.setattr(switcher.target_plugin_rpc, "call", lambda method, values, *rest: backend(method, values))
    assert switcher.main(["--appid", str(APP), "--selected"]) == 2


def test_selected_and_a_table_sha_are_one_choice():
    with pytest.raises(SystemExit):
        switcher.main(["--appid", str(APP), "--selected", "--table-sha", NEW])


def _checked_game():
    """A game whose own table was checked with a shorter set of cheats than the maintainer had."""
    backend = RestoreBackend()
    backend.running, backend.prepared = False, None
    game = backend.profiles[APP]
    game.update(remembered=[{"record_id": 5, "active": True, "value": None}, {"record_id": 6, "active": None, "value": "6"}],
                configured_values=[{"record_id": 6, "value": "6"}], pinned=[5], startup=[])
    recorded = switcher.snapshot(APP, backend)
    game.update(remembered=[], configured_values=[], autoload_enabled=True)
    backend.calls.clear()
    return backend, game, recorded


def test_restore_puts_back_the_cheats_a_check_changed_and_then_auto_load():
    backend, game, recorded = _checked_game()
    report = switcher.restore(APP, recorded, backend)

    assert game["remembered"] == recorded["profile"]["remembered"] and len(game["remembered"]) == 2
    assert game["configured_values"] == [{"record_id": 6, "value": "6"}]
    assert report["ok"] is True and report["not_restored"] == {}
    assert {"remembered", "configured_values", "autoload_enabled"} <= set(report["restored"])
    writes = [method for method in backend.methods() if method.startswith("set_")]
    assert writes == ["set_remembered_cheats", "set_configured_values", "set_autoload"]


def test_cheats_the_backend_will_not_take_back_are_named_and_the_rest_is_restored():
    backend, game, recorded = _checked_game()
    backend.refuses_cheats = True
    report = switcher.restore(APP, recorded, backend)

    assert report["ok"] is False and game["autoload_enabled"] is False
    assert "not one the list declares" in report["not_restored"]["remembered"]["reason"]
    assert "autoload_enabled" in report["restored"]


def test_auto_load_stays_off_when_the_cheats_it_would_start_with_were_not_put_back():
    backend, game, recorded = _checked_game()
    recorded["profile"]["autoload_enabled"] = True
    game["autoload_enabled"] = False
    backend.refuses_cheats = True
    report = switcher.restore(APP, recorded, backend)

    assert game["autoload_enabled"] is False and "set_autoload" not in backend.methods()
    assert "not put back" in report["not_restored"]["autoload_enabled"]["reason"] and report["ok"] is False


def test_a_snapshot_from_before_cheats_were_recorded_leaves_them_alone():
    backend, game, recorded = _checked_game()
    for field in ("remembered", "configured_values", "startup", "pinned"):
        del recorded["profile"][field]
    game["remembered"] = [{"record_id": 7, "active": True, "value": None}]
    report = switcher.restore(APP, recorded, backend)

    assert game["remembered"] == [{"record_id": 7, "active": True, "value": None}]
    assert report["ok"] is True and "remembered" not in report["restored"] and "remembered" not in report["not_restored"]
