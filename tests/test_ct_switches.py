"""What makes a record an on/off switch when it carries no on/off list of its own."""
from __future__ import annotations

from hashlib import sha256
import json
from pathlib import Path
from time import process_time
from xml.etree.ElementTree import Element
from xml.sax.saxutils import escape

import pytest

from ce_decky import session_protocol
from ce_decky.ct_flags import two_valued_flags
from ce_decky.ct_hooks import bytes_held, flags_safe_to_switch_off
from ce_decky.ct_inspector import MAX_DROPDOWN_BYTES, _address_symbols, _place_at, inspect_table
from ce_decky.profiles import ConfiguredValue, GameProfile, StartupPreference
from ce_decky.session_protocol import (
    effective_startup_plan, outside_read_only_list, script_switch_ids, startup_left_on, switch_off_owners, switch_off_values,
)

ON_OFF = "<DropDownList>0:Disabled\n1:Enabled</DropDownList>"


def _entry(record_id: int, name: str, *, kind: str = "4 Bytes", address: str = "game.exe+10", more: str = "", inside: str = "") -> str:
    nested = f"<CheatEntries>{inside}</CheatEntries>" if inside else ""
    return (
        f'<CheatEntry><ID>{record_id}</ID><Description>{escape(name)}</Description>{more}'
        f'<VariableType>{kind}</VariableType><Address>{escape(address)}</Address>{nested}</CheatEntry>'
    )


def _link(record_id: int, name: str, target: str, more: str = "") -> str:
    return _entry(record_id, name, more=f"<DropDownListLink>{escape(target)}</DropDownListLink>{more}")


def _group(record_id: int, name: str, more: str) -> str:
    return f'<CheatEntry><ID>{record_id}</ID><Description>{escape(name)}</Description>{more}<GroupHeader>1</GroupHeader></CheatEntry>'


def _script(record_id: int, text: str, inside: str = "") -> str:
    nested = f"<CheatEntries>{inside}</CheatEntries>" if inside else ""
    return (
        f'<CheatEntry><ID>{record_id}</ID><Description>"Script {record_id}"</Description>'
        f'<VariableType>Auto Assembler Script</VariableType><AssemblerScript>{escape(text)}</AssemblerScript>{nested}</CheatEntry>'
    )


def _inspect(tmp_path: Path, *entries: str, lua: str = ""):
    data = (
        '<?xml version="1.0"?><CheatTable CheatEngineTableVersion="45">'
        f'<CheatEntries>{"".join(entries)}</CheatEntries>'
        f'{f"<LuaScript>{escape(lua)}</LuaScript>" if lua else ""}</CheatTable>'
    ).encode("utf-8")
    blob = tmp_path / "table.CT"
    blob.write_bytes(data)
    return inspect_table(blob, sha256(data).hexdigest())


def _switches(inspection) -> dict[int, tuple[str | None, str | None, str | None]]:
    return {control.id: (control.switch_on_value, control.switch_off_value, control.switch_source)
            for control in inspection.controls if control.switch_on_value is not None}


# A record that borrows another record's list.

def test_a_borrowed_on_off_list_makes_a_switch_whatever_holds_it(tmp_path: Path):
    inspection = _inspect(
        tmp_path,
        _group(1, '"Flags"', ON_OFF),
        _entry(2, '"Own"', more="<DropDownList>0:Yes\n1:No</DropDownList>"),
        # Quoted or bare, and in any case, as Cheat Engine looks it up.
        _link(3, '"A"', '"fLAGS"'),
        _link(4, '"B"', "Flags"),
        _link(5, '"C"', '"Own"'),
    )
    assert _switches(inspection) == {
        2: ("0", "1", "list"), 3: ("1", "0", "link"), 4: ("1", "0", "link"), 5: ("0", "1", "link"),
    }
    assert (inspection.linked_lists, inspection.unresolved_links) == (3, 0)


def test_a_borrowed_list_brings_its_read_only_mark_and_replaces_the_records_own(tmp_path: Path):
    inspection = _inspect(
        tmp_path,
        _entry(1, '"Weapons"', more='<DropDownList ReadOnly="1">1:Sword\n2:Axe\n3:Bow</DropDownList>'),
        _link(2, '"Main hand"', '"Weapons"'),
        _link(3, '"Off hand"', '"Weapons"', more="<DropDownList>0:Off\n1:On</DropDownList>"),
    )
    by_id = {control.id: control for control in inspection.controls}
    for record_id in (2, 3):
        assert by_id[record_id].kind == "dropdown"
        assert by_id[record_id].dropdown_read_only is True
        assert by_id[record_id].dropdown_values == by_id[1].dropdown_values
        assert by_id[record_id].switch_on_value is None


def test_a_link_is_followed_to_its_end_and_a_circle_has_no_list(tmp_path: Path):
    inspection = _inspect(
        tmp_path,
        _link(1, '"First"', '"Second"'), _link(2, '"Second"', '"Third"'), _entry(3, '"Third"', more=ON_OFF),
        _link(4, '"Ping"', '"Pong"'), _link(5, '"Pong"', '"Ping"'), _link(6, '"Self"', '"Self"'),
        _link(7, '"Lost"', '"Nobody"'), _link(8, '"Plain"', '"Number"'), _entry(9, '"Number"'),
    )
    assert set(_switches(inspection)) == {1, 2, 3}
    assert (inspection.linked_lists, inspection.unresolved_links) == (2, 5)
    assert {control.id for control in inspection.controls if control.kind == "value"} == {4, 5, 6, 7, 8, 9}


def test_two_records_of_one_name_are_used_only_where_they_agree(tmp_path: Path):
    agreeing = _inspect(tmp_path, _entry(1, '"Flag"', more=ON_OFF), _entry(2, '"Flag"', more=ON_OFF),
                        _entry(3, '"Flag"'), _link(4, '"A"', '"Flag"'))
    assert _switches(agreeing)[4] == ("1", "0", "link")
    differing = _inspect(tmp_path, _entry(1, '"Flag"', more=ON_OFF),
                         _entry(2, '"Flag"', more="<DropDownList>0:Yes\n1:No</DropDownList>"), _link(4, '"A"', '"Flag"'))
    assert 4 not in _switches(differing)
    assert differing.unresolved_links == 1


def test_a_list_many_records_borrow_is_sent_once(tmp_path: Path):
    values = "\n".join(f"{index}:Item {index}" for index in range(400))
    inspection = _inspect(
        tmp_path, _entry(1, '"Items"', more=f"<DropDownList>{values}</DropDownList>"),
        *(_link(index, f'"Slot {index}"', '"Items"') for index in range(2, 302)),
    )
    sent = inspection.as_dict()
    assert len(sent["dropdown_lists"]) == 1 and len(sent["dropdown_lists"][0]) == 400
    assert len(sent["controls"][0]["dropdown_values"]) == 400 and "dropdown_list" not in sent["controls"][0]
    assert all(control["dropdown_values"] == [] and control["dropdown_list"] == 0 for control in sent["controls"][1:])
    assert len(json.dumps(sent)) < 300_000


# One bit, and a name that says both sides.

def test_one_bit_is_a_switch_and_a_wider_field_or_a_list_is_not_overruled(tmp_path: Path):
    def bits(count: int, more: str = "") -> str:
        return f"<BitStart>3</BitStart><BitLength>{count}</BitLength>{more}"

    inspection = _inspect(
        tmp_path,
        _entry(1, '"Seen"', kind="Binary", more=bits(1)),
        _entry(2, '"Rank"', kind="Binary", more=bits(2)),
        _entry(3, '"Hidden"', kind="Binary", more=bits(1, "<DropDownList>0:Yes\n1:No</DropDownList>")),
        _entry(4, '"Body"', kind="Binary", more=bits(1, "<DropDownList>0:Male\n1:Female</DropDownList>")),
        _entry(5, '"Bytes"', kind="4 Bytes", more=bits(1)),
    )
    assert _switches(inspection) == {1: ("1", "0", "bit"), 3: ("0", "1", "list")}


@pytest.mark.parametrize("name, switch", [
    ("Infinite coin (1 = On, 0 = Off)", True),
    ("No cooldown 0:off / 1:on", True),
    ("Minimum amount (0 = Off)", False),
    ("Speed (0 = Off, 1 = On, 2 = Fast)", False),
    ("Damage (0 = no reduction, 1 = On)", False),
    ("Alarm (0 = On, 1 = Off)", False),
    ("Enable/Disable (1/0)", False),
])
def test_a_name_decides_only_when_it_says_both_sides(tmp_path: Path, name: str, switch: bool):
    found = _switches(_inspect(tmp_path, _entry(1, f'"{name}"')))
    assert found == ({1: ("1", "0", "name")} if switch else {})


def test_words_a_table_uses_for_on_and_off(tmp_path: Path):
    def on(entries: str) -> str | None:
        return _inspect(tmp_path, _entry(1, '"A"', more=f"<DropDownList>{entries}</DropDownList>")).controls[0].switch_on_value

    assert on("0:Inactive\n1:Activated") == "1"
    assert on("0:Deactivated\n1:Activated") == "1"
    assert on("1:Activate\n0:Deactivate") == "1"
    assert on("0:DISBALED\n1:ENABLED") == "1"


# A flag the table's own code proves.

# Four cheats behind four numbers of one script, each declared on and each
# offered as a bare number: a pointer and a real setting stand beside them.
GATED = """[ENABLE]
alloc(newmem,1024,game.exe+100)
alloc(iEnableOne,4)
alloc(iEnableTwo,4)
alloc(pBase,8)
alloc(iAmount,4)
registersymbol(iEnableOne)
registersymbol(iEnableTwo)
newmem:
  mov [pBase],rcx
  cmp dword ptr [iEnableOne],0
  je _Exit
  mov eax,[iAmount]
  mov [rcx+10],eax
  cmp [iEnableTwo],1
  jne _Exit
  mov [rcx+14],#100
_Exit:
  mov eax,[rcx+18]
  mov [rcx+1C],eax
  jmp _Back
game.exe+100:
  jmp newmem
  nop
_Back:
iEnableOne:
  dd 1
iEnableTwo:
  dd #1
pBase:
  dq 0
iAmount:
  dd 1
[DISABLE]
game.exe+100:
  db 8B 41 18 89 41 1C
dealloc(newmem)
dealloc(iEnableOne)
unregistersymbol(iEnableOne)
"""

GATED_RECORDS = (
    _entry(2, '"God => (1/0)"', address="iEnableOne") + _entry(3, '"Ammo => (1/0)"', address="IENABLETWO")
    + _entry(4, '"Base"', address="pBase", kind="8 Bytes") + _entry(5, '"Amount"', address="iAmount")
)


def test_a_number_the_code_only_asks_about_off_and_on_is_a_switch(tmp_path: Path):
    inspection = _inspect(tmp_path, _script(1, GATED, GATED_RECORDS))
    assert _switches(inspection) == {2: ("1", "0", "code"), 3: ("1", "0", "code")}
    by_id = {control.id: control for control in inspection.controls}
    # Whatever the script spelled it as, this is compared with the on key.
    assert (by_id[2].declared_default, by_id[3].declared_default) == ("1", "1")
    assert by_id[2].kind == "value" and by_id[2].script_owned
    assert script_switch_ids(inspection) == (2, 3)


@pytest.mark.parametrize("change", [
    ("  cmp dword ptr [iEnableOne],0\n  je _Exit", "  cmp dword ptr [iEnableOne],2\n  je _Exit"),
    ("  cmp dword ptr [iEnableOne],0\n  je _Exit", "  cmp dword ptr [iEnableOne],0\n  jle _Exit"),
    ("  cmp dword ptr [iEnableOne],0\n  je _Exit", "  mov eax,[iEnableOne]\n  test eax,eax\n  je _Exit"),
    ("_Exit:\n", "_Exit:\n  mov [iEnableOne],0\n"),
    ("_Exit:\n", "_Exit:\n  inc [iEnableOne]\n"),
    ("_Exit:\n", "_Exit:\n  mov eax,[iEnableOne+4]\n"),
    ("_Exit:\n", "_Exit:\n  lea rax,[iEnableOne]\n"),
    ("pBase:\n  dq 0", "pBase:\n  dq iEnableOne"),
    ("iEnableOne:\n  dd 1", "iEnableOne:\n  dd 5"),
    ("iEnableOne:\n  dd 1", "iEnableOne:\n  db 1"),
    ("iEnableOne:\n  dd 1", "iEnableOne:\n  dd (float)1"),
], ids=["third number", "threshold", "loaded", "one-shot", "counter", "neighbour", "address taken",
        "pointed at", "declared otherwise", "narrower than the record", "a float"])
def test_any_other_use_of_the_number_leaves_it_a_number(tmp_path: Path, change: tuple[str, str]):
    assert GATED.count(change[0]) == 1
    found = _switches(_inspect(tmp_path, _script(1, GATED.replace(*change), GATED_RECORDS)))
    assert found == {3: ("1", "0", "code")}


def test_a_question_nobody_can_read_leaves_every_number_of_its_hook_alone(tmp_path: Path):
    unread = GATED.replace("[iEnableOne],0\n  je _Exit", "[iEnableOne],0\n  test rcx,rcx\n  je _Exit")
    assert _switches(_inspect(tmp_path, _script(1, unread, GATED_RECORDS))) == {}


def test_code_elsewhere_in_the_table_counts_too(tmp_path: Path):
    beside = "[ENABLE]\ngame.exe+200:\n  add eax,[iEnableOne]\n[DISABLE]\n"
    assert set(_switches(_inspect(tmp_path, _script(1, GATED, GATED_RECORDS), _script(9, beside)))) == {3}
    assert set(_switches(_inspect(tmp_path, _script(1, GATED, GATED_RECORDS), lua='writeInteger("iEnableOne", 7)'))) == {3}
    # A brace in Lua is a table, so nothing inside one is taken for a comment.
    luaed = "[ENABLE]\n{$lua}\nlocal names = { 'iEnableOne' }\n{$asm}\n[DISABLE]\n"
    assert set(_switches(_inspect(tmp_path, _script(1, GATED, GATED_RECORDS), _script(9, luaed)))) == {3}
    # Two scripts with a symbol of one name: which of them the record reads is not known.
    again = "[ENABLE]\nalloc(iEnableOne,4)\niEnableOne:\n  dd 0\n[DISABLE]\n"
    assert set(_switches(_inspect(tmp_path, _script(1, GATED, GATED_RECORDS), _script(9, again)))) == {3}


def test_a_comment_is_not_a_use(tmp_path: Path):
    commented = GATED.replace("_Exit:\n", "_Exit:\n  // mov [iEnableOne],5\n  { inc [iEnableOne] }\n")
    assert set(_switches(_inspect(tmp_path, _script(1, commented, GATED_RECORDS)))) == {2, 3}


def test_a_record_past_the_symbol_or_of_another_type_stays_a_number(tmp_path: Path):
    records = (
        _entry(2, '"A"', address="iEnableOne+4") + _entry(3, '"B"', address="iEnableOne", kind="Float")
        + _entry(4, '"C"', address="iEnableOne", more="<Offsets><Offset>10</Offset></Offsets>")
        + _entry(5, '"D"', address="iEnableOne", kind="8 Bytes")
    )
    assert _switches(_inspect(tmp_path, _script(1, GATED, records))) == {}


def test_a_flag_nothing_tests_is_not_proven(tmp_path: Path):
    assert two_valued_flags(["x:\ndd 1"], [], {"x": 4}) == frozenset()
    assert two_valued_flags(["cmp [x],0\nje out"], [], {"x": 4}) == frozenset()
    gate = _gate("cmp [bFlag],0", "je out", CHEAT, "out:", *GAME, "jmp back").replace("bFlag", "x")
    assert two_valued_flags([gate], [], {"x": 4}) == frozenset({"x"})
    assert two_valued_flags([gate], [], {}) == frozenset()


# What startup does with what a profile already holds.

def _profile(inspection, remembered=(), configured=()) -> GameProfile:
    return GameProfile(
        app_id=1, name="Game", is_shortcut=False, table_sha256=inspection.sha256, target_process="game.exe",
        execution_consent_sha256=inspection.sha256, autoload_enabled=True,
        remembered=list(remembered), configured_values=list(configured),
    )


def _steps(inspection, remembered=(), configured=()) -> list[tuple[int, str, str]]:
    return [(action.record_id, action.kind, action.value)
            for action in effective_startup_plan(_profile(inspection, remembered, configured), inspection)]


def _plan(inspection, remembered=(), configured=()) -> list[tuple[int, str, str]]:
    return [step for step in _steps(inspection, remembered, configured) if step[0] == 2]


def test_a_value_typed_while_a_flag_had_a_field_still_means_what_it_did(tmp_path: Path):
    inspection = _inspect(tmp_path, _script(1, GATED, GATED_RECORDS))
    running = StartupPreference(1, True, None)

    # Typed, never switched: the typed value was the whole answer, and stays it.
    assert (2, "value", "1") in _plan(inspection, [running], [ConfiguredValue(2, "1")])
    assert _plan(inspection, [running], [ConfiguredValue(2, "0")]) == [(2, "value", "0")]
    # Switched on and off since: the toggle is the later answer.
    assert (2, "value", "1") in _plan(inspection, [running, StartupPreference(2, True, "1")], [ConfiguredValue(2, "1")])
    off = _plan(inspection, [running, StartupPreference(2, False, "1")], [ConfiguredValue(2, "1")])
    assert not any(kind == "value" and value == "1" for _, kind, value in off)
    # Switched off and typed off agree.
    assert (2, "value", "0") in _plan(inspection, [running, StartupPreference(2, False, None)], [ConfiguredValue(2, "0")])


@pytest.mark.parametrize("read_back", [None, "0", "00000000", "0.0", "-0"])
def test_a_cheat_frozen_off_stays_off_however_cheat_engine_wrote_the_number_back(tmp_path: Path, read_back: str | None):
    """What was remembered beside the freeze is a read-back in the record's own notation, not what was typed."""
    inspection = _inspect(tmp_path, _script(1, GATED, GATED_RECORDS))
    running, typed = StartupPreference(1, True, None), [ConfiguredValue(2, "0")]
    assert _plan(inspection, [running, StartupPreference(2, True, read_back)], typed) == [(2, "value", "0"), (2, "active", "1")]
    # Its toggle used since, in whichever spelling.
    for on in ("1", "00000001", "1.0"):
        assert _plan(inspection, [running, StartupPreference(2, True, on)], typed) == [(2, "value", "1"), (2, "active", "1")]
    # Typed at its on value there is nothing frozen off, and the key is what is written.
    assert (2, "value", "1") in _plan(inspection, [running, StartupPreference(2, True, "00000001")], [ConfiguredValue(2, "01")])
    # Typed off in another spelling and toggled off since, the two still agree.
    assert _plan(inspection, [running, StartupPreference(2, False, None)], [ConfiguredValue(2, "0.0")])[0] == (2, "value", "0.0")


def test_a_number_frozen_at_a_borrowed_lists_other_key_stays_at_it(tmp_path: Path):
    swapped = "<DropDownList{}>1:Disabled\n0:Enabled</DropDownList>"
    for mark, kept in (("", "01"), (' ReadOnly="1"', None)):
        inspection = _inspect(tmp_path, _group(9, "List", swapped.format(mark)), _link(2, "Cheat", "List"))
        plan = lambda value, typed: _plan(inspection, [StartupPreference(2, True, value)], [ConfiguredValue(2, typed)])
        assert plan("00000001", "1") == [(2, "value", "1"), (2, "active", "1")]
        assert plan("00000000", "1") == [(2, "value", "0"), (2, "active", "1")]
        # A read-only list takes the keys it declares and no other spelling of them.
        assert plan("00000001", "01") == [(2, "value", kept or "0"), (2, "active", "1")]


def test_two_numbers_are_the_same_only_where_nothing_but_padding_differs():
    same = session_protocol.same_written_value
    # Letters make a number too, where Cheat Engine shows a record as hexadecimal.
    assert same("ff", "000000FF") and same("A", "0a") and same("7ff6A0", " 007FF6a0 ")
    assert not same("FF", "FFF") and not same("A0", "A") and not same("0xFF", "FF") and not same("1e1", "10")
    assert not same("on", "ON") and not same("-ff", "ff")
    assert same("1", "00000001") and same(" 1 ", "1.000") and same("-0", "0") and same("1.50", "01.5") and same("??", "??")
    assert not same("1", "10") and not same("-1", "1") and not same("0", "??") and not same("1.5", "15")
    # Two 64-bit numbers one apart are one number as a double.
    assert not same("9007199254740993", "9007199254740992")


def test_the_one_value_of_a_list_is_no_setting_once_its_toggle_is_used(tmp_path: Path):
    """It is what the toggle writes for on, so a cheat switched off has no value left to be given."""
    only = "<DropDownList ReadOnly=\"1\">3:Hardcore</DropDownList>"
    script = "[ENABLE]\nalloc(iMode,4)\niMode:\n  dd 0\n[DISABLE]\n"
    inspection = _inspect(tmp_path, _script(1, script, _entry(2, "Mode", more=only)))
    running, saved = StartupPreference(1, True, None), [ConfiguredValue(2, "3")]
    assert next(one for one in inspection.controls if one.id == 2).dropdown_read_only
    for value in (None, "3"):
        assert not any(kind == "value" for _, kind, _ in _plan(inspection, [running, StartupPreference(2, False, value)], saved))
        assert (2, "value", "3") in _plan(inspection, [running, StartupPreference(2, True, value)], saved)
    # Saved while it had a field, and its toggle never used.
    assert (2, "value", "3") in _plan(inspection, [running], saved)
    # A list still typed into is a setting whatever its toggle says.
    typed = _inspect(tmp_path, _script(1, script, _entry(2, "Mode", more=only.replace(' ReadOnly="1"', ""))))
    assert (2, "value", "3") in _plan(typed, [running, StartupPreference(2, False, "3")], saved)


def test_a_bit_of_the_games_own_memory_is_written_only_for_a_cheat_that_is_on(tmp_path: Path):
    """A `0` there is an item still locked as readily as a cheat switched off.

    It may have been read back in an earlier session, and the game may have
    moved on since, so startup writes none of them: beside a toggle never
    touched, beside one switched off, under a script or not.
    """
    bit = _entry(2, '"Chapter done"', kind="Binary", more="<BitLength>1</BitLength>")
    pointer = "[ENABLE]\nalloc(pBase,8)\npBase:\n  dq 0\n[DISABLE]\n"
    for nested, inspection in ((False, _inspect(tmp_path, bit, _script(1, pointer))), (True, _inspect(tmp_path, _script(1, pointer, bit)))):
        running = StartupPreference(1, True, None)
        assert _switches(inspection) == {2: ("1", "0", "bit")}
        for active in (None, False):
            plan = _plan(inspection, [running, StartupPreference(2, active, "0")])
            assert not any(kind == "value" for _, kind, _ in plan), (nested, active, plan)
        assert (2, "value", "1") in _plan(inspection, [running, StartupPreference(2, True, "1")])
        # Typed and never switched: written under a script, as it always was,
        # and kept for later where no script encloses it.
        assert ((2, "value", "0") in _plan(inspection, [running], [ConfiguredValue(2, "0")])) is nested


def test_the_bound_on_off_keys_drops_the_games_own_bits_first(tmp_path: Path, monkeypatch):
    bits = "".join(_entry(index, f'"Bit {index}"', kind="Binary", more="<BitLength>1</BitLength>") for index in range(10, 20))
    inspection = _inspect(tmp_path, bits, _entry(30, '"Own"', more=ON_OFF), _script(1, GATED, GATED_RECORDS))
    offered = dict(switch_off_values(inspection))
    assert {30, *range(10, 20)} <= offered.keys()
    monkeypatch.setattr(session_protocol, "MAX_SWITCH_OFF_VALUES", 3)
    kept = dict(switch_off_values(inspection))
    assert len(kept) == 3 and 30 in kept
    # Only a flag a script allocates may be put back by Disable all unasked.
    assert script_switch_ids(inspection) == (2, 3)


# Whether a switch may be written off, where the answer needs its key for off.

SKIPPED = """[ENABLE]
aobscan(aobHook,8b 01)
alloc(code,1024)
label(_Hook)
label(_Exit)
label(_Back)
label(iEnable)
registersymbol(iEnable)
code:
_Hook:
cmp dword ptr [iEnable],0
je _Exit
mov ecx,[edi+10]
mov [edi+14],ecx
_Exit:
mov ecx,[edi+14]
mov [esi],ecx
jmp _Back
iEnable:
dd 1
aobHook:
jmp _Hook
_Back:
[DISABLE]
aobHook:
db 8B 4F 14 89 0E
"""


def test_a_switch_is_safe_to_write_off_where_its_off_key_skips_the_cheat(tmp_path: Path):
    def safe(*entries: str, lua: str = "") -> bool:
        return next(control for control in _inspect(tmp_path, *entries, lua=lua).controls if control.id == 2).switch_off_is_safe

    flag = _entry(2, "Armor", address="iEnable")
    assert safe(_script(1, SKIPPED, flag))
    assert safe(_script(1, SKIPPED), flag)
    assert safe(_script(1, SKIPPED, _entry(2, "Armor", address="iEnable", more=ON_OFF)))
    # A list that writes the other number for off leaves the cheat running on
    # the side this did not prove, and two records that disagree prove nothing.
    swapped = _entry(2, "Armor", address="iEnable", more="<DropDownList>1:Disabled\n0:Enabled</DropDownList>")
    assert not safe(_script(1, SKIPPED, swapped))
    assert not safe(_script(1, SKIPPED, _entry(2, "Armor", address="iEnable", more=ON_OFF) + swapped.replace("<ID>2<", "<ID>3<")))
    # Another reader of the same number is a hook this did not read.
    assert not safe(_script(1, SKIPPED, _entry(2, "Armor", address="iEnable", more=ON_OFF)), _script(4, "[ENABLE]\ngame.exe+1:\nmov eax,[iEnable]\n[DISABLE]"))
    assert not safe(_script(1, SKIPPED, _entry(2, "Armor", address="iEnable", more=ON_OFF)), lua="print(readInteger('iEnable'))")


def test_a_flag_proven_safe_is_one_startup_holds_off(tmp_path: Path):
    """What the proof is for: a cheat the user left off is written off, not started with the rest."""
    inspection = _inspect(tmp_path, _script(1, SKIPPED, _entry(2, "Armor", address="iEnable")))
    assert (2, "0") in switch_off_values(inspection)
    unset = SKIPPED.replace("mov ecx,[edi+14]\nmov [esi],ecx", "mov [esi],ecx")
    refused = _inspect(tmp_path, _script(1, unset, _entry(2, "Armor", address="iEnable", more=ON_OFF)))
    assert 2 in _switches(refused) and 2 not in dict(switch_off_values(refused))


# Which of the two numbers is on.

def _gate(*lines: str, code: str = "89 51 08 8B 01") -> str:
    return "\n".join([
        "[ENABLE]", "bFlag:", "dd 1", "pNote:", "dq 0", "hook:", *lines, "code:", "jmp hook", "back:", "[DISABLE]", "code:", f"db {code}"])


CHEAT = "mov [rcx],5"
GAME = ("mov [rcx+8],edx", "mov eax,[rcx]")
# What the game does to the player, then to everybody.
HURTS = ("sub [rcx],eax", "mov edx,[rcx+8]")
HURTS_CODE = "29 01 8B 51 08"


@pytest.mark.parametrize("gate", [
    ("cmp [bFlag],0", "je out", CHEAT, "out:", *GAME, "jmp back"),
    ("cmp [bFlag],1", "jne @f", CHEAT, "@@:", *GAME, "jmp back"),
    (*GAME, "cmp [bFlag],1", "jne out", CHEAT, "out:", "jmp back"),
    (GAME[0], "cmp [bFlag],1", "jne out", CHEAT, "out:", GAME[1], "jmp back"),
    ("cmp [bFlag],1", "jne out", CHEAT, "out:", "db 89 51 08", GAME[1], "jmp code+5"),
    ("cmp [bFlag],1", "jne out", CHEAT, "jmp back", "out:", "readmem(code,5)", "jmp back"),
    ("cmp [bFlag],1", "je cheat", "readmem(code,5)", "jmp back", "cheat:", CHEAT, "jmp back"),
    ("cmp [bFlag],1", "je out", "db 89 51 08 8B 01", "out:", "jmp back"),
    ("cmp [bFlag],1", "je out", *GAME, "out:", "jmp back"),
    ("push rdx", "mov rdx,[pNote]", "mov [pNote],rcx", "cmp [bFlag],1", "jne out", "mov [rcx],rdx", "out:", "pop rdx", *GAME, "jmp back"),
    ("mov eax,[pNote]", "cmp [bFlag],1", "jne out", "mov [rcx],eax", "out:", *GAME, "jmp back"),
    ("cmp rcx,[pNote]", "jne out", "cmp [bFlag],1", "jne out", CHEAT, "out:", *GAME, "jmp back"),
    ("cmp [pNote],0", "je past", "mov [rcx+4],6", "past:", "cmp [bFlag],1", "jne out", CHEAT, "out:", *GAME, "jmp back"),
], ids=["zero skips", "not one skips", "the game's code first", "half of it first", "in bytes and in words",
        "two ways out", "one goes to the cheat", "one leaves the game's bytes out", "one leaves the game's words out",
        "a register saved", "a register the game sets anyway", "inside another question", "after another cheat"])
def test_one_is_on_where_every_test_says_so(gate: tuple[str, ...]):
    assert two_valued_flags([_gate(*gate)], [], {"bflag": 4}) == frozenset({"bflag"})


@pytest.mark.parametrize("gate", [
    ("cmp [bFlag],1", "je out", CHEAT, "out:", *GAME, "jmp back"),
    ("cmp [bFlag],0", "jne @f", CHEAT, "@@:", *GAME, "jmp back"),
    ("cmp [bFlag],1", "je out", CHEAT, "jmp back", "out:", "readmem(code,5)", "jmp back"),
    ("cmp [bFlag],0", "je out", "db 89 51 08 8B 01", "out:", "jmp back"),
    ("cmp [bFlag],0", "je out", GAME[0], "out:", GAME[1], "jmp back"),
    ("cmp [bFlag],0", "je out", CHEAT, "out:", "jmp back"),
    ("cmp [bFlag],0", "je out", CHEAT, "out:", GAME[0], "mov eax,[rdi]", "jmp back"),
    ("cmp [bFlag],0", "je out", CHEAT, "out:", GAME[1], GAME[0], "jmp back"),
    ("cmp [bFlag],0", "je out", CHEAT, "out:", *GAME),
    ("cmp [bFlag],0", "je out", CHEAT, "out:", *GAME, "jmp code+9"),
    ("cmp [bFlag],0", "je out", CHEAT, "jmp done", "out:", "cmp [pNote],0", "je done", *GAME, "done:", "jmp back"),
    ("mov [rcx+4],6", "cmp [bFlag],0", "je out", CHEAT, "out:", *GAME, "jmp back"),
    ("mov [code+20],0", "cmp [bFlag],0", "je out", CHEAT, "out:", *GAME, "jmp back"),
    ("push rdx", "xor edx,edx", "cmp [bFlag],0", "je out", "mov edx,[rsp]", "out:", *GAME, "pop rdx", "jmp back"),
    ("cmp [pNote],0", "je past", "xor edx,edx", "past:", "cmp [bFlag],0", "je out", "mov edx,[rsi]", "out:", *GAME, "jmp back"),
    ("push rdx", "xor edx,edx", "cmp [bFlag],0", "je out", CHEAT, "out:", *GAME, "pop rdx", "jmp back"),
    ("xor edx,edx", "push rdx", "cmp [bFlag],0", "je out", CHEAT, "out:", "pop rdx", *GAME, "jmp back"),
    ("cmp [bFlag],0", "je out", CHEAT, "out:", *GAME, "xor edx,edx", "jmp back"),
    ("push rdx", "cmp [bFlag],0", "je out", CHEAT, "out:", *GAME, "jmp back"),
    ("push rsi", "xor esi,esi", "cmp [bFlag],0", "je out", "mov esi,1", "mov [rcx+4],6", "out:", "cmp esi,0", "jne past", CHEAT, "past:",
     "pop rsi", *GAME, "jmp back"),
    ("push rsi", "xor esi,esi", "cmp [bFlag],0", "je out", "mov esi,1", "mov [rcx+4],6", "out:", "cmp rcx,[pNote]", "je mid",
     "mov esi,[rbx]", "mid:", "cmp esi,0", "jne past", CHEAT, "past:", "pop rsi", *GAME, "jmp back"),
    ("cmp [bFlag],0", "je out", "mov [pNote],1", "mov [rcx+4],6", "out:", "cmp [pNote],0", "jne past", CHEAT, "past:", *GAME, "jmp back"),
    ("cmp [bFlag],0", "je back", CHEAT, *GAME, "jmp back"),
    ("again:", *GAME, "cmp [bFlag],0", "je again", CHEAT, "jmp back"),
], ids=["one skips", "not zero skips", "one goes to the game's code", "zero leaves the game's code out", "zero leaves half of it out",
        "the game's code not run", "other code than the game's", "in another order", "no way back", "back to somewhere else",
        "the game's code only sometimes", "a change either way", "the game's code changed either way", "a register put back", "another cheat's register put back",
        "the game's code on a register of the hook's", "a register saved too late", "a register left changed", "the stack left changed",
        "a question about what was skipped", "one asked about it on one way only", "a note about what was skipped", "out of the script", "backwards"])
def test_a_number_whose_on_side_is_not_proven_stays_a_number(gate: tuple[str, ...]):
    assert two_valued_flags([_gate(*gate)], [], {"bflag": 4}) == frozenset()


@pytest.mark.parametrize("original", [HURTS, ("db 29 01", HURTS[1])], ids=["in words", "in bytes"])
def test_skipping_the_games_own_instruction_is_the_cheat(original: tuple[str, ...]):
    """What a jump passes over is as readily the game's damage as the cheat, and then passing over it is the cheat."""
    def flag(jump: str, code: str = HURTS_CODE):
        return two_valued_flags([_gate("cmp [bFlag],0", jump, original[0], "out:", original[1], "jmp back", code=code)], [], {"bflag": 4})

    assert flag("je out") == frozenset()
    assert flag("jne out") == frozenset({"bflag"})
    # The same lines where the game's code was something else say nothing.
    assert flag("jne out", "29 02 8B 51 08") == flag("je out", "29 02 8B 51 08") == frozenset()


def test_a_question_worded_like_the_games_own_comparison_is_still_the_hooks():
    gate = ("cmp dword ptr [rcx],0", "je out", "cmp [bFlag],1", "jne out", CHEAT, "out:", "cmp dword ptr [rcx],0", "mov eax,[rcx]", "jmp back")
    assert two_valued_flags([_gate(*gate, code="83 39 00 8B 01")], [], {"bflag": 4}) == frozenset({"bflag"})


def test_what_the_hook_was_written_over_has_to_be_known():
    gate = ("cmp [bFlag],0", "je out", CHEAT, "out:", *GAME, "jmp back")
    proven = lambda script: two_valued_flags([script], [], {"bflag": 4}) == frozenset({"bflag"})
    script = _gate(*gate)
    assert proven(script)
    assert proven(script.replace("db 89 51 08 8B 01", "db was").replace("[ENABLE]", "define(was,89 51 08 8B 01)\n[ENABLE]"))
    assert not proven(script.replace("db 89 51 08 8B 01", "dealloc(hook)"))
    assert not proven(script.replace("[DISABLE]\ncode:", "[DISABLE]\nelsewhere:"))
    assert not proven(script + "\ncode:\ndb 89 51 08 8B 02")
    assert not proven(script.replace("jmp hook", "jmp hook\nnop"))
    assert not proven(script.replace("db 89 51 08 8B 01", "db 89 51 08 8B 01 29 01"))
    assert not proven(script.replace("back:\n", "back:\nother:\njmp hook\n"))
    assert not proven(script.replace("code:\njmp hook\n", "alloc(code,64)\ncode:\njmp hook\n"))
    # A label standing above the place is where the hook before it goes back to.
    above = script.replace("code:\njmp hook", "label(after)\nafter:\ncode:\njmp hook")
    assert proven(above)
    assert not proven(above.replace("jmp back", "jmp after+5"))
    # One declared for the place and written under it is another name of it.
    named = script.replace("code:\njmp hook", "label(site)\ncode:\nsite:\njmp hook").replace("[DISABLE]\ncode:", "[DISABLE]\nsite:")
    assert proven(named) and proven(named.replace("jmp back", "jmp site+5"))


def test_a_script_that_breaks_off_inside_its_hook_is_still_read():
    """A table is somebody's download, and one line missing at its end is no reason to refuse the rest of it."""
    script = "\n".join([
        "[ENABLE]", "bFlag:", "dd 1", "code:", "jmp hook", "back:", "hook:", "cmp [bFlag],1", "jne out", CHEAT, "out:", "readmem(code,5)", "jmp back"])
    assert two_valued_flags([script], [], {"bflag": 4}) == frozenset({"bflag"})
    for end in ("cmp eax,1", "cmp eax,1\nje", "push rax", "je back", "@@:"):
        for cut in range(script.count("\n") + 1):
            broken = "\n".join([*script.split("\n")[:cut], end])
            assert two_valued_flags([broken], [], {"bflag": 4}) == frozenset()


def test_two_hooks_that_disagree_prove_neither_side(tmp_path: Path):
    forward = ("cmp [bFlag],1", "jne out", CHEAT, "out:", *GAME, "jmp back")
    second = ("second:", "cmp [bFlag],1", "jne out2", CHEAT, "out2:", "mov [rcx+10],edx", "mov eax,[rcx]", "jmp after")
    site, restored = "back:\nelsewhere:\njmp second\nafter:\n", "\nelsewhere:\ndb 89 51 10 8B 01"
    both = lambda other: two_valued_flags([_gate(*forward, *other).replace("back:\n", site) + restored], [], {"bflag": 4})
    assert both(second) == frozenset({"bflag"})
    assert both(tuple(line.replace("jne", "je") for line in second)) == frozenset()
    # And a table's record of it is the field it was, with nothing written by itself.
    def switches(*gate: str):
        script = _gate(*gate).replace("[ENABLE]", "[ENABLE]\nalloc(bFlag,4)")
        return _inspect(tmp_path, _script(1, script, _entry(2, "bFlag", address="bFlag")))

    assert _switches(switches(*forward)) == {2: ("1", "0", "code")}
    inspection = switches("cmp [bFlag],1", "je out", CHEAT, "out:", *GAME, "jmp back")
    assert _switches(inspection) == {} and switch_off_values(inspection) == ()
    assert _plan(inspection, [StartupPreference(1, True, None)]) == []


# An off key that lands on the flag and on nothing else.

def _narrow(data: str) -> str:
    return (
        "[ENABLE]\nalloc(bFlag,16)\nregistersymbol(bFlag)\nhook:\ncmp byte ptr [bFlag],1\njne out\nmov [rcx],5\nout:\nmov [rcx+8],edx\njmp hookRet\n"
        f"bFlag:\n{data}\ndb 7\n[DISABLE]")


@pytest.mark.parametrize("record", [
    _entry(2, "Cheat (1 = On, 0 = Off)", address="bFlag"),
    _link(2, "Cheat", "List").replace("game.exe+10", "bFlag"),
    _entry(2, "Cheat", address="bFlag", more=ON_OFF),
], ids=["name", "link", "list"])
def test_an_off_key_wider_than_its_flag_is_not_safe_to_write(tmp_path: Path, record: str):
    narrow = _narrow("db 1")
    assert "bflag" in flags_safe_to_switch_off(narrow)
    list_of = _group(9, "List", ON_OFF)

    def read(script: str, entry: str, detached: bool):
        inspection = _inspect(tmp_path, list_of, _script(1, script, "" if detached else entry), entry if detached else "")
        control = next(one for one in inspection.controls if one.id == 2)
        assert control.switch_on_value == "1" and control.declared_default == "1"
        plan = _plan(inspection, [StartupPreference(1, True, None)])
        profile = GameProfile(
            app_id=1, name="Game", is_shortcut=False, table_sha256=inspection.sha256, target_process="game.exe",
            execution_consent_sha256=inspection.sha256, autoload_enabled=True, remembered=[StartupPreference(1, True, None)],
        )
        return control.switch_off_is_safe, plan, startup_left_on(profile, inspection)

    for detached in (False, True):
        assert read(narrow, record, detached) == (False, [], (2,))
        # As wide as the record, and the record as narrow as the flag.
        assert read(_narrow("dd 1"), record, detached) == (True, [(2, "value", "0")], ())
        assert read(narrow, record.replace("4 Bytes", "Byte"), detached) == (True, [(2, "value", "0")], ())


@pytest.mark.parametrize("compared, data, held", [
    ("byte ptr ", "db 01 07 08 09", 1), ("byte ptr ", "db 1 0 0 0", 1), ("byte ptr ", "db 1 { flag default on }", 1),
    ("byte ptr ", "db 1 // flag default on", 1), ("byte ptr ", "dd 00000101", 1), ("byte ptr ", "dd 1", 4), ("byte ptr ", "dd 1 7", 4),
    ("dword ptr ", "db 01 07 08 09", 0), ("dword ptr ", "db 1 0 0 0", 4), ("dword ptr ", "db 1 0 0", 0), ("", "db 1", 0), ("", "dd 1", 4),
    ("dword ptr ", "dd #1 /* on */", 4), ("word ptr ", "db 1 0 9 9", 2),
])
def test_only_the_flags_own_bytes_count_as_its_place(tmp_path: Path, compared: str, data: str, held: int):
    """What stands beside a flag is not its place, however the script wrote it down.

    Asked of each reading that lets a switch be written by itself: the one that
    walks every path, the one that skips the cheat and the one that has no list.
    """
    walked = (
        f"[ENABLE]\nalloc(bFlag,16)\nhook:\ncmp {compared}[bFlag],1\njne out\nmov [rcx],5\nout:\nmov [rcx+8],edx\njmp hookRet\n"
        f"bFlag:\n{data}\npNext:\ndd 0\n[DISABLE]")
    skipped = SKIPPED.replace("dword ptr ", compared).replace("iEnable:\ndd 1", f"iEnable:\n{data}\npNext:\ndd 0").replace("iEnable", "bFlag")
    # Nothing here compares eight bytes, and no shorter record is refused.
    for kind, size in (("Byte", 1), ("2 Bytes", 2), ("4 Bytes", 4), ("8 Bytes", 8)):
        listed, bare = _entry(2, "Cheat", address="bFlag", kind=kind, more=ON_OFF), _entry(2, "Cheat", address="bFlag", kind=kind)
        safe = lambda script: next(one for one in _inspect(tmp_path, _script(1, script, listed)).controls if one.id == 2).switch_off_is_safe
        assert safe(skipped) is (size <= held), (kind, "skips")
        if compared:
            assert safe(walked) is (size <= held), (kind, "walks")
        # With no list to go by, what it starts at has to be one of the two as well.
        assert bool(_switches(_inspect(tmp_path, _script(1, skipped, bare)))) is (size <= held and "101" not in data), (kind, "no list")


def test_a_flag_compared_in_another_script_is_as_wide_as_it_is_there(tmp_path: Path):
    declares = "[ENABLE]\nalloc(bFlag,16)\nregistersymbol(bFlag)\nbFlag:\ndd 00000101\n[DISABLE]"
    hook = _narrow("db 1").replace("alloc(bFlag,16)\nregistersymbol(bFlag)\n", "").replace("bFlag:\ndb 1\ndb 7\n", "")
    assert bytes_held([declares]) == {"bflag": 4} and bytes_held([declares, hook]) == {"bflag": 1}


def test_two_records_of_one_flag_that_disagree_leave_it_alone(tmp_path: Path):
    flag = _entry(2, "Cheat", address="bFlag", more=ON_OFF)
    safe = lambda entries: {one.id: one.switch_off_is_safe for one in _inspect(tmp_path, _script(1, _narrow("dd 1"), entries)).controls if one.id != 1}
    assert safe(flag + _entry(3, "Again", address="bFlag", more=ON_OFF)) == {2: True, 3: True}
    swapped = _entry(3, "Other way", address="bFlag", more="<DropDownList>1:Disabled\n0:Enabled</DropDownList>")
    assert safe(flag + swapped) == {2: False, 3: False}
    assert safe(flag + _entry(3, "Wider", address="bFlag", kind="8 Bytes", more=ON_OFF)) == {2: False, 3: False}


# One flag two records of a table stand at.

def _bit(record_id: int, bit: int, count: int = 1, address: str = "bFlag") -> str:
    return _entry(record_id, f"Bit {bit}", address=address, kind="Binary",
                  more=f"{ON_OFF}<BitStart>{bit}</BitStart><BitLength>{count}</BitLength>")


def _left_on(inspection, remembered) -> tuple[int, ...]:
    return startup_left_on(_profile(inspection, remembered), inspection)


@pytest.mark.parametrize("order", [(2, 3), (3, 2)])
@pytest.mark.parametrize("detached", [False, True])
def test_a_flag_chosen_at_one_record_is_not_switched_off_at_another(tmp_path: Path, order: tuple[int, int], detached: bool):
    entries = [_entry(one, f"Cheat {one}", address="bFlag" if one == 2 else "BFLAG", more=ON_OFF) for one in order]
    inspection = _inspect(
        tmp_path, _script(1, _narrow("dd 1"), "" if detached else "".join(entries)), *(entries if detached else ()))
    script = StartupPreference(1, True, None)
    for chosen, other in ((2, 3), (3, 2)):
        picked = [script, StartupPreference(chosen, True, "1")]
        assert _steps(inspection, picked) == [(1, "active", "1"), (chosen, "value", "1"), (chosen, "active", "1")]
        assert _left_on(inspection, picked) == ()
        # Nor at one remembered off, or given a number, while it had a toggle of its own.
        off = _steps(inspection, [*picked, StartupPreference(other, False, "0")])
        assert (other, "value", "0") not in off and (chosen, "value", "1") in off
        typed = _steps(inspection, [*picked, StartupPreference(other, None, "0")], [ConfiguredValue(other, "0")])
        assert not any(record_id == other for record_id, _, _ in typed)
    # Chosen at neither, it is one flag: written off once, through the first of them.
    assert _steps(inspection, [script]) == [(1, "active", "1"), (order[0], "value", "0")]


def test_two_bits_of_one_number_are_two_flags(tmp_path: Path):
    script, running = _narrow("dd 3"), StartupPreference(1, True, None)
    storage = lambda *entries: {one.id: one.storage for one in _inspect(tmp_path, _script(1, script, "".join(entries))).controls if one.id != 1}
    assert storage(_bit(2, 0), _bit(3, 1)) == {2: None, 3: None}
    assert storage(_bit(2, 0), _bit(3, 1), _bit(4, 1)) == {2: None, 3: ("bflag", 1, 1), 4: ("bflag", 1, 1)}
    whole = _entry(5, "Both", address="bFlag", kind="Byte")
    assert storage(_bit(2, 0), _bit(3, 9), whole) == {2: ("bflag", 0, 0), 3: None, 5: ("bflag", 0, 7)}
    # Behind the symbol, in hexadecimal, and where the type does not say how much.
    assert storage(_bit(2, 1, address="bFlag+10"), _entry(3, "Same", address="bFlag + 10", kind="Byte")) == {
        2: ("bflag", 129, 129), 3: ("bflag", 128, 135)}
    unknown = storage(_bit(2, 9), _entry(3, "Text", address="bFlag", kind="String"))
    assert unknown[2] == ("bflag", 9, 9) and unknown[3][:2] == ("bflag", 0)
    # A pointer's own place is not where the record stands.
    pointed = _entry(3, "Pointed", address="bFlag", more="<Offsets><Offset>0</Offset></Offsets>")
    assert storage(_bit(2, 0), pointed) == {2: None, 3: None}

    inspection = _inspect(tmp_path, _script(1, script, _bit(2, 0) + _bit(3, 1) + _bit(4, 1)))
    assert {one.id for one in inspection.controls if one.switch_off_is_safe} == {2, 3, 4}
    assert _steps(inspection, [running, StartupPreference(4, True, "1")]) == [
        (1, "active", "1"), (2, "value", "0"), (4, "value", "1"), (4, "active", "1")]
    assert inspection.as_dict()["controls"][2]["storage"] == ["bflag", 1, 1]


def test_a_flag_written_off_at_one_record_is_not_left_on_at_another(tmp_path: Path):
    flag = _entry(2, "Cheat", address="bFlag", more=ON_OFF)
    # Its other record is inside a script this startup leaves off, so it is never created.
    inspection = _inspect(tmp_path, _script(1, _narrow("dd 1"), flag), _script(8, "[ENABLE]\nnop\n[DISABLE]", flag.replace("<ID>2<", "<ID>3<")))
    running = [StartupPreference(1, True, None)]
    assert _steps(inspection, running) == [(1, "active", "1"), (2, "value", "0")] and _left_on(inspection, running) == ()
    # Where neither is written it is one cheat left on, and is named once.
    risky = _narrow("dd 1").replace("jmp hookRet", "jmp [bFlag]")
    inspection = _inspect(tmp_path, _script(1, risky, flag + flag.replace("<ID>2<", "<ID>3<")))
    assert _steps(inspection, running) == [(1, "active", "1")] and _left_on(inspection, running) == (2,)


# A flag the table files outside the script that allocates it.

def test_choosing_a_flag_starts_the_script_that_allocates_it(tmp_path: Path):
    flag = _entry(2, "Cheat", address="bFlag", more=ON_OFF)
    beside = _entry(4, "Another", address="bOther", more=ON_OFF)
    script = _narrow("dd 1").replace("[DISABLE]", "bOther:\ndd 0\n[DISABLE]")
    chosen = [StartupPreference(2, True, "1")]
    on = [(2, "value", "1"), (2, "active", "1")]

    def plan(*entries: str, remembered=chosen):
        return _steps(_inspect(tmp_path, *entries), remembered)

    assert plan(flag, _script(1, script)) == [(1, "active", "1"), *on]
    # Already chosen, or switched off while its flag was left on.
    for active in (True, False):
        assert plan(flag, _script(1, script), remembered=[StartupPreference(1, active, None), *chosen]) == [(1, "active", "1"), *on]
    # With the scripts around it, and with whatever the flag itself is filed in.
    empty = "[ENABLE]\nnop\n[DISABLE]"
    assert plan(flag, _script(7, empty, _script(1, script))) == [(7, "active", "1"), (1, "active", "1"), *on]
    both = plan(_script(8, empty, flag), _script(7, empty, _script(1, script)))
    assert both[-2:] == on and sorted(both[:-2]) == [(1, "active", "1"), (7, "active", "1"), (8, "active", "1")]
    assert both.index((7, "active", "1")) < both.index((1, "active", "1"))
    # Not for one left off or only given a number, nor for a sibling of the flag.
    assert plan(flag, _script(1, script), remembered=[StartupPreference(2, False, "0")]) == [(2, "active", "0")]
    assert plan(flag, beside, _script(1, script)) == [(1, "active", "1"), *on]
    # Two scripts of the one name are a question this does not answer.
    assert plan(flag, _script(1, script), _script(3, script)) == on


def test_the_script_started_for_a_flag_proves_nothing_by_itself(tmp_path: Path):
    inspection = _inspect(tmp_path, _entry(2, "Cheat", address="bFlag", more=ON_OFF), _script(1, _narrow("dd 1")))
    actions = effective_startup_plan(_profile(inspection, [StartupPreference(2, True, "1")]), inspection)
    assert [(action.record_id, action.proof) for action in actions if action.kind == "active"] == [(1, False), (2, True)]


def test_a_flag_whose_script_cannot_be_switched_on_still_starts_as_before(tmp_path: Path):
    """Two records answer to its script's ID: refusing would hold every startup on a row nobody can reach."""
    inspection = _inspect(
        tmp_path, _entry(2, "Cheat", address="bFlag", more=ON_OFF), _script(1, _narrow("dd 1")), _entry(1, "Same ID"))
    assert _steps(inspection, [StartupPreference(2, True, "1")]) == [(2, "value", "1"), (2, "active", "1")]
    # A script around a record that cannot be addressed is still refused.
    inside = _inspect(tmp_path, _script(1, _narrow("dd 1"), _entry(2, "Cheat", address="bFlag", more=ON_OFF)), _entry(1, "Same ID"))
    with pytest.raises(ValueError, match="MemoryRecord 2 needs enclosing script 1, which is ambiguous"):
        _steps(inside, [StartupPreference(2, True, "1")])


def test_a_stop_writes_no_flag_whose_script_it_reaches_first(tmp_path: Path):
    flag, empty = _entry(2, "Cheat", address="bFlag", more=ON_OFF), "[ENABLE]\nnop\n[DISABLE]"
    keys = lambda *entries: dict(switch_off_values(_inspect(tmp_path, *entries)))
    assert keys(flag, _script(1, _narrow("dd 1"))) == keys(_script(1, _narrow("dd 1"), flag)) == {2: "0"}
    # Deeper than its flag, the script goes first and takes the address with it.
    assert keys(flag, _script(7, empty, _script(1, _narrow("dd 1")))) == {}
    assert keys(_script(8, empty, flag), _script(7, empty, _script(1, _narrow("dd 1")))) == {2: "0"}


@pytest.mark.parametrize("declared", ["1", "#1", "01", "00000001", "0x1", "(int)1"])
def test_a_default_is_its_key_however_the_script_writes_it(tmp_path: Path, declared: str):
    records = {
        "list": _entry(2, "Cheat", address="bFlag", more=ON_OFF),
        "link": _link(2, "Cheat", "List").replace("game.exe+10", "bFlag"),
        "name": _entry(2, "Cheat (1 = On, 0 = Off)", address="bFlag"),
        "bit": _entry(2, "Cheat", address="bFlag", kind="Binary", more="<BitStart>0</BitStart><BitLength>1</BitLength>"),
        "padded keys": _entry(2, "Cheat", address="bFlag", more="<DropDownList>00:Disabled\n01:Enabled</DropDownList>"),
    }
    for source, record in records.items():
        inspection = _inspect(tmp_path, _group(9, "List", ON_OFF), _script(1, _narrow(f"dd {declared}"), record))
        control = next(one for one in inspection.controls if one.id == 2)
        assert control.declared_default == control.switch_on_value, source
        assert _plan(inspection, [StartupPreference(1, True, None)]) == [(2, "value", control.switch_off_value)], source


def test_a_default_that_is_another_number_is_not_taken_for_a_key(tmp_path: Path):
    def declared(data: str, **entry) -> str | None:
        inspection = _inspect(tmp_path, _script(1, _narrow(data), _entry(2, "Cheat", address="bFlag", **entry)))
        return next(one for one in inspection.controls if one.id == 2).declared_default

    assert declared("dd #10", more=ON_OFF) == "#10"
    assert declared("dd (float)1", more=ON_OFF) == "(float)1"
    assert declared("dd #1", more=ON_OFF, kind="Float") == "#1"
    # The second bit of a number is what that number holds there.
    bit = "<BitStart>1</BitStart><BitLength>1</BitLength>"
    assert declared("dd #1", more=bit, kind="Binary") == "0"
    assert declared("dd #2", more=bit, kind="Binary") == "1"


@pytest.mark.parametrize("data, bit, on", [
    ("dd 1", 0, True), ("dd 1", 1, False), ("dd 2", 0, False), ("dd 2", 1, True), ("dd 3", 0, True), ("dd 3", 1, True),
    ("dd 10", 4, True), ("dd #10", 3, True), ("dd #10", 0, False), ("db 1 2", 9, True), ("db 1 2", 0, True), ("db 1\ndb 1", 8, True),
    ("dd 3 // two flags", 0, True), ("dd { both } 3", 0, True),
])
def test_a_bit_starts_as_what_the_script_declares_there(tmp_path: Path, data: str, bit: int, on: bool):
    """One of the bits packed into a number, whichever way its record came to be a switch."""
    bits = f"<BitStart>{bit}</BitStart><BitLength>1</BitLength>"
    records = {
        "bare": _entry(2, "Cheat", address="bFlag", kind="Binary", more=bits),
        "list": _entry(2, "Cheat", address="bFlag", kind="Binary", more=ON_OFF + bits),
        "link": _entry(2, "Cheat", address="bFlag", kind="Binary", more=f"<DropDownListLink>List</DropDownListLink>{bits}"),
        "inverted": _entry(2, "Cheat", address="bFlag", kind="Binary", more=f"<DropDownList>1:Disabled\n0:Enabled</DropDownList>{bits}"),
    }
    for source, record in records.items():
        for detached in (False, True):
            script = _narrow(data).replace("db 7\n", "")
            inspection = _inspect(
                tmp_path, _group(9, "List", ON_OFF), _script(1, script, "" if detached else record), record if detached else "")
            control = next(one for one in inspection.controls if one.id == 2)
            is_on = on is not (source == "inverted")
            assert control.declared_default == (control.switch_on_value if is_on else control.switch_off_value), (source, detached)
            plan = _plan(inspection, [StartupPreference(1, True, None)])
            held_off = [(2, "value", control.switch_off_value)] if is_on and control.switch_off_is_safe else []
            assert plan == held_off, (source, detached)
            profile = GameProfile(
                app_id=1, name="Game", is_shortcut=False, table_sha256=inspection.sha256, target_process="game.exe",
                execution_consent_sha256=inspection.sha256, autoload_enabled=True, remembered=[StartupPreference(1, True, None)])
            assert startup_left_on(profile, inspection) == ((2,) if is_on and not control.switch_off_is_safe else ()), (source, detached)


@pytest.mark.parametrize("data, bit", [("dd (float)1", 0), ("db 1", 8), ("dd bOther", 0)])
def test_a_bit_nothing_declares_is_not_said_to_be_on_or_off(tmp_path: Path, data: str, bit: int):
    record = _entry(2, "Cheat", address="bFlag", kind="Binary", more=f"<BitStart>{bit}</BitStart><BitLength>1</BitLength>")
    inspection = _inspect(tmp_path, _script(1, _narrow(data).replace("db 7\n", ""), record))
    assert next(one for one in inspection.controls if one.id == 2).declared_default is None


# What startup writes for a cheat the profile holds on.

def _inverted(record_id: int) -> str:
    return _entry(record_id, "Cheat", more="<DropDownList>1:Disabled\n0:Enabled</DropDownList>")


@pytest.mark.parametrize("entries, on, off", [
    ([_entry(2, "Cheat", more=ON_OFF)], "1", "0"),
    ([_inverted(2)], "0", "1"),
    ([_inverted(3), _link(2, "Cheat", "Cheat")], "0", "1"),
    ([_entry(2, "Cheat", kind="Binary", more="<BitLength>1</BitLength>")], "1", "0"),
    ([_entry(2, "Cheat (1 = On, 0 = Off)")], "1", "0"),
    ([_script(1, GATED, GATED_RECORDS)], "1", "0"),
], ids=["list", "inverted list", "inverted link", "bit", "name", "code"])
def test_a_switch_remembered_on_starts_at_its_on_key(tmp_path: Path, entries: list[str], on: str, off: str):
    inspection = _inspect(tmp_path, *entries)
    started = [(2, "value", on), (2, "active", "1")]
    for value in (None, off, on, "7"):
        assert _plan(inspection, [StartupPreference(2, True, value)]) == started, value
    # Typed while it had a field, and switched on since.
    assert _plan(inspection, [StartupPreference(2, True, on)], [ConfiguredValue(2, off)]) == started


def test_a_switch_frozen_at_a_typed_number_stays_there_until_it_is_used(tmp_path: Path):
    """Freezing a flag at `0` is how a cheat its script brings on was kept off in a field."""
    inspection = _inspect(tmp_path, _entry(2, "Cheat (1 = On, 0 = Off)"))
    for value in (None, "0"):
        plan = _plan(inspection, [StartupPreference(2, True, value)], [ConfiguredValue(2, "0")])
        assert plan == [(2, "value", "0"), (2, "active", "1")]
    # A list of its own never had a field, and one that has since become
    # read-only accepts nothing outside it.
    listed = _inspect(tmp_path, _entry(2, "Cheat", more=ON_OFF))
    assert (2, "value", "1") in _plan(listed, [StartupPreference(2, True, None)], [ConfiguredValue(2, "0")])
    only = '<DropDownList ReadOnly="1">0:Disabled\n1:Enabled</DropDownList>'
    linked = _inspect(tmp_path, _group(9, "List", only), _link(2, "Cheat", "List"))
    assert (2, "value", "1") in _plan(linked, [StartupPreference(2, True, None)], [ConfiguredValue(2, "7")])


def test_the_one_entry_of_a_read_only_list_is_written_with_its_activation(tmp_path: Path):
    inspection = _inspect(tmp_path, _entry(2, "Cheat", more='<DropDownList ReadOnly="1">3:Max</DropDownList>'))
    for value in (None, "3", "1"):
        assert _plan(inspection, [StartupPreference(2, True, value)]) == [(2, "value", "3"), (2, "active", "1")]
    assert _plan(inspection, [StartupPreference(2, False, None)]) == [(2, "active", "0")]


def test_a_typed_value_that_is_never_written_does_not_stop_a_default_being_held_off(tmp_path: Path):
    running = StartupPreference(1, True, None)
    only = '<DropDownList ReadOnly="1">0:Disabled\n1:Enabled</DropDownList>'
    linked = _link(2, "Cheat", "List").replace("game.exe+10", "bFlag")
    script = _narrow("dd 1")
    nested = _inspect(tmp_path, _group(9, "List", only), _script(1, script, linked))
    assert _plan(nested, [running], [ConfiguredValue(2, "7")]) == [(2, "value", "0")]
    # One its list does declare is what the user asked for.
    assert _plan(nested, [running], [ConfiguredValue(2, "1")]) == [(2, "value", "1")]
    # Filed beside its script, where nothing typed is ever written.
    beside = _inspect(tmp_path, _script(1, script), _entry(2, "Cheat (1 = On, 0 = Off)", address="bFlag"))
    for typed in ("0", "1"):
        assert _plan(beside, [running], [ConfiguredValue(2, typed)]) == [(2, "value", "0")]


# Whose memory a record outside a script stands in, which is what starts one.

def _owner(tmp_path: Path, script: str, address: str, *more: str):
    inspection = _inspect(tmp_path, _entry(2, "Cheat", address=address, more=ON_OFF), _script(1, script), *more)
    return next(one for one in inspection.controls if one.id == 2).owner_script_id


@pytest.mark.parametrize("script", [
    "[ENABLE]\n{ Game : game.exe\n  Author : someone }\nalloc(code,64)\n[DISABLE]",
    "Game : game.exe\nVersion: 1\n[ENABLE]\nalloc(code,64)\nregistersymbol(game)\n[DISABLE]",
], ids=["comment", "bare header"])
@pytest.mark.parametrize("address", ["game.exe+10", '"game.exe"+10', '"my game.exe"+10', "[game.exe+10]+4"])
def test_a_script_that_names_the_game_owns_none_of_its_memory(tmp_path: Path, script: str, address: str):
    """`Game : game.exe` reads like a label, and the word in `game.exe+10` like its use."""
    assert _owner(tmp_path, script, address) is None
    inspection = _inspect(tmp_path, _entry(2, "Cheat", address=address, more=ON_OFF), _script(1, script))
    # The game's memory, so a stop writes its off key without any script's say.
    assert switch_off_values(inspection) == ((2, "0"),)
    assert _steps(inspection, [StartupPreference(2, True, "1")]) == [(2, "value", "1"), (2, "active", "1")]


@pytest.mark.parametrize("address, symbols", [
    ('"game.exe"+bFlag', {"bflag"}), ("my game.exe+bFlag", {"bflag"}), ("lib.so.dll bFlag", {"bflag"}), ('"bFlag"+4', {"bflag"}),
    ("[[bOne]+bTwo]+bFlag", {"bflag"}), ("[bOne+[bTwo]", {"bone"}), ("bOne]+[bTwo]", {"bone"}), ('"game.exe', set()),
    ('"bFlag"+"game.exe"', {"bflag"}), ("bFlag*bTwo.5", {"bflag", "btwo"}),
])
def test_the_names_an_address_is_computed_from(address: str, symbols: set[str]):
    assert _address_symbols(address, Element("CheatEntry")) == symbols


@pytest.mark.parametrize("address, place", [
    ("bFlag", ("bflag", 0)), ('"bFlag"+4', ("bflag", 4)), ('" bFlag + 0x10 - $8 "', ("bflag", 8)), ("bFlag +C\t+ 4", ("bflag", 16)),
    ("bFlag+", None), ("bFlag 4", None), ("bFlag+123456789", None), ("bFlag+bTwo", None), ("game.exe+10", None), ("+4", None),
])
def test_the_one_place_an_address_names(address: str, place: tuple[str, int] | None):
    assert _place_at(address) == place


_LONG = 60_000


@pytest.mark.parametrize("address, line", [
    ("bFlag" + " " * _LONG + "x", "nop"), ("a" * _LONG, "nop"), ("bFlag" + "+ " * (_LONG // 2) + "x", "nop"),
    ('"' + "a." * (_LONG // 2), "nop"), ("a.1" * (_LONG // 3), "nop"), ("[" * _LONG + "]" * _LONG, "nop"),
    ("bFlag", "define(a,b" + " " * _LONG + "x"), ("bFlag", "define(a,b" + " " * _LONG + ")x"),
    ("bFlag", "define(a," + " " * _LONG), ("bFlag", "openProcess(" + "a" * _LONG + ")"),
    ("bFlag", "cmp eax,[bFlag]\n" + "".join(f"at{index}:\n" for index in range(4000))),
], ids=["spaces", "word", "signs", "quote", "dots", "brackets", "define", "define closed", "define empty", "attach", "labels"])
def test_a_malformed_table_is_read_as_fast_as_any_other(tmp_path: Path, address: str, line: str):
    """One pattern read again from each character of a downloaded file stops the whole backend while it runs.

    Some of these took over twenty seconds, and take a few hundredths of one.
    """
    hook = "alloc(code,64)\ncode:\ncmp dword ptr [bFlag],1\njne o\nmov eax,1\no:\njmp r\nbFlag:\ndd 0\ngame.exe+10:\njmp code\nr:\n"
    started = process_time()
    _inspect(
        tmp_path, _script(1, f"[ENABLE]\nalloc(bFlag,4)\nregistersymbol(bFlag)\n{line}\n{hook}[DISABLE]\n"),
        _script(3, f"[ENABLE]\n{line}\n[DISABLE]\n"), _entry(2, "Cheat", address=address))
    assert process_time() - started < 1.5


@pytest.mark.parametrize("script", [
    "[ENABLE]\nnop\n[DISABLE]\nregistersymbol(bFlag)\nbFlag:\ndd 0",
    "[ENABLE]\n// registersymbol(bFlag)\nbFlag:\ndd 1\n[DISABLE]",
    "[ENABLE]\nregistersymbol(bFlag)\n// bFlag:\n{ alloc(bFlag,4) }\n[DISABLE]",
    "[ENABLE]\nalloc(bFlag,4)\nbFlag:\ndd 1\n[DISABLE]",
    "[ENABLE]\naobscanmodule(bFlag,game.exe,8B 01)\nregistersymbol(bFlag)\nbFlag:\ndb 90 90\n[DISABLE]",
    "[ENABLE]\ndefine(bFlag,game.exe+10)\nregistersymbol(bFlag)\nbFlag:\ndd 1\n[DISABLE]",
    "[ENABLE]\n{$lua}\nlocal text = [[\nregistersymbol(bFlag)\nbFlag:\ndd 1\n]]\n{$asm}\n[DISABLE]",
    "[ENABLE]\n{$luacode hp=RAX}\nregistersymbol(bFlag)\nbFlag:\n{$asm}\nnop\n[DISABLE]",
], ids=["switched off", "commented registration", "commented definition", "kept to itself", "scanned for", "defined as an address",
        "text of a Lua block", "Lua called with registers"])
def test_a_name_a_script_does_not_give_an_address_starts_no_script(tmp_path: Path, script: str):
    assert _owner(tmp_path, script, "bFlag") is None


@pytest.mark.parametrize("script", [
    "[ENABLE]\nalloc(bFlag,16)\nregistersymbol(bFlag)\nbFlag:\ndd 1\n[DISABLE]\ndealloc(bFlag)",
    "[ENABLE]\nalloc(code,64)\nlabel(bFlag)\nregistersymbol(code bFlag)\ncode:\nnop\nbFlag:\ndd 1\n[DISABLE]",
    "[enable]\nglobalalloc(BFLAG,16)\n[disable]",
], ids=["allocated", "labelled", "global"])
def test_a_registered_symbol_and_an_offset_from_it_are_its_scripts(tmp_path: Path, script: str):
    for address in ("bFlag", "bflag", '"bFlag"', "bFlag+8", "bFlag + 0x8", "bFlag-4", "bFlag+8+4"):
        assert _owner(tmp_path, script, address) == 1, address
    # What is read through it is the game's, and so is anything not counted from it alone.
    for address in ("[bFlag]+8", "bFlag*4", "bFlag+other", "bFlagged"):
        assert _owner(tmp_path, script, address) is None, address
    assert _owner(tmp_path, script, "bFlag", _script(3, script)) is None


@pytest.mark.parametrize(("one", "same"), [
    ("bFlag+C", "bFlag+8+4"), ("bFlag+8", "bFlag+0x8"), ("bFlag+8", '"bFlag" + $08'), ("bFlag", "bFlag+4-4"), ("bFlag-4", "bFlag+4-8"),
])
def test_two_spellings_of_one_place_are_one_flag(tmp_path: Path, one: str, same: str):
    """Told apart, choosing the cheat at one wrote the other's remembered off key over it."""
    script = "[ENABLE]\nalloc(bFlag,64)\nregistersymbol(bFlag)\nbFlag:\ndd 0\n[DISABLE]"
    inspection = _inspect(tmp_path, _script(1, script), _entry(2, "Cheat", address=one, more=ON_OFF),
                          _entry(3, "Again", address=same, more=ON_OFF), _entry(4, "Beside", address=f"{one}+4", more=ON_OFF))
    placed = {control.id: control for control in inspection.controls}
    assert [placed[record_id].owner_script_id for record_id in (2, 3, 4)] == [1, 1, 1]
    assert placed[2].storage == placed[3].storage is not None and placed[4].storage is None
    steps = _steps(inspection, [StartupPreference(2, True, "1"), StartupPreference(3, False, "0"), StartupPreference(4, False, "0")])
    assert (2, "value", "1") in steps and (3, "value", "0") not in steps and (4, "value", "0") in steps


def test_a_flag_behind_the_name_has_the_default_the_script_puts_there(tmp_path: Path):
    """The one beside it was read as starting at the first flag's default, and as proven by its hook."""
    def flags(data: str, offset: str = "4"):
        inspection = _inspect(tmp_path, _script(1, _narrow(data)), _entry(2, "First", address="bFlag", more=ON_OFF),
                              _entry(3, "Second", address=f"bFlag+{offset}", more=ON_OFF))
        return inspection, {control.id: control for control in inspection.controls}
    running = [StartupPreference(1, True, None)]
    inspection, found = flags("dd 1\ndd 0")
    assert [(found[one].declared_default, found[one].owner_script_id) for one in (2, 3)] == [("1", 1), ("0", 1)]
    assert found[3].switch_off_is_safe is False
    assert _left_on(inspection, running) == () and (3, "value", "0") not in _steps(inspection, running)
    inspection, found = flags("dd 0 1")
    assert (found[2].declared_default, found[3].declared_default) == ("0", "1")
    # On with its script and not proven, so it is named rather than written.
    assert _left_on(inspection, running) == (3,) and _steps(inspection, running) == [(1, "active", "1")]
    # Inside a number, past the last one, ahead of the first: nothing is declared there.
    for data, offset in (("dd 1 1", "2"), ("dd 1", "8"), ("dd 1 1", "4-8")):
        assert flags(data, offset)[1][3].declared_default is None, (data, offset)


@pytest.mark.parametrize("bit", [False, True], ids=["list", "bit"])
@pytest.mark.parametrize("detached", [False, True])
def test_a_flag_behind_the_name_is_read_wherever_the_table_files_it(tmp_path: Path, detached: bool, bit: bool):
    """Inside the script only the name was looked up, and a bit lost the default it had been given."""
    running = [StartupPreference(1, True, None)]
    for data, default in (("dd 0 1", "1"), ("dd 1 0", "0")):
        second = _bit(3, 0, address="bFlag+4") if bit else _entry(3, "Second", address="bFlag+4", more=ON_OFF)
        inspection = _inspect(tmp_path, _script(1, _narrow(data), "" if detached else second), *([second] if detached else []))
        found = next(control for control in inspection.controls if control.id == 3)
        assert (found.declared_default, found.owner_script_id, found.switch_off_is_safe) == (default, 1, False)
        assert _left_on(inspection, running) == ((3,) if default == "1" else ())
        assert _steps(inspection, running) == [(1, "active", "1")]


def test_a_bit_behind_the_name_is_read_at_its_own_place(tmp_path: Path):
    def default(address: str, bit: int, data: str = "dd 1 6"):
        inspection = _inspect(tmp_path, _script(1, _narrow(data)), _bit(3, bit, address=address))
        return next(control for control in inspection.controls if control.id == 3).declared_default
    assert [default("bFlag+4", bit) for bit in range(4)] == ["0", "1", "1", "0"]
    # A byte of the middle of a number, and one ahead of the name.
    assert (default("bFlag+1", 0, "dd 100"), default("bFlag-4", 0)) == ("1", None)


def test_the_nearest_script_around_a_flag_behind_the_name_answers_for_it(tmp_path: Path):
    second = _entry(3, "Second", address="bFlag+4", more=ON_OFF)
    inspection = _inspect(tmp_path, _script(1, _narrow("dd 0 1"), _script(2, _narrow("dd 0 0"), second)))
    found = next(control for control in inspection.controls if control.id == 3)
    assert (found.owner_script_id, found.declared_default) == (2, "0")


def test_a_record_read_through_a_pointer_has_no_default_of_the_name(tmp_path: Path):
    """What the script puts at the name is the pointer there, not the number behind it."""
    behind = _entry(3, "Behind", address="bFlag", more=f"{ON_OFF}<Offsets><Offset>10</Offset></Offsets>")
    inspection = _inspect(tmp_path, _script(1, _narrow("dd 1"), behind))
    found = next(control for control in inspection.controls if control.id == 3)
    assert (found.owner_script_id, found.declared_default, found.switch_off_is_safe) == (1, None, False)


def test_the_stop_is_told_the_script_a_flag_stands_in_wherever_it_is_filed(tmp_path: Path):
    flag, own = _entry(2, "Cheat", address="bFlag", more=ON_OFF), _entry(3, "Own", more=ON_OFF)
    beside = _inspect(tmp_path, _script(1, _narrow("dd 1")), flag, own)
    inside = _inspect(tmp_path, _script(1, _narrow("dd 1"), _script(4, "[ENABLE]\nnop\n[DISABLE]", flag + own)))
    # 3 is the game's own and names no script, inside one or not.
    for inspection in (beside, inside):
        assert dict(switch_off_values(inspection)) == {2: "0", 3: "0"}
        assert switch_off_owners(inspection) == ((2, 1),)


def test_a_flag_remembered_off_with_no_key_is_named_and_not_written(tmp_path: Path):
    """What Disable all leaves for a flag filed beside its script and not proven safe to switch off."""
    unsafe = _script(1, "[ENABLE]\nalloc(bFlag,4)\nregistersymbol(bFlag)\nbFlag:\ndd 1\n[DISABLE]", _entry(4, "Sibling"))
    inspection = _inspect(tmp_path, unsafe, _entry(2, "Cheat", address="bFlag", more=ON_OFF))
    remembered = [StartupPreference(1, True, None), StartupPreference(2, False, None), StartupPreference(4, True, None)]
    assert next(one for one in inspection.controls if one.id == 2).switch_off_is_safe is False
    assert (2, "value", "0") not in _steps(inspection, remembered) and _left_on(inspection, remembered) == (2,)


def test_what_a_stop_leaves_out_is_still_read_the_wide_way(tmp_path: Path):
    """Not knowing the owner is no proof the address is the game's."""
    script = "[ENABLE]\nalloc(bFlag,4)\nbFlag:\ndd 1\n[DISABLE]"
    inspection = _inspect(tmp_path, _entry(2, "Cheat", address="bFlag", more=ON_OFF), _script(1, script))
    control = next(one for one in inspection.controls if one.id == 2)
    assert (control.script_owned, control.owner_script_id, control.switch_off_is_safe) == (True, None, False)
    assert switch_off_values(inspection) == ()


def test_a_value_waits_for_every_script_its_record_stands_on(tmp_path: Path):
    """A number typed for a record inside one script whose memory another allocates."""
    amount = _entry(2, "Amount", address="bFlag")
    allocator = "[ENABLE]\nalloc(bFlag,4)\nregistersymbol(bFlag)\nbFlag:\ndd 0\n[DISABLE]"
    inspection = _inspect(tmp_path, _script(8, "[ENABLE]\nnop\n[DISABLE]", amount), _script(1, allocator))
    typed = [ConfiguredValue(2, "50")]
    outer, owner = StartupPreference(8, True, None), StartupPreference(1, True, None)
    assert _plan(inspection, [outer], typed) == [] and _plan(inspection, [owner], typed) == []
    # And nothing is started for the sake of the number.
    assert _steps(inspection, [outer], typed) == [(8, "active", "1")]
    both = _steps(inspection, [outer, owner], typed)
    assert both[-1] == (2, "value", "50") and sorted(both[:-1]) == [(1, "active", "1"), (8, "active", "1")]
    # An off key remembered for a flag there is written under the same rule.
    flag = _inspect(tmp_path, _script(8, "[ENABLE]\nnop\n[DISABLE]", _entry(2, "Cheat", address="bFlag", more=ON_OFF)), _script(1, allocator))
    off = StartupPreference(2, False, "0")
    assert (2, "value", "0") not in _steps(flag, [outer, off])
    assert _steps(flag, [outer, owner, off]).count((2, "value", "0")) == 1


EMPTY_LISTS = {
    "empty": '<DropDownList ReadOnly="1"></DropDownList>',
    "caption only": '<DropDownList ReadOnly="1" DescriptionOnly="1" DisplayValueAsItem="1">*:Anything else</DropDownList>',
    "oversized": f'<DropDownList ReadOnly="1">1:{"x" * MAX_DROPDOWN_BYTES}</DropDownList>',
}


@pytest.mark.parametrize("source", list(EMPTY_LISTS))
@pytest.mark.parametrize("chained", [False, True])
def test_a_borrowed_read_only_list_with_nothing_in_it_still_takes_nothing(tmp_path: Path, source: str, chained: bool):
    """The borrower had stayed an ordinary field, and wrote whatever was typed into it."""
    entries = [_entry(9, "List", more=EMPTY_LISTS[source])]
    if chained:
        entries.append(_link(8, "Middle", "List"))
    own = "<DropDownList>1:Mine\n2:Also mine</DropDownList>"
    entries += [_link(2, "Borrower", "Middle" if chained else "List"), _link(3, "With a list", "Middle" if chained else "List", own)]
    inspection = _inspect(tmp_path, *entries)
    by_id = {one.id: one for one in inspection.controls}
    assert by_id[9].dropdown_read_only and by_id[9].dropdown_values == ()
    for record_id in (2, 3):
        control = by_id[record_id]
        assert (control.kind, control.dropdown_values, control.dropdown_read_only) == ("dropdown", (), True)
        assert outside_read_only_list(control, "1")
    # A number typed while it was a field is not written, on or off.
    assert _plan(inspection, [StartupPreference(2, True, "7")], [ConfiguredValue(2, "7")]) == [(2, "active", "1")]


def test_a_link_to_nothing_leaves_the_record_what_it_was(tmp_path: Path):
    own = "<DropDownList>1:Mine\n2:Also mine</DropDownList>"
    plain, listed = _link(2, "Borrower", "Nowhere"), _link(3, "With a list", "Nowhere", own)
    by_id = {one.id: one for one in _inspect(tmp_path, plain, listed, _entry(9, "Bare")).controls}
    assert (by_id[2].kind, by_id[2].dropdown_read_only) == ("value", False)
    assert by_id[3].dropdown_values == (("1", "Mine"), ("2", "Also mine")) and not by_id[3].dropdown_read_only
    # An empty list anybody may type into restricts nothing.
    by_id = {one.id: one for one in _inspect(tmp_path, _entry(9, "List", more="<DropDownList></DropDownList>"), _link(2, "Borrower", "List")).controls}
    assert (by_id[2].kind, by_id[2].dropdown_read_only) == ("value", False)
