#!/usr/bin/env python3
"""Switch a game to one exact table under test and start Cheat Engine for it.

An explicitly mutating development helper for an agreed device test, such as
a table repair. The live plugin only changes the selected table while it owns
no Cheat Engine for the game, `associate_table` adds a table to the game's
library without selecting it, and consent is bound to the selected SHA, so the
order is fixed and was being rediscovered by hand on every switch:

0. before anything is stopped, the destination is proved: `inspect_table_sha`
   reads the exact stored file, `list_blocked_tables` says whether it is marked
   as not working, and where Cheat Engine is running or `--consent` is given,
   `get_ce_launch_capability` has to observe the game's Proton build. A file
   the parser cannot read is recorded as not working by that inspection, as it
   is whenever the panel shows it;
1. if `get_ce_launch_capability` names this game as owning a Cheat Engine,
   recovered or not, or a bridge is connected, `stop_ce_for_game` with
   Auto-load held, which quiesces the active records before Cheat Engine
   exits; anything short of a proven stop with every record confirmed put
   down ends the switch before the profile is touched. Ownership that cannot
   be read stops nothing;
2. `save_profile` with the game's own name, shortcut flag and target process,
   which selects the table;
3. with `--consent` only, `set_execution_consent` for that exact SHA;
4. with consent in place, `launch_ce_for_game` as a press, which lifts the
   Auto-load hold, through the Proton build the backend observes the game
   running under, then `get_runtime_status` until the bridge reports this
   exact table loaded and attached. Without consent, or after a step that
   failed once Cheat Engine was stopped, the hold stays, so nothing starts a
   table by itself until a launch is pressed. A launch whose answer was lost
   on the way back is decided by that same wait rather than reported failed.

Every step is the production RPC, and each answer is in the report. A failed
or unconfirmed step stops the switch and says which one, and nothing is
retried: a stop or launch that timed out may still have happened. Remembered
cheats, pins and values are never copied from another SHA, and no record is
switched on; `target_runtime_control.py` does that afterwards.

`--snapshot <new file>` records, before anything is changed, the game's profile
and the tables the store holds; given alone, without `--table-sha`, it records
and changes nothing, which is the form to take before the test imports a table,
since a table imported for the game joins its library at once and a snapshot
taken after that counts it as the game's own. `--restore <snapshot>` puts the
game back the way it records: it stops this game's Cheat Engine with the same
proof as a switch and retires the test's session, withdraws the test's consent,
and selects the table the snapshot had with its consent, its remembered cheats,
the values configured for them and Auto-load, which stays off if those cheats
could not be put back. A snapshot from before cheats were recorded in one leaves
them alone. It deletes only the tables named with `--test-table <sha>` as the test's own, and
only those the store did not hold before, no profile selects and no other
game's library holds; every other table new since the snapshot is named in the
report and left. What the backend offers no call to put back, the table a game
had before and the tables its library and history remember, is compared and
named in the report rather than claimed restored. Its stop holds Auto-load for
the rest of that run of the game, as every stop here does, and switching
Auto-load on would release that hold, so while a stop holds it Auto-load is left
off and named under `not_restored` with the reason, outside what `ok` speaks
for. The game itself is left running: ending it is `target_game_launch.py stop`.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys
import time

if __package__:
    from . import host_platform, target_plugin_rpc
else:
    import host_platform
    import target_plugin_rpc

MODULE_ROOT = Path(__file__).resolve().parents[1] / "py_modules"
if str(MODULE_ROOT) not in sys.path:
    sys.path.insert(0, str(MODULE_ROOT))

from ce_decky.table_blocklist import COMPATIBILITY_CAUSES  # noqa: E402


class SwitchRefused(RuntimeError):
    pass


#: How long the bridge gets to report the new table loaded and attached,
#: polled every `WAIT_INTERVAL_S`: two minutes, and running past it is reported
#: as Cheat Engine possibly still starting rather than as a failure.
WAIT_ATTEMPTS = 60
WAIT_INTERVAL_S = 2.0


def _profile(rpc, app_id):
    profiles = rpc("list_profiles", [])
    matches = [profile for profile in profiles or [] if isinstance(profile, dict) and profile.get("app_id") == app_id]
    if len(matches) != 1:
        raise SwitchRefused(f"no single game profile for AppID {app_id}")
    return matches[0]


def _owned_cheat_engine(app_id, rpc):
    """Whether this game has a Cheat Engine to stop, the table its session holds, and the launcher's answer."""
    runtime = rpc("get_runtime_status", [app_id]) or {}
    current = (runtime.get("prepared") or {}).get("table_sha256")
    # Ownership is the launcher's answer, which also covers a Cheat Engine
    # recovered from its record after a reload and not connected to a bridge.
    capability = rpc("get_ce_launch_capability", [app_id]) or {}
    if capability.get("ownership_state_error"):
        raise SwitchRefused(f"Cheat Engine ownership cannot be read ({capability['ownership_state_error']})")
    owners = [owner for owner in capability.get("owned_launch_owners") or []
              if isinstance(owner, dict) and owner.get("app_id") == app_id]
    if any(owner.get("state") in {"invalid", "unreadable"} for owner in owners):
        raise SwitchRefused("this game's Cheat Engine ownership record cannot be trusted; repair it in Advanced first")
    return bool(owners or runtime.get("connected")), current, capability


def _stop(app_id, current, rpc, steps):
    # Auto-load is held, or an open panel can start the old table again
    # between this stop and the selection; the explicit launch lifts it.
    stopped = rpc("stop_ce_for_game", [app_id, current, True]) or {}
    quiesce = stopped.get("quiesce")
    steps.append({"step": "stop", "table_sha256": current, "stopped": stopped.get("stopped"),
                  "recovered": stopped.get("recovered"),
                  "state": (stopped.get("operation") or {}).get("state"), "quiesce": quiesce})
    if stopped.get("stopped") is not True:
        raise SwitchRefused("Cheat Engine was not proven stopped; inspect it before switching")
    if (not isinstance(quiesce, dict) or quiesce.get("cleanup_confirmed") is not True
            or quiesce.get("records_unsettled")):
        raise SwitchRefused("the stop did not confirm that every active record was put down, so the game "
                            "is held from every start until it exits; nothing was selected")


def _held_tables(rpc):
    status = rpc("get_status", []) or {}
    return sorted({table["sha256"] for table in status.get("tables") or []
                   if isinstance(table, dict) and isinstance(table.get("sha256"), str)})


#: What a snapshot keeps of a profile, and what of it `restore` can put back.
RESTORED_FIELDS = ("table_sha256", "execution_consent_sha256", "remembered", "configured_values", "autoload_enabled")
#: What the selected table's cheats were left as, and the call that sets each.
CHEAT_STATE = {"remembered": "set_remembered_cheats", "configured_values": "set_configured_values"}
#: Recorded too, and compared afterwards, because no backend call sets them.
COMPARED_FIELDS = ("startup", "pinned", "previous_table_sha256", "table_library", "table_history")


def _recorded_fields(profile):
    """A profile in the shape a snapshot keeps it, so one side is read as the other."""
    kept = {field: profile.get(field) for field in ("table_sha256", "execution_consent_sha256", "autoload_enabled",
                                                    "previous_table_sha256")}
    for field in ("remembered", "configured_values", "startup", "pinned", "table_library"):
        kept[field] = list(profile.get(field) or [])
    kept["table_history"] = sorted(profile.get("table_history") or {})
    return kept


def snapshot(app_id, rpc):
    """The game's profile and the store's tables, before a test changes either."""
    if type(app_id) is not int or not 0 < app_id <= 0xFFFFFFFF:
        raise SwitchRefused("give the exact AppID")
    profile = _profile(rpc, app_id)
    kept = {field: profile.get(field) for field in ("name", "is_shortcut", "target_process")}
    kept.update(_recorded_fields(profile))
    return {"schema": 1, "app_id": app_id, "profile": kept, "tables_held": _held_tables(rpc)}


def restore(app_id, recorded, rpc, *, test_tables=(), steps=None):
    """Put a game back the way `snapshot` recorded it, and say what could not be.

    `test_tables` are the SHAs the test itself produced, the only ones it may
    delete: a table being new to the store and to the game's library says when
    it arrived, never who brought it.
    """
    steps = [] if steps is None else steps
    if not isinstance(recorded, dict) or recorded.get("schema") != 1 or recorded.get("app_id") != app_id:
        raise SwitchRefused("the snapshot is not one this helper wrote for this AppID")
    named = set(test_tables)
    if any(not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest) for digest in named):
        raise SwitchRefused("name each test table by its exact SHA-256")
    before = recorded.get("profile") or {}
    held_before = set(recorded.get("tables_held") or [])

    running, current, _ = _owned_cheat_engine(app_id, rpc)
    if running:
        _stop(app_id, current, rpc, steps)
    prepared = (rpc("get_runtime_status", [app_id]) or {}).get("prepared") or {}
    if prepared.get("session_id") and prepared.get("table_sha256") != before.get("table_sha256"):
        retired = rpc("retire_session", [app_id, prepared["session_id"]]) or {}
        steps.append({"step": "retire", "session_id": prepared["session_id"], "retired": retired.get("retired")})

    profile = _profile(rpc, app_id)
    consent = profile.get("execution_consent_sha256")
    if consent and consent != before.get("execution_consent_sha256"):
        rpc("set_execution_consent", [app_id, consent, False])
        steps.append({"step": "withdraw consent", "table_sha256": consent})
    if profile.get("table_sha256") != before.get("table_sha256"):
        rpc("save_profile", [app_id, profile["name"], bool(profile.get("is_shortcut")), before.get("table_sha256"),
                             before.get("target_process") or profile.get("target_process")])
        steps.append({"step": "select", "table_sha256": before.get("table_sha256")})
    profile = _profile(rpc, app_id)
    wanted_consent = before.get("execution_consent_sha256")
    if wanted_consent and profile.get("execution_consent_sha256") != wanted_consent:
        # The maintainer's own consent from before the test, given back to the
        # table it was for, which is the only one it can be for.
        rpc("set_execution_consent", [app_id, wanted_consent, True])
        steps.append({"step": "consent", "table_sha256": wanted_consent})
    # Before Auto-load, so a panel that starts the table finds these in place.
    refused = {}
    now = _recorded_fields(profile)
    for field, method in CHEAT_STATE.items():
        if not before.get("table_sha256") or field not in before or before[field] == now[field]:
            continue
        try:
            rpc(method, [app_id, before["table_sha256"], before[field]])
        except target_plugin_rpc.DeckyWebSocketClosed:
            raise
        except RuntimeError as exc:
            # The rest of the game is still worth putting back, and this one is
            # named under `not_restored` and keeps the report from saying `ok`.
            refused[field] = str(exc)
        steps.append({"step": field.replace("_", " "), "records": len(before[field]), "error": refused.get(field)})
    deferred = {}
    wanted_autoload = bool(before.get("autoload_enabled"))
    if before.get("table_sha256") and bool(profile.get("autoload_enabled")) != wanted_autoload:
        holds = (rpc("get_ce_launch_capability", [app_id]) or {}).get("run_holds")
        if wanted_autoload and refused:
            # An open panel would start the table with the check's cheats.
            deferred["autoload_enabled"] = "the cheats it would start with were not put back"
            steps.append({"step": "autoload left off", "reason": deferred["autoload_enabled"]})
        elif wanted_autoload and (not isinstance(holds, dict) or holds.get("unreadable")
                                or holds.get("autoload_held") is not False):
            # Switching Auto-load on answers the stop that holds it, and the
            # backend releases that hold: an open panel would then start Cheat
            # Engine again in the game that is still running. Left off, and said.
            deferred["autoload_enabled"] = ("a stop holds Auto-load for this run of the game, and switching it on "
                                            "would release that hold; switch it on in the panel once the game exits")
            steps.append({"step": "autoload left off", "reason": deferred["autoload_enabled"]})
        else:
            rpc("set_autoload", [app_id, before["table_sha256"], wanted_autoload])
            steps.append({"step": "autoload", "enabled": wanted_autoload})

    # Only a table the test is named as having produced is deleted, and only
    # when the store did not hold it before, no profile selects it and no other
    # game's library holds it. Every other new table is named and left alone.
    profiles = [item for item in rpc("list_profiles", []) or [] if isinstance(item, dict)]
    held_now = _held_tables(rpc)
    for digest in sorted(named - set(held_now)):
        # Said, so a mistyped SHA is not read as a table that was cleaned up.
        steps.append({"step": "kept", "table_sha256": digest, "reason": "the store does not hold it"})
    for digest in held_now:
        if digest in held_before:
            if digest in named:
                steps.append({"step": "kept", "table_sha256": digest, "reason": "the store held it before the test"})
            continue
        if digest not in named:
            reason = "not named as one the test produced"
        elif any(item.get("table_sha256") == digest for item in profiles):
            reason = "a profile selects it"
        elif any(item.get("app_id") != app_id and digest in (item.get("table_library") or []) for item in profiles):
            reason = "another game's library holds it"
        else:
            rpc("delete_table", [digest])
            steps.append({"step": "delete", "table_sha256": digest})
            continue
        steps.append({"step": "kept", "table_sha256": digest, "reason": reason})

    after = _profile(rpc, app_id)
    now = _recorded_fields(after)
    # A field an older snapshot never recorded is not one that differs.
    recorded_fields = [field for field in RESTORED_FIELDS + COMPARED_FIELDS if field in before]
    differs = {field: {"before": before[field], "after": now[field]}
               for field in recorded_fields if before[field] != now[field]}
    for field, reason in {**refused, **deferred}.items():
        if field in differs:
            differs[field]["reason"] = reason
    return {"schema": 1, "app_id": app_id,
            "ok": not any(field in differs and field not in deferred for field in RESTORED_FIELDS),
            "restored": [field for field in RESTORED_FIELDS if field in before and field not in differs],
            "not_restored": differs, "steps": steps}


def switch(app_id, table_sha, rpc, *, consent=False, sleep=time.sleep, steps=None):
    if type(app_id) is not int or not 0 < app_id <= 0xFFFFFFFF:
        raise SwitchRefused("give the exact AppID")
    if not isinstance(table_sha, str) or not re.fullmatch(r"[0-9a-f]{64}", table_sha):
        raise SwitchRefused("give the exact table SHA-256")
    steps = [] if steps is None else steps
    profile = _profile(rpc, app_id)
    if not profile.get("target_process"):
        raise SwitchRefused("the game profile names no target process; set it in the panel first")

    # The destination is proved before anything running is stopped: a table
    # that is missing, damaged, unreadable or marked as not working would
    # otherwise end a working Cheat Engine and then fail to be selected.
    # `save_profile` still makes the same checks when it selects it.
    try:
        rpc("inspect_table_sha", [table_sha, app_id])
    except target_plugin_rpc.DeckyWebSocketClosed:
        # A lost answer, not the backend's refusal: it says nothing about the table.
        raise
    except RuntimeError as exc:
        raise SwitchRefused(f"the destination table cannot be used: {exc}") from exc
    if profile.get("table_sha256") != table_sha:
        blocked = rpc("list_blocked_tables", []) or {}
        if any(isinstance(row, dict) and row.get("sha256") == table_sha and row.get("cause") in COMPATIBILITY_CAUSES
               for row in blocked.get("tables") or []):
            raise SwitchRefused("the destination table is marked as not working; clear that mark first")

    running, current, capability = _owned_cheat_engine(app_id, rpc)
    tool = capability.get("observed_proton_tool") or {}
    if (running or consent) and not tool.get("tool_id"):
        raise SwitchRefused("the backend observes no Proton build for the running game, so nothing was stopped")
    if running:
        _stop(app_id, current, rpc, steps)

    selected = rpc("save_profile", [app_id, profile["name"], bool(profile.get("is_shortcut")), table_sha,
                                    profile["target_process"]])
    steps.append({"step": "select", "table_sha256": (selected or {}).get("table_sha256")})
    if (selected or {}).get("table_sha256") != table_sha:
        raise SwitchRefused("the profile did not select this exact table")

    if consent:
        granted = rpc("set_execution_consent", [app_id, table_sha, True])
        steps.append({"step": "consent", "execution_consent_sha256": (granted or {}).get("execution_consent_sha256")})
        selected = granted
    if (selected or {}).get("execution_consent_sha256") != table_sha:
        steps.append({"step": "launch", "skipped": "this exact table has no execution consent"})
        return {"schema": 1, "app_id": app_id, "table_sha256": table_sha, "ok": True, "launched": False, "steps": steps}

    if not tool.get("tool_id"):
        raise SwitchRefused("the backend observes no Proton build for the running game")
    try:
        launch = rpc("launch_ce_for_game", [app_id, tool["tool_id"], False])
    except target_plugin_rpc.DeckyWebSocketClosed as exc:
        # The answer was lost, not the launch. The socket has closed under this
        # very call, the first launch after a package install, while Cheat
        # Engine went on to start, and the switch reported a failure for a table
        # that was loaded. Whether it started is what the wait below reads, so
        # the lost answer is recorded and the wait decides.
        steps.append({"step": "launch", "tool": tool.get("name"), "answer_lost": str(exc)})
    else:
        steps.append({"step": "launch", "tool": tool.get("name"), "session_id": (launch or {}).get("session_id"),
                      "state": (launch or {}).get("state"), "error": (launch or {}).get("error")})
        if (launch or {}).get("error"):
            raise SwitchRefused(f"the launch was refused: {launch['error']}")

    for attempt in range(WAIT_ATTEMPTS):
        try:
            envelope = rpc("get_runtime_status", [app_id]) or {}
        except target_plugin_rpc.DeckyWebSocketClosed:
            # One lost reading is one wait spent, not a verdict on the launch.
            envelope = {}
        status = envelope.get("status") or {}
        if status.get("table_load_state") == "failed":
            raise SwitchRefused(f"Cheat Engine could not load the table: {status.get('table_load_error')}")
        if (envelope.get("connected") and status.get("attached") is True
                and status.get("table_load_state") == "loaded" and status.get("table_sha256") == table_sha):
            steps.append({"step": "connected", "session_id": status.get("session_id"),
                          "opened_process_id": status.get("opened_process_id")})
            return {"schema": 1, "app_id": app_id, "table_sha256": table_sha, "ok": True, "launched": True,
                    "session_id": status.get("session_id"), "steps": steps}
        if attempt + 1 < WAIT_ATTEMPTS:
            sleep(WAIT_INTERVAL_S)
    raise SwitchRefused("the bridge did not report this table loaded and attached in time; Cheat Engine may still be starting")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--appid", type=int, required=True)
    parser.add_argument("--table-sha")
    parser.add_argument("--selected", action="store_true",
                        help="the table the game already has selected, read from its profile: starts Cheat Engine "
                             "for it without changing which table the game uses")
    parser.add_argument("--consent", action="store_true",
                        help="grant execution consent to this exact SHA; only inside an agreed device test")
    parser.add_argument("--snapshot", type=Path,
                        help="first record the game's profile and the store's tables in this new file, for --restore")
    parser.add_argument("--restore", type=Path,
                        help="put the game back the way this snapshot records it, instead of switching")
    parser.add_argument("--test-table", action="append", default=[], metavar="SHA",
                        help="with --restore, a table the test produced, which it may delete; repeat for each")
    parser.add_argument("--out", type=Path, help="also write the report to this new file")
    args = parser.parse_args(argv)
    if args.selected and args.table_sha is not None:
        parser.error("give --table-sha or --selected, not both")
    chosen = args.table_sha is not None or args.selected
    if args.restore is not None and chosen:
        parser.error("give --table-sha or --selected to switch, or --restore to put a snapshot back, and not both")
    if args.restore is None and not chosen and args.snapshot is None:
        parser.error("give --table-sha to switch, --selected to start the table the game already has, "
                     "--snapshot to record the game first, or --restore to put it back")
    if args.consent and not chosen:
        parser.error("--consent goes with the --table-sha or --selected table it grants")
    if args.restore is not None and (args.consent or args.snapshot is not None):
        parser.error("--restore takes no --consent and no --snapshot")
    if args.test_table and args.restore is None:
        parser.error("--test-table names what --restore may delete, so it goes with --restore")
    try:
        host_platform.require("The table switch helper", needs_procfs=False)
    except host_platform.UnsupportedHost as exc:
        return host_platform.refuse(exc)
    steps: list[dict[str, object]] = []
    stream = None
    try:
        if args.out:
            stream = args.out.open("x", encoding="utf-8")
        rpc = lambda method, values: target_plugin_rpc.call(method, values, target_plugin_rpc.DEFAULT_DECKY_URL, 60)  # noqa: E731
        if args.restore is not None:
            report = restore(args.appid, json.loads(args.restore.read_text(encoding="utf-8")), rpc,
                             test_tables=args.test_table, steps=steps)
            code = 0 if report["ok"] else 1
        else:
            if args.snapshot is not None:
                # Written before the switch changes anything, and never over
                # an earlier one: that one may be the only record of the game.
                # Read first, so a backend that cannot answer leaves no empty
                # file behind for the next attempt to refuse.
                taken = snapshot(args.appid, rpc)
                with args.snapshot.open("x", encoding="utf-8") as recorded:
                    json.dump(taken, recorded, indent=2)
                    recorded.write("\n")
            if args.selected:
                # Read from the backend rather than given, so starting the
                # table a game already uses needs no second lookup of its SHA.
                args.table_sha = _profile(rpc, args.appid).get("table_sha256")
                if not args.table_sha:
                    raise SwitchRefused(f"AppID {args.appid} has no table selected; give --table-sha")
            if args.table_sha is None:
                report = {"schema": 1, "app_id": args.appid, "ok": True, "snapshot": str(args.snapshot)}
            else:
                report = switch(args.appid, args.table_sha, rpc, consent=args.consent, steps=steps)
            code = 0
    except (OSError, ValueError, RuntimeError, TypeError) as exc:
        report = {"schema": 1, "app_id": args.appid, "table_sha256": args.table_sha, "ok": False,
                  "error": str(exc), "steps": steps}
        print(f"table switch: {exc}", file=sys.stderr)
        code = 2
    encoded = json.dumps(report, indent=2, allow_nan=False) + "\n"
    if stream:
        stream.write(encoded)
        stream.close()
    print(encoded, end="")
    return code


if __name__ == "__main__":
    raise SystemExit(main())
