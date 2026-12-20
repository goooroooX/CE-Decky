"""What makes a record an on/off switch when it carries no on/off list of its own."""
from __future__ import annotations

from hashlib import sha256
import json
from pathlib import Path
from xml.sax.saxutils import escape

import pytest

from ce_decky import session_protocol
from ce_decky.ct_flags import two_valued_flags
from ce_decky.ct_inspector import inspect_table
from ce_decky.profiles import ConfiguredValue, GameProfile, StartupPreference
from ce_decky.session_protocol import effective_startup_plan, script_switch_ids, switch_off_values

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
  jmp _Back
iEnableOne:
  dd 1
iEnableTwo:
  dd #1
pBase:
  dq 0
iAmount:
  dd 1
[DISABLE]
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
    ("  cmp dword ptr [iEnableOne],0\n  je _Exit", "  cmp dword ptr [iEnableOne],0\n  nop\n  je _Exit"),
    ("_Exit:\n", "_Exit:\n  mov [iEnableOne],0\n"),
    ("_Exit:\n", "_Exit:\n  inc [iEnableOne]\n"),
    ("_Exit:\n", "_Exit:\n  mov eax,[iEnableOne+4]\n"),
    ("_Exit:\n", "_Exit:\n  lea rax,[iEnableOne]\n"),
    ("pBase:\n  dq 0", "pBase:\n  dq iEnableOne"),
    ("iEnableOne:\n  dd 1", "iEnableOne:\n  dd 5"),
    ("iEnableOne:\n  dd 1", "iEnableOne:\n  db 1"),
    ("iEnableOne:\n  dd 1", "iEnableOne:\n  dd (float)1"),
], ids=["third number", "threshold", "loaded", "not decided on it", "one-shot", "counter", "neighbour", "address taken",
        "pointed at", "declared otherwise", "narrower than the record", "a float"])
def test_any_other_use_of_the_number_leaves_it_a_number(tmp_path: Path, change: tuple[str, str]):
    assert GATED.count(change[0]) == 1
    found = _switches(_inspect(tmp_path, _script(1, GATED.replace(*change), GATED_RECORDS)))
    assert found == {3: ("1", "0", "code")}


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
    assert two_valued_flags(["x:\ndd 1\ncmp [x],0\nje out"], [], {"x": 4}) == frozenset({"x"})
    assert two_valued_flags(["x:\ndd 1\ncmp [x],0\nje out"], [], {}) == frozenset()


# What startup does with what a profile already holds.

def _plan(inspection, remembered=(), configured=()) -> list[tuple[int, str, str]]:
    profile = GameProfile(
        app_id=1, name="Game", is_shortcut=False, table_sha256=inspection.sha256, target_process="game.exe",
        execution_consent_sha256=inspection.sha256, autoload_enabled=True,
        remembered=list(remembered), configured_values=list(configured),
    )
    return [(action.record_id, action.kind, action.value) for action in effective_startup_plan(profile, inspection)
            if action.record_id == 2]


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
    safe = GATED.replace("  jmp _Back\n", "  jmp hookRet\n")
    inspection = _inspect(tmp_path, bits, _entry(30, '"Own"', more=ON_OFF), _script(1, safe, GATED_RECORDS))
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
code:
_Hook:
cmp dword ptr [iEnable],0
je _Exit
mov ecx,[edi+10]
mov [edi+14],ecx
_Exit:
mov ecx,[edi+14]
jmp _Back
iEnable:
dd 1
aobHook:
jmp _Hook
_Back:
[DISABLE]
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
    refused = _inspect(tmp_path, _script(1, SKIPPED.replace("mov ecx,[edi+14]\njmp", "jmp"), _entry(2, "Armor", address="iEnable")))
    assert 2 not in dict(switch_off_values(refused))
