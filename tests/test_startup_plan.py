"""Auto-load intent and exact expanded startup-plan contracts.

Each test fails on the code that preceded it: a configured value was written at
startup for a cheat the user had explicitly switched off under a script startup
left off, `Disable all` left
explicit-off intent for records their own script destroys, the persisted budget
ignored the enclosing scripts the descriptor adds, and Auto-load could not be
disarmed once its own prerequisites broke.
"""
from pathlib import Path
import logging
import struct

import pytest

from ce_decky.ct_inspector import inspect_table
from ce_decky.paths import PluginPaths
from ce_decky.profiles import ConfiguredValue, GameProfile, StartupPreference
from ce_decky.service import PluginService
from ce_decky.session_protocol import MAX_STARTUP_ACTIONS, effective_startup_plan, startup_left_on

FLAG_TABLE = """<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="45">
  <CheatEntries>
    <CheatEntry>
      <ID>1</ID><Description>Enable</Description><VariableType>Auto Assembler Script</VariableType>
      <AssemblerScript>[ENABLE]
registersymbol(bEnableGodMode)
registersymbol(bEnableOneHitKill)
lblGodMode:
cmp dword ptr [bEnableGodMode],1
jne short lblGodModeSkip
mulss xmm0,[fGodModeMod]
lblGodModeSkip:
jmp lblGodModeRet
lblOneHitKill:
cmp dword ptr [bEnableOneHitKill],1
jne short lblOneHitKillSkip
mulss xmm1,[fOneHitKillMod]
lblOneHitKillSkip:
jmp lblOneHitKillRet
bEnableGodMode:
  dd 1
bEnableOneHitKill:
  dd 1</AssemblerScript>
      <CheatEntries>
        <CheatEntry>
          <ID>2</ID><Description>bEnableGodMode</Description><VariableType>4 Bytes</VariableType>
          <Address>bEnableGodMode</Address>
          <DropDownList>0:Disabled
1:Enabled</DropDownList>
        </CheatEntry>
        <CheatEntry>
          <ID>3</ID><Description>bEnableOneHitKill</Description><VariableType>4 Bytes</VariableType>
          <Address>bEnableOneHitKill</Address>
          <DropDownList>0:Disabled
1:Enabled</DropDownList>
        </CheatEntry>
      </CheatEntries>
    </CheatEntry>
  </CheatEntries>
</CheatTable>
"""

NESTED_TABLE = """<?xml version="1.0" encoding="utf-8"?>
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


def _write_fake_pe(path: Path) -> None:
    data = bytearray(300_000)
    data[:2] = b"MZ"
    struct.pack_into("<I", data, 0x3C, 0x80)
    data[0x80:0x84] = b"PE\x00\x00"
    path.write_bytes(data)


def _service(tmp_path: Path, name: str) -> PluginService:
    service = PluginService(PluginPaths.for_tests(tmp_path), logging.getLogger(name))
    service.initialize()
    ce_root = service.paths.user_home / "CE"
    (ce_root / "autorun").mkdir(parents=True, exist_ok=True)
    (ce_root / "main.lua").write_text("require('defines')\n", encoding="utf-8")
    executable = ce_root / "Cheat Engine.exe"
    _write_fake_pe(executable)
    service.import_ce(str(executable))
    return service


def _nested_profile(service: PluginService, tmp_path: Path, app_id: int):
    source = tmp_path / f"nested-{app_id}.CT"
    source.write_text(NESTED_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    service.save_profile(app_id, "Game", False, table["sha256"], "game.exe")
    service.set_execution_consent(app_id, table["sha256"], True)
    return table


def _inspection(service: PluginService, digest: str):
    return inspect_table(service.table_store.verified_blob(digest), digest)


def _profile(**overrides) -> GameProfile:
    base = dict(
        app_id=1, name="Game", is_shortcut=False, table_sha256="a" * 64,
        target_process="game.exe", execution_consent_sha256="a" * 64,
        autoload_enabled=True,
    )
    base.update(overrides)
    return GameProfile(**base)


def test_an_off_cheat_gets_its_typed_value_only_under_a_script_startup_runs(tmp_path: Path):
    """A value typed in Configure cheats for a record remembered off.

    Written once under a script this startup runs, because that is a script's
    setting and is often remembered off (maintainer, 2026-10-23); never under a
    script startup leaves off, where the record does not exist; and with nothing
    typed, nothing is written.
    """
    service = _service(tmp_path, "m26")
    table = _nested_profile(service, tmp_path, 920)
    inspection = _inspection(service, table["sha256"])

    def plan(**overrides):
        profile = _profile(table_sha256=table["sha256"], execution_consent_sha256=table["sha256"], **overrides)
        return {(action.record_id, action.kind): action.value for action in effective_startup_plan(profile, inspection)}

    running = plan(remembered=[StartupPreference(2, False, None), StartupPreference(3, True, None)],
                   configured_values=[ConfiguredValue(2, "9999")])
    assert running[(2, "value")] == "9999"
    assert running[(2, "active")] == "0", "written once, never switched on"
    assert (3, "active") in running and (1, "active") in running

    left_off = plan(remembered=[StartupPreference(2, False, None)], configured_values=[ConfiguredValue(2, "9999")])
    assert not any(record_id == 2 for record_id, _ in left_off)

    nothing_typed = plan(remembered=[StartupPreference(2, False, "100"), StartupPreference(3, True, None)])
    assert (2, "value") not in nothing_typed


MIXED_TABLE = NESTED_TABLE.replace(
    "  </CheatEntries>\n</CheatTable>",
    "    <CheatEntry>\n"
    "      <ID>4</ID><Description>Money</Description><VariableType>4 Bytes</VariableType>\n"
    "      <Address>game.exe+9abc</Address>\n"
    "    </CheatEntry>\n"
    "  </CheatEntries>\n</CheatTable>",
)


def _mixed_plan(service: PluginService, tmp_path: Path, app_id: int, **overrides):
    source = tmp_path / f"mixed-{app_id}.CT"
    source.write_text(MIXED_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    profile = _profile(table_sha256=table["sha256"], execution_consent_sha256=table["sha256"], **overrides)
    actions = effective_startup_plan(profile, _inspection(service, table["sha256"]))
    return {(action.record_id, action.kind): action.value for action in actions}


def test_a_value_typed_for_a_cheat_that_stays_off_is_not_written_at_startup(tmp_path: Path):
    """A value is written for a record switched on, or for a running script's setting.

    A value configured while its cheat was off became a write on every launch,
    and under a script that startup left off it was a write to a record that
    does not exist, which failed the whole Auto-load.
    """
    service = _service(tmp_path, "m60")

    # A top-level value configured for later, beside a cheat that is on.
    plan = _mixed_plan(service, tmp_path, 960,
                       remembered=[StartupPreference(3, True, None)],
                       configured_values=[ConfiguredValue(4, "9999")])
    assert (4, "value") not in plan and (4, "active") not in plan
    assert (3, "active") in plan

    # A child of a script this startup leaves off: no write, and nothing to wait for.
    plan = _mixed_plan(service, tmp_path, 961, configured_values=[ConfiguredValue(2, "50")])
    assert not any(record_id == 2 for record_id, _ in plan)

    # Remembered off with a value, which older builds stored for a cheat
    # switched off by hand: nothing written, nothing waited for.
    plan = _mixed_plan(service, tmp_path, 962,
                       remembered=[StartupPreference(2, False, "100"), StartupPreference(4, True, None)])
    assert not any(record_id == 2 for record_id, _ in plan)
    assert (4, "active") in plan

    # And the half the rule keeps: a script with its settings left off is a
    # cheat of its own, and the settings are what it reads, so they are
    # written although none of them is frozen.
    plan = _mixed_plan(service, tmp_path, 963,
                       remembered=[StartupPreference(1, True, None)],
                       configured_values=[ConfiguredValue(2, "50")])
    assert plan[(2, "value")] == "50"
    assert (2, "active") not in plan
    assert plan[(1, "active")] == "1"


VALUES_TABLE = """<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="45">
  <CheatEntries>
    <CheatEntry>
      <ID>40</ID><Description>Player</Description><VariableType>4 Bytes</VariableType>
      <Address>game.exe+100</Address>
      <CheatEntries>
        <CheatEntry>
          <ID>41</ID><Description>Health</Description><VariableType>4 Bytes</VariableType>
          <Address>game.exe+104</Address>
        </CheatEntry>
      </CheatEntries>
    </CheatEntry>
  </CheatEntries>
</CheatTable>
"""


def test_a_value_with_values_under_it_is_not_switched_on_to_reach_them(tmp_path: Path):
    # Only a script creates what is inside it. Auto-load switched on a value
    # parent for its child as if it were one, which froze a cheat nobody chose.
    service = _service(tmp_path, "m62")
    source = tmp_path / "values.CT"
    source.write_text(VALUES_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    profile = _profile(table_sha256=table["sha256"], execution_consent_sha256=table["sha256"],
                       remembered=[StartupPreference(41, True, "100")])

    actions = effective_startup_plan(profile, _inspection(service, table["sha256"]))

    assert [(action.record_id, action.kind) for action in actions] == [(41, "value"), (41, "active")]


def test_a_script_that_switches_its_own_flags_on_has_them_held_off_at_startup(tmp_path: Path):
    """The table author's defaults are not the user's selection.

    One real table declares 22 of its 24 flags as on, so enabling the script the
    remembered cheat needs brings the rest of the table with it while the panel
    counts the one cheat. The panel holds them off for a press it makes itself;
    without this the next Auto-load puts them straight back.
    """
    service = _service(tmp_path, "m41")
    source = tmp_path / "flags.CT"
    source.write_text(FLAG_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    service.save_profile(930, "Game", False, table["sha256"], "game.exe")
    service.set_execution_consent(930, table["sha256"], True)
    inspection = _inspection(service, table["sha256"])
    profile = _profile(
        table_sha256=table["sha256"], execution_consent_sha256=table["sha256"],
        remembered=[StartupPreference(2, True, "1")],
    )

    actions = effective_startup_plan(profile, inspection)
    by_record = {(action.record_id, action.kind): action for action in actions}
    # The script the chosen cheat needs, the chosen cheat itself with its own on
    # key, and the flag nobody asked for written to its off key.
    assert (1, "active") in by_record
    assert by_record[(2, "value")].value == "1"
    assert by_record[(3, "value")].value == "0"
    # Never switched, only written: a record that is off is off.
    assert (3, "active") not in by_record
    # And the write lands after the script that creates the record.
    order = [(action.record_id, action.kind) for action in actions]
    assert order.index((1, "active")) < order.index((3, "value"))


UNSAFE_FLAG_TABLE = """<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="45">
  <CheatEntries>
    <CheatEntry>
      <ID>1</ID><Description>Enable</Description><VariableType>Auto Assembler Script</VariableType>
      <AssemblerScript>[ENABLE]
lblSafe:
cmp dword ptr [bEnableSafe],1
jne short lblSafeSkip
mulss xmm0,[fSafeMod]
lblSafeSkip:
jmp lblSafeRet
lblUnsafe:
sub rcx,rsi
cmp dword ptr [bEnableUnsafe],1
jne lblUnsafeSkip
add rcx,rsi
lblUnsafeSkip:
jmp lblUnsafeRet
bEnableSafe:
  dd 1
bEnableUnsafe:
  dd 1</AssemblerScript>
      <CheatEntries>
        <CheatEntry>
          <ID>2</ID><Description>Asked for</Description><VariableType>4 Bytes</VariableType>
          <Address>game.exe+1234</Address>
        </CheatEntry>
        <CheatEntry>
          <ID>3</ID><Description>bEnableSafe</Description><VariableType>4 Bytes</VariableType>
          <Address>bEnableSafe</Address>
          <DropDownList>0:Disabled
1:Enabled</DropDownList>
        </CheatEntry>
        <CheatEntry>
          <ID>4</ID><Description>bEnableUnsafe</Description><VariableType>4 Bytes</VariableType>
          <Address>bEnableUnsafe</Address>
          <DropDownList>0:Disabled
1:Enabled</DropDownList>
        </CheatEntry>
      </CheatEntries>
    </CheatEntry>
  </CheatEntries>
</CheatTable>
"""


def test_auto_load_holds_off_only_the_flags_whose_code_says_it_may(tmp_path: Path):
    """Apply and Auto-load put the same cheats on, so they may not disagree.

    A flag whose hook hands the game back an offset on the branch taken when it
    is off is one Apply leaves alone. Writing it at startup instead would make
    the guarantee depend on which of the two switched the script on, and the
    crash it causes arrives minutes later with nothing to connect it to a press.
    """
    service = _service(tmp_path, "m43")
    source = tmp_path / "unsafe-flags.CT"
    source.write_text(UNSAFE_FLAG_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    service.save_profile(932, "Game", False, table["sha256"], "game.exe")
    service.set_execution_consent(932, table["sha256"], True)
    inspection = _inspection(service, table["sha256"])
    profile = _profile(
        table_sha256=table["sha256"], execution_consent_sha256=table["sha256"],
        remembered=[StartupPreference(2, True, None)],
    )

    actions = effective_startup_plan(profile, inspection)
    by_record = {(action.record_id, action.kind): action for action in actions}

    assert by_record[(3, "value")].value == "0", "the flag whose code was read stays held off"
    assert (4, "value") not in by_record, "the one that could not be proven stays on"
    assert (4, "active") not in by_record


def test_a_cheat_the_user_switched_off_keeps_its_own_choice_at_startup(tmp_path: Path):
    """Holding a script's defaults off may not overwrite an explicit selection."""
    service = _service(tmp_path, "m42")
    source = tmp_path / "flags-explicit.CT"
    source.write_text(FLAG_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    service.save_profile(931, "Game", False, table["sha256"], "game.exe")
    service.set_execution_consent(931, table["sha256"], True)
    inspection = _inspection(service, table["sha256"])
    profile = _profile(
        table_sha256=table["sha256"], execution_consent_sha256=table["sha256"],
        remembered=[StartupPreference(2, True, "1"), StartupPreference(3, True, "1")],
    )

    actions = effective_startup_plan(profile, inspection)
    by_record = {(action.record_id, action.kind): action for action in actions}
    assert by_record[(3, "value")].value == "1"
    assert (3, "active") in by_record


def test_a_flag_switched_off_with_no_key_is_held_off_when_another_cheat_starts_its_script(tmp_path: Path):
    """Off with no key is how a switch that went down with its script is remembered.

    Naming it was enough to skip it, and making it inactive only releases a
    freeze, so the script's own on value stayed in the game: the cheat the user
    switched off ran again whenever another cheat started the same script.
    """
    service = _service(tmp_path, "m63")
    source = tmp_path / "flags-off.CT"
    source.write_text(FLAG_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    inspection = _inspection(service, table["sha256"])
    profile = _profile(
        table_sha256=table["sha256"], execution_consent_sha256=table["sha256"],
        remembered=[StartupPreference(2, True, "1"), StartupPreference(3, False, None)],
    )

    actions = effective_startup_plan(profile, inspection)
    order = [(action.record_id, action.kind) for action in actions]
    by_record = {(action.record_id, action.kind): action.value for action in actions}
    assert by_record[(1, "active")] == "1"
    assert by_record[(2, "active")] == "1"
    assert by_record[(3, "value")] == "0"
    assert by_record[(3, "active")] == "0"
    # One write per record, after the script that creates it.
    assert order.count((3, "value")) == 1
    assert order.index((1, "active")) < order.index((3, "value")) < order.index((3, "active"))
    assert startup_left_on(profile, inspection) == ()

    # A switch takes no typed value: its on key is the cheat on.
    profile = _profile(
        table_sha256=table["sha256"], execution_consent_sha256=table["sha256"],
        remembered=[StartupPreference(2, True, "1"), StartupPreference(3, False, None)],
        configured_values=[ConfiguredValue(3, "1")],
    )
    by_record = {(action.record_id, action.kind): action.value for action in effective_startup_plan(profile, inspection)}
    assert by_record[(3, "value")] == "0"

    # Switched off by hand with its off key: that key, once.
    profile = _profile(
        table_sha256=table["sha256"], execution_consent_sha256=table["sha256"],
        remembered=[StartupPreference(2, True, "1"), StartupPreference(3, False, "0")],
    )
    order = [(action.record_id, action.kind, action.value) for action in effective_startup_plan(profile, inspection)]
    assert order.count((3, "value", "0")) == 1


def test_a_flag_switched_off_with_no_key_whose_off_is_unsafe_is_named_rather_than_written(tmp_path: Path):
    service = _service(tmp_path, "m64")
    source = tmp_path / "unsafe-off.CT"
    source.write_text(UNSAFE_FLAG_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    inspection = _inspection(service, table["sha256"])
    profile = _profile(
        table_sha256=table["sha256"], execution_consent_sha256=table["sha256"],
        remembered=[StartupPreference(2, True, None), StartupPreference(4, False, None)],
    )

    by_record = {(action.record_id, action.kind): action.value for action in effective_startup_plan(profile, inspection)}
    assert (4, "value") not in by_record, "a flag whose off is not proven safe is never written at startup"
    assert by_record[(3, "value")] == "0"
    assert startup_left_on(profile, inspection) == (4,)


def test_a_cheat_switched_off_beside_one_that_keeps_its_script_on_gets_no_read_back_value(tmp_path: Path):
    """The value an off cheat remembers is what it held while it was on.

    A sibling keeping the script running made that value look like the script's
    setting, so every Auto-load wrote game memory for a cheat switched off. A
    value with no switch state of its own is held to the same rule: what was
    read back there is not written, and one typed in Configure cheats is.
    """
    service = _service(tmp_path, "m65")
    plan = _mixed_plan(service, tmp_path, 965,
                       remembered=[StartupPreference(2, False, "100"), StartupPreference(3, True, "5")])
    assert (2, "value") not in plan
    assert plan[(3, "value")] == "5" and plan[(3, "active")] == "1"
    assert plan[(1, "active")] == "1"

    # A read-back with no switch state is the number the game held last
    # session, and replaying it put the game back there (maintainer, 2026-11-01).
    plan = _mixed_plan(service, tmp_path, 966,
                       remembered=[StartupPreference(2, None, "100"), StartupPreference(3, True, None)])
    assert (2, "value") not in plan
    assert (2, "active") not in plan

    plan = _mixed_plan(service, tmp_path, 968,
                       remembered=[StartupPreference(2, None, "100"), StartupPreference(3, True, None)],
                       configured_values=[ConfiguredValue(2, "250")])
    assert plan[(2, "value")] == "250"
    assert (2, "active") not in plan

    # A value set for startup through the legacy call is a choice too, with
    # Auto-load on or off, and a read-back remembered over it does not win.
    for app_id, autoload in ((969, True), (970, False)):
        plan = _mixed_plan(service, tmp_path, app_id, autoload_enabled=autoload,
                           startup=[StartupPreference(2, None, "77"), StartupPreference(3, True, None)],
                           remembered=[StartupPreference(2, None, "100")])
        assert plan[(2, "value")] == "77"

    # Typed in Configure cheats beside an explicit off: the typed value, not
    # the one read back (maintainer, 2026-10-23).
    plan = _mixed_plan(service, tmp_path, 967,
                       remembered=[StartupPreference(2, False, "100"), StartupPreference(3, True, None)],
                       configured_values=[ConfiguredValue(2, "250")])
    assert plan[(2, "value")] == "250"


TOP_SWITCH_TABLE = FLAG_TABLE.replace(
    "  </CheatEntries>\n</CheatTable>",
    "    <CheatEntry>\n"
    "      <ID>10</ID><Description>No clip</Description><VariableType>Byte</VariableType>\n"
    "      <Address>game.exe+10</Address>\n"
    "      <DropDownList>0:Off\n1:On</DropDownList>\n"
    "    </CheatEntry>\n"
    "    <CheatEntry>\n"
    "      <ID>11</ID><Description>Money</Description><VariableType>4 Bytes</VariableType>\n"
    "      <Address>game.exe+20</Address>\n"
    "    </CheatEntry>\n"
    "    <CheatEntry>\n"
    "      <ID>12</ID><Description>God mode</Description><VariableType>4 Bytes</VariableType>\n"
    "      <Address>bEnableGodMode</Address>\n"
    "      <DropDownList>0:Disabled\n1:Enabled</DropDownList>\n"
    "    </CheatEntry>\n"
    "  </CheatEntries>\n</CheatTable>",
)


def _top_switch_plan(service: PluginService, tmp_path: Path, app_id: int, remembered):
    source = tmp_path / f"top-switch-{app_id}.CT"
    source.write_text(TOP_SWITCH_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    profile = _profile(table_sha256=table["sha256"], execution_consent_sha256=table["sha256"], remembered=remembered)
    return [(action.record_id, action.kind, action.value)
            for action in effective_startup_plan(profile, _inspection(service, table["sha256"]))]


def test_a_switch_no_script_creates_keeps_its_off_key_at_startup(tmp_path: Path):
    """A top-level switch switched off is written off, not only released.

    Its address is the game's, so it is there to be written whatever else the
    startup does. Making it inactive alone left a flag written on at its on
    value, running under a switch the panel showed off.
    """
    service = _service(tmp_path, "m66")
    source = tmp_path / "top-switch-shape.CT"
    source.write_text(TOP_SWITCH_TABLE, encoding="utf-8")
    shape = {control.id: control for control in _inspection(service, service.import_table(str(source))["sha256"]).controls}
    assert shape[10].switch_on_value == "1" and not shape[10].script_owned
    assert shape[12].switch_on_value == "1" and shape[12].script_owned

    # Beside an independent cheat that is on.
    plan = _top_switch_plan(service, tmp_path, 970, [StartupPreference(10, False, "0"), StartupPreference(11, True, "5")])
    assert plan.count((10, "value", "0")) == 1
    assert (10, "active", "0") in plan
    assert plan.index((10, "value", "0")) < plan.index((10, "active", "0"))
    assert not any(record_id == 10 and value == "1" for record_id, _, value in plan)

    # Alone: no script is needed to reach it, so nothing is started for it.
    plan = _top_switch_plan(service, tmp_path, 971, [StartupPreference(10, False, "0")])
    assert (10, "value", "0") in plan
    assert not any(record_id == 1 for record_id, _, _ in plan)

    # An ordinary value switched off keeps no startup write.
    plan = _top_switch_plan(service, tmp_path, 972, [StartupPreference(11, False, "9999"), StartupPreference(10, True, "1")])
    assert not any(record_id == 11 and kind == "value" for record_id, kind, _ in plan)

    # A switch whose address a script allocates is not there while that script
    # is off, so its off key is not asked for at the top level either.
    plan = _top_switch_plan(service, tmp_path, 973, [StartupPreference(12, False, "0"), StartupPreference(11, True, "5")])
    assert not any(record_id == 12 and kind == "value" for record_id, kind, _ in plan)

    # Nested under a script this startup leaves off: nothing waited for.
    plan = _top_switch_plan(service, tmp_path, 974, [StartupPreference(3, False, "0"), StartupPreference(11, True, "5")])
    assert not any(record_id == 3 for record_id, _, _ in plan)


def test_the_panel_is_given_only_the_off_keys_stop_ce_would_write(tmp_path: Path):
    """Disable all wrote every switch's off key, including a flag whose off write
    was not proven safe, which Stop CE refuses because it can crash the game."""
    service = _service(tmp_path, "m67")
    source = tmp_path / "unsafe-panel.CT"
    source.write_text(UNSAFE_FLAG_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    offered = dict(map(tuple, service.inspect_table_sha(table["sha256"])["switch_off_values"]))
    assert offered == {3: "0"}, "the safe flag only; the unsafe one is released, never written"

    source = tmp_path / "game-switch-panel.CT"
    source.write_text(TOP_SWITCH_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    offered = dict(map(tuple, service.inspect_table_sha(table["sha256"])["switch_off_values"]))
    # A switch whose address the game owns needs its off key or it stays on,
    # and a flag beside the script that allocates it gets one only because
    # that script's own code was read as surviving it.
    assert offered.get(10) == "0"
    assert offered.get(12) == "0"


SIBLING_FLAG_TABLE = """<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="45">
  <CheatEntries>
    <CheatEntry>
      <ID>1</ID><Description>Enable</Description><VariableType>Auto Assembler Script</VariableType>
      <AssemblerScript>[ENABLE]
registersymbol(bEnableSafe)
registersymbol(bEnableUnsafe)
registersymbol(bShared)
lblSafe:
cmp dword ptr [bEnableSafe],1
jne short lblSafeSkip
mulss xmm0,[fSafeMod]
lblSafeSkip:
jmp lblSafeRet
lblUnsafe:
sub rcx,rsi
cmp dword ptr [bEnableUnsafe],1
jne lblUnsafeSkip
add rcx,rsi
lblUnsafeSkip:
jmp lblUnsafeRet
bEnableSafe:
  dd 1
bEnableUnsafe:
  dd 1
bShared:
  dd 1</AssemblerScript>
      <CheatEntries>
        <CheatEntry>
          <ID>2</ID><Description>Asked for</Description><VariableType>4 Bytes</VariableType>
          <Address>game.exe+1234</Address>
        </CheatEntry>
      </CheatEntries>
    </CheatEntry>
    <CheatEntry>
      <ID>3</ID><Description>bEnableSafe</Description><VariableType>4 Bytes</VariableType>
      <Address>bEnableSafe</Address>
      <DropDownList>0:Disabled
1:Enabled</DropDownList>
    </CheatEntry>
    <CheatEntry>
      <ID>4</ID><Description>bEnableUnsafe</Description><VariableType>4 Bytes</VariableType>
      <Address>bEnableUnsafe</Address>
      <DropDownList>0:Disabled
1:Enabled</DropDownList>
    </CheatEntry>
    <CheatEntry>
      <ID>5</ID><Description>Other</Description><VariableType>Auto Assembler Script</VariableType>
      <AssemblerScript>[ENABLE]
registersymbol(bShared)
bShared:
  dd 1</AssemblerScript>
    </CheatEntry>
    <CheatEntry>
      <ID>6</ID><Description>bShared</Description><VariableType>4 Bytes</VariableType>
      <Address>bShared</Address>
      <DropDownList>0:Disabled
1:Enabled</DropDownList>
    </CheatEntry>
  </CheatEntries>
</CheatTable>
"""


def test_a_flag_filed_beside_its_script_is_that_scripts_and_is_held_off_after_it(tmp_path: Path):
    """A script's flag at the top level, beside the script that allocates it.

    The declaration and the safety reading only ever reached records inside a
    script, so this flag was neither held off when another cheat started its
    script nor named among the cheats left on. One script defining the name is
    the evidence; two leave it unattributed.
    """
    service = _service(tmp_path, "m68")
    source = tmp_path / "sibling.CT"
    source.write_text(SIBLING_FLAG_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    inspection = _inspection(service, table["sha256"])
    shape = {control.id: control for control in inspection.controls}
    assert (shape[3].owner_script_id, shape[3].declared_default, shape[3].switch_off_is_safe) == (1, "1", True)
    assert (shape[4].owner_script_id, shape[4].declared_default, shape[4].switch_off_is_safe) == (1, "1", False)
    assert (shape[6].owner_script_id, shape[6].declared_default) == (None, None)

    def plan(remembered):
        profile = _profile(table_sha256=table["sha256"], execution_consent_sha256=table["sha256"], remembered=remembered)
        return [(action.record_id, action.kind, action.value) for action in effective_startup_plan(profile, inspection)], profile

    # Another cheat starts the script: the safe flag is written off after it,
    # the unsafe one is left on and named.
    steps, profile = plan([StartupPreference(2, True, None)])
    assert (3, "value", "0") in steps
    assert steps.index((1, "active", "1")) < steps.index((3, "value", "0"))
    assert not any(record_id == 4 for record_id, _, _ in steps)
    assert startup_left_on(profile, inspection) == (4,)

    # Switched off by hand with its off key, while startup runs its script:
    # that key, once, after the script.
    steps, _ = plan([StartupPreference(2, True, None), StartupPreference(3, False, "0")])
    assert steps.count((3, "value", "0")) == 1
    assert steps.index((1, "active", "1")) < steps.index((3, "value", "0"))

    # Its script not started: nothing to write to, so nothing is written.
    steps, _ = plan([StartupPreference(3, False, "0")])
    assert not any(record_id == 3 and kind == "value" for record_id, kind, _ in steps)

    # Stop CE and Disable all: the safe one's off key, never the unsafe one's.
    offered = dict(map(tuple, service.inspect_table_sha(table["sha256"])["switch_off_values"]))
    assert offered.get(3) == "0" and 4 not in offered


NESTED_ELSEWHERE_TABLE = SIBLING_FLAG_TABLE.replace(
    """    <CheatEntry>
      <ID>3</ID><Description>bEnableSafe</Description><VariableType>4 Bytes</VariableType>
      <Address>bEnableSafe</Address>
      <DropDownList>0:Disabled
1:Enabled</DropDownList>
    </CheatEntry>
    <CheatEntry>
      <ID>4</ID><Description>bEnableUnsafe</Description><VariableType>4 Bytes</VariableType>
      <Address>bEnableUnsafe</Address>
      <DropDownList>0:Disabled
1:Enabled</DropDownList>
    </CheatEntry>
""",
    """    <CheatEntry>
      <ID>7</ID><Description>Display</Description><VariableType>Auto Assembler Script</VariableType>
      <AssemblerScript>[ENABLE]</AssemblerScript>
      <CheatEntries>
        <CheatEntry>
          <ID>3</ID><Description>bEnableSafe</Description><VariableType>4 Bytes</VariableType>
          <Address>bEnableSafe</Address>
          <DropDownList>0:Disabled
1:Enabled</DropDownList>
        </CheatEntry>
        <CheatEntry>
          <ID>4</ID><Description>bEnableUnsafe</Description><VariableType>4 Bytes</VariableType>
          <Address>bEnableUnsafe</Address>
          <DropDownList>0:Disabled
1:Enabled</DropDownList>
        </CheatEntry>
      </CheatEntries>
    </CheatEntry>
""",
)


def test_a_flag_inside_an_unrelated_script_is_written_only_once_that_script_runs_too(tmp_path: Path):
    """Script 1 allocates the flags; their records sit inside script 7.

    Starting 1 gives the flags their on value without creating the records, so
    a hold-off write waited for a record that never appeared and rolled back
    the whole startup. The flag is named instead, and written only where 7
    starts too, after both. Nothing starts 7 for the sake of it.
    """
    service = _service(tmp_path, "m69")
    source = tmp_path / "nested-elsewhere.CT"
    source.write_text(NESTED_ELSEWHERE_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    inspection = _inspection(service, table["sha256"])
    shape = {control.id: control for control in inspection.controls}
    assert (shape[3].owner_script_id, shape[3].declared_default, shape[3].switch_off_is_safe) == (1, "1", True)
    # The panel decides the same from the payload it is sent.
    assert shape[3].as_dict()["owner_script_id"] == 1

    def plan(remembered):
        profile = _profile(table_sha256=table["sha256"], execution_consent_sha256=table["sha256"], remembered=remembered)
        return [(action.record_id, action.kind, action.value) for action in effective_startup_plan(profile, inspection)], profile

    # 1 starts, 7 stays off: no write to a record that cannot appear, the
    # chosen cheat still loads, and both flags are named as left on.
    steps, profile = plan([StartupPreference(2, True, None)])
    assert not any(record_id in (3, 4, 7) for record_id, _, _ in steps)
    assert (2, "active", "1") in steps
    assert startup_left_on(profile, inspection) == (3, 4)

    # Both start: the safe flag is written off after both, the unsafe one named.
    steps, profile = plan([StartupPreference(2, True, None), StartupPreference(7, True, None)])
    write = steps.index((3, "value", "0"))
    assert steps.index((1, "active", "1")) < write and steps.index((7, "active", "1")) < write
    assert not any(record_id == 4 and kind == "value" for record_id, kind, _ in steps)
    assert startup_left_on(profile, inspection) == (4,)

    # Switched off by hand, 7 off: nothing to write to, so nothing is written.
    steps, _ = plan([StartupPreference(2, True, None), StartupPreference(3, False, "0")])
    assert not any(record_id == 3 and kind == "value" for record_id, kind, _ in steps)


def test_an_orphan_off_action_is_never_asked_of_a_record_its_script_will_not_create(tmp_path: Path):
    service = _service(tmp_path, "m12")
    table = _nested_profile(service, tmp_path, 921)
    inspection = _inspection(service, table["sha256"])
    # Exactly what `Disable all` used to persist: everything explicitly off.
    profile = _profile(
        table_sha256=table["sha256"], execution_consent_sha256=table["sha256"],
        remembered=[StartupPreference(1, False, None), StartupPreference(2, False, None), StartupPreference(3, False, None)],
    )

    actions = effective_startup_plan(profile, inspection)
    assert {action.record_id for action in actions} == {1}, (
        "children whose enclosing script this startup leaves off can never materialize"
    )


def test_persistence_counts_the_enclosing_scripts_the_descriptor_will_add(tmp_path: Path):
    service = _service(tmp_path, "m18")
    table = _nested_profile(service, tmp_path, 922)
    inspection = _inspection(service, table["sha256"])
    profile = _profile(
        table_sha256=table["sha256"], execution_consent_sha256=table["sha256"],
        remembered=[StartupPreference(2, True, "1"), StartupPreference(3, True, "2")],
    )
    # Two records with an active state and a value are four explicit fields; the
    # descriptor also activates the script that creates them.
    assert len(effective_startup_plan(profile, inspection)) == 5


def test_only_the_cheats_a_plan_switches_on_can_prove_the_table_works(tmp_path: Path):
    service = _service(tmp_path, "m18b")
    table = _nested_profile(service, tmp_path, 927)
    inspection = _inspection(service, table["sha256"])
    profile = _profile(
        table_sha256=table["sha256"], execution_consent_sha256=table["sha256"],
        remembered=[StartupPreference(2, True, None), StartupPreference(3, True, None)],
    )
    actions = effective_startup_plan(profile, inspection)
    # The enclosing script is added by the expansion and is machinery; the two
    # cheats inside it are what a successful startup could prove.
    assert {action.record_id for action in actions if action.proof} == {2, 3}
    off = _profile(
        table_sha256=table["sha256"], execution_consent_sha256=table["sha256"],
        remembered=[StartupPreference(2, False, None)],
    )
    assert not any(action.proof for action in effective_startup_plan(off, inspection))


def test_the_startup_plan_validator_answers_before_any_runtime_mutation(tmp_path: Path):
    service = _service(tmp_path, "m19")
    table = _nested_profile(service, tmp_path, 923)
    digest = table["sha256"]
    service.set_configured_values(923, digest, [{"record_id": 2, "value": "5"}])

    plan = service.validate_effective_startup_plan(
        923, digest, [{"record_id": 3, "active": True, "value": None}], None,
    )
    # The already-persisted configured value and the implicit script both count,
    # which is exactly what the panel's own field count could not see.
    assert plan["fits"] is True
    assert plan["action_count"] == 3
    assert plan["limit"] == MAX_STARTUP_ACTIONS


def test_autoload_can_always_be_switched_off_even_with_the_table_blob_gone(tmp_path: Path):
    service = _service(tmp_path, "m14")
    table = _nested_profile(service, tmp_path, 924)
    digest = table["sha256"]
    service.set_autoload(924, digest, True)

    blob = Path(str(service.table_store.verified_blob(digest)))
    blob.unlink()
    with pytest.raises(ValueError):
        service.set_autoload(924, digest, True)

    profile = service.set_autoload(924, digest, False)
    assert profile["autoload_enabled"] is False


def test_a_target_seen_before_the_spawn_survives_a_reload(tmp_path: Path):
    """Durable target liveness, so a fast exit is not missed twice over.

    Only a target that was observed alive may later be proved gone. That fact
    lived in one supervisor's local variable, so a game that exited between two
    three-second scans - or during a plugin reload - reset it, after which
    absence was ignored for the rest of the session and an owned Cheat Engine
    outlived the game it was started for.
    """
    import json
    import logging as _logging

    from ce_decky.ce_launch import CELaunchSupervisor

    paths = PluginPaths.for_tests(tmp_path)
    paths.ensure()
    supervisor = CELaunchSupervisor(
        paths.user_home, paths.ce_root, paths.state_root, _logging.getLogger("target-seen"),
        display_resolver=lambda _home: ":0",
    )
    supervisor.launch_record_root.mkdir(parents=True, exist_ok=True)
    record = {
        "schema": 5,
        "app_id": 700,
        "session_id": "123e4567-e89b-42d3-a456-426614174000",
        "pid": 4242,
        "pgid": 4242,
        "tool_id": "a" * 64,
        "executable": str((paths.ce_root / "runtime/cheatengine-x86_64.exe").absolute()),
        "descriptor_windows_path": "Z:\\s\\descriptor.txt",
        "descriptor_sha256": "d" * 64,
        "baseline_game_pids": [10],
        "bridge_sha256": "",
        "target_process": "game.exe",
        "target_seen": True,
        "started_at": 1.0,
    }
    (supervisor.launch_record_root / "700.json").write_text(json.dumps(record), encoding="utf-8")

    read = supervisor._read_record(700)
    assert read is not None and read["target_seen"] is True

    # A record written before this contract keeps the stricter behaviour.
    legacy = {key: value for key, value in record.items() if key != "target_seen"}
    legacy["schema"] = 4
    (supervisor.launch_record_root / "701.json").write_text(
        json.dumps({**legacy, "app_id": 701}), encoding="utf-8",
    )
    older = supervisor._read_record(701)
    assert older is not None and older["target_seen"] is False


def test_marking_the_target_seen_is_bound_to_the_exact_session(tmp_path: Path):
    import json
    import logging as _logging

    from ce_decky.ce_launch import CELaunchSupervisor

    paths = PluginPaths.for_tests(tmp_path)
    paths.ensure()
    supervisor = CELaunchSupervisor(
        paths.user_home, paths.ce_root, paths.state_root, _logging.getLogger("target-seen-exact"),
        display_resolver=lambda _home: ":0",
    )
    supervisor.launch_record_root.mkdir(parents=True, exist_ok=True)
    record = {
        "schema": 5, "app_id": 702, "session_id": "123e4567-e89b-42d3-a456-426614174000",
        "pid": 4242, "pgid": 4242, "tool_id": "a" * 64,
        "executable": str((paths.ce_root / "runtime/cheatengine-x86_64.exe").absolute()),
        "descriptor_windows_path": "Z:\\s\\descriptor.txt", "descriptor_sha256": "d" * 64,
        "baseline_game_pids": [10], "bridge_sha256": "", "target_process": "game.exe",
        "target_seen": False, "started_at": 1.0,
    }
    (supervisor.launch_record_root / "702.json").write_text(json.dumps(record), encoding="utf-8")

    # A different session must never mark this record.
    supervisor._mark_target_seen(702, "00000000-0000-4000-8000-000000000000")
    assert supervisor._read_record(702)["target_seen"] is False

    supervisor._mark_target_seen(702, "123e4567-e89b-42d3-a456-426614174000")
    assert supervisor._read_record(702)["target_seen"] is True


def test_the_legacy_startup_rpc_is_budgeted_against_the_expanded_plan(tmp_path: Path):
    """The old startup path skipped the exact expanded-plan guard.

    Remembered and configured writes count the enclosing scripts the descriptor
    will add; this one counted stored fields only, so a preference whose record
    needs an ancestor could be accepted and then make session preparation
    impossible.
    """
    service = _service(tmp_path, "r7")
    table = _nested_profile(service, tmp_path, 930)
    digest = table["sha256"]
    inspection = _inspection(service, digest)

    # The nested child needs its enclosing script, so the plan is larger than
    # the single field being stored.
    service.set_startup_preference(930, digest, 2, True, None)
    profile = service.profile_store.get(930)
    plan = effective_startup_plan(profile, inspection)
    assert {action.record_id for action in plan} == {1, 2}

    # With the ceiling lowered to the size of the stored fields alone, the
    # implicit ancestor is what pushes it over and the write is refused.
    import ce_decky.service as service_module

    original = service_module.MAX_STARTUP_ACTIONS
    service_module.MAX_STARTUP_ACTIONS = 1
    try:
        with pytest.raises(ValueError, match="expands to"):
            service.set_startup_preference(930, digest, 3, True, None)
    finally:
        service_module.MAX_STARTUP_ACTIONS = original

    # The refused preference was not persisted.
    assert {item.record_id for item in service.profile_store.get(930).startup} == {2}


READ_ONLY_EMPTY_TABLE = """<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="45">
  <CheatEntries>
    <CheatEntry>
      <ID>1</ID><Description>Locked</Description><VariableType>4 Bytes</VariableType>
      <Address>game.exe+1234</Address>
      <DropDownReadOnly>1</DropDownReadOnly>
    </CheatEntry>
  </CheatEntries>
</CheatTable>
"""


def test_a_read_only_record_with_no_declared_values_accepts_none_of_them(tmp_path: Path):
    """A record that declares itself read-only accepts only what it declares.

    Classifying it by whether the list happened to be non-empty made an empty
    one a plain value control: the picker offered a text field, and every
    backend guard was written as `read_only and values`, whose second half was
    false, so any value was accepted into the startup descriptor and the live
    command stream.
    """
    service = _service(tmp_path, "m5")
    source = tmp_path / "read-only.CT"
    source.write_text(READ_ONLY_EMPTY_TABLE, encoding="utf-8")
    table = service.import_table(str(source))
    digest = table["sha256"]
    service.save_profile(940, "Game", False, digest, "game.exe")
    service.set_execution_consent(940, digest, True)

    control = next(item for item in _inspection(service, digest).controls if item.id == 1)
    assert control.dropdown_read_only is True
    assert control.dropdown_values == ()
    # The frontend renders a text field for `value` and only a chooser for a
    # dropdown, so the classification is what keeps it non-editable.
    assert control.kind == "dropdown"

    # The live path validates the value only once it has a prepared session to
    # validate it against.
    service.prepare_session(940)
    for write in (
        lambda: service.set_startup_preference(940, digest, 1, None, "999"),
        lambda: service.set_remembered_cheats(940, digest, [{"record_id": 1, "active": None, "value": "999"}]),
        lambda: service.set_configured_values(940, digest, [{"record_id": 1, "value": "999"}]),
        lambda: service.write_runtime_commands(940, [{"generation": 1, "kind": "set_value", "record_id": 1, "value": "999"}]),
    ):
        with pytest.raises(ValueError, match="read-only dropdown"):
            write()


READ_ONLY_LISTS_TABLE = """<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="45">
  <CheatEntries>
    <CheatEntry>
      <ID>1</ID><Description>State</Description><VariableType>4 Bytes</VariableType>
      <Address>game.exe+1234</Address>
      <DropDownList ReadOnly="1">-1:Default
0:Unlocked
1:Locked
</DropDownList>
    </CheatEntry>
    <CheatEntry>
      <ID>2</ID><Description>Immortal</Description><VariableType>Byte</VariableType>
      <Address>game.exe+1238</Address>
      <DropDownList ReadOnly="1" DescriptionOnly="1" DisplayValueAsItem="1">0:Disabled
1:Enabled
*:--
</DropDownList>
    </CheatEntry>
  </CheatEntries>
</CheatTable>
"""


def test_a_value_saved_outside_a_read_only_list_is_kept_but_never_written(tmp_path: Path, caplog):
    """A value saved before 0.9.35 read Cheat Engine's read-only mark.

    Until then every list took a typed value, so a profile can hold one its
    list does not declare. Refusing it refused every Apply, which sends what
    the profile holds back, and every Auto-load of the table, over a record the
    panel no longer offers a field for. It is kept and never written; a switch
    that is on gets its on key, and a new value outside the list is refused.
    """
    service = _service(tmp_path, "kept-outside")
    source = tmp_path / "read-only-lists.CT"
    source.write_text(READ_ONLY_LISTS_TABLE, encoding="utf-8")
    digest = service.import_table(str(source))["sha256"]
    service.save_profile(950, "Game", False, digest, "game.exe")
    service.set_execution_consent(950, digest, True)
    service.set_autoload(950, digest, True)
    # Written straight to the store, the way the version before held them.
    service.profile_store.set_remembered(app_id=950, table_sha256=digest, states=[
        StartupPreference(1, True, "5"), StartupPreference(2, True, "*"),
    ])
    service.profile_store.set_configured_values(app_id=950, table_sha256=digest, values=[ConfiguredValue(1, "7")])

    profile = service.profile_store.get(950)
    inspection = _inspection(service, digest)
    plan = [(action.record_id, action.kind, action.value) for action in effective_startup_plan(profile, inspection)]
    assert (1, "active", "1") in plan and (2, "active", "1") in plan
    assert [item for item in plan if item[1] == "value"] == [(2, "value", "1")]

    # Apply sends both back unchanged beside a change elsewhere, and is saved.
    service.validate_effective_startup_plan(950, digest)
    kept = service.set_remembered_cheats(950, digest, [
        {"record_id": 1, "active": False, "value": "5"}, {"record_id": 2, "active": True, "value": "*"},
    ])
    assert kept["remembered"][0] == {"record_id": 1, "active": False, "value": "5"}
    assert service.set_configured_values(950, digest, [{"record_id": 1, "value": "7"}])["configured_values"] == [
        {"record_id": 1, "value": "7"},
    ]
    # A new one is still refused, on every path.
    for write in (
        lambda: service.set_remembered_cheats(950, digest, [{"record_id": 1, "active": True, "value": "6"}]),
        lambda: service.set_configured_values(950, digest, [{"record_id": 1, "value": "6"}]),
        lambda: service.set_startup_preference(950, digest, 1, None, "6"),
    ):
        with pytest.raises(ValueError, match="read-only dropdown"):
            write()

    # The launch says what it left out of the game.
    with caplog.at_level(logging.WARNING, logger="kept-outside"):
        service.prepare_session(950)
    line, = [record.getMessage() for record in caplog.records if "value_outside_read_only_list" in record.getMessage()]
    assert "count=3" in line and "1 remembered=5" in line and "2 remembered=*" in line and "1 configured=7" in line
    with pytest.raises(ValueError, match="read-only dropdown"):
        service.write_runtime_commands(950, [{"generation": 1, "kind": "set_value", "record_id": 1, "value": "5"}])


def test_an_action_waiting_on_a_script_that_was_itself_moved_is_kept():
    """A flag whose script is itself a flag-like record placed after its own owner.

    The move used to anchor each moved action to a script start kept in place,
    so one anchored to a start that had moved too was dropped from the plan.
    """
    from types import SimpleNamespace

    from ce_decky.session_protocol import StartupAction, _after_detached_owners

    def control(record_id, structure, kind="value", owner=None):
        return SimpleNamespace(
            id=record_id, structure=structure, kind=kind, group_header=False, owner_script_id=owner,
        )

    controls = {
        1: control(1, ("0",), "script"),
        2: control(2, ("1",), "script", owner=1),
        3: control(3, ("2",), owner=2),
    }
    actions = [
        StartupAction(record_id=3, kind="value", value="0", path=()),
        StartupAction(record_id=2, kind="active", value="1", path=()),
        StartupAction(record_id=1, kind="active", value="1", path=()),
    ]
    ordered = _after_detached_owners(actions, controls)
    assert sorted(ordered, key=lambda action: action.record_id) == sorted(actions, key=lambda action: action.record_id)
    assert ordered.index(actions[2]) < ordered.index(actions[1]) < ordered.index(actions[0])
