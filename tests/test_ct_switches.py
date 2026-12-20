"""What makes a record an on/off switch when it carries no on/off list of its own."""
from __future__ import annotations

from hashlib import sha256
import json
from pathlib import Path
from xml.sax.saxutils import escape

import pytest

from ce_decky import session_protocol
from ce_decky.ct_flags import two_valued_flags
from ce_decky.ct_hooks import flags_safe_to_switch_off
from ce_decky.ct_inspector import inspect_table
from ce_decky.profiles import ConfiguredValue, GameProfile, StartupPreference
from ce_decky.session_protocol import effective_startup_plan, script_switch_ids, startup_left_on, switch_off_values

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
    gate = "x:\ndd 1\nhook:\ncmp [x],0\nje out\nmov [rcx],5\nout:\nmov eax,[rcx]\njmp back"
    assert two_valued_flags([gate], [], {"x": 4}) == frozenset({"x"})
    assert two_valued_flags([gate], [], {}) == frozenset()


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


# Which of the two numbers is on.

def _gate(*lines: str) -> str:
    return "\n".join(["[ENABLE]", "bFlag:", "dd 1", "hook:", *lines, "other:", "jmp hook", "[DISABLE]", "other:", "db 89 51 08 90 90"])


CHEAT = "mov [rcx],5"
GAME = "mov eax,[rcx]"


@pytest.mark.parametrize("gate", [
    ("cmp [bFlag],0", "je out", CHEAT, "out:", GAME, "jmp back"),
    ("cmp [bFlag],1", "jne @f", CHEAT, "@@:", GAME, "jmp back"),
    ("mov [rcx+8],edx", "cmp [bFlag],1", "jne out", CHEAT, "out:", "jmp back"),
    ("db 89 51 08", "cmp [bFlag],1", "jne out", CHEAT, "out:", "jmp back"),
    ("cmp [bFlag],1", "jne out", CHEAT, "out:", "cmp dword ptr [rcx],0", "jmp back"),
    ("cmp [bFlag],1", "jne out", CHEAT, "jmp back", "out:", "readmem(code,5)", "jmp back"),
    ("cmp [bFlag],1", "je cheat", "readmem(code,5)", "jmp back", "cheat:", CHEAT, "jmp back"),
    ("cmp [bFlag],1", "je out", "db 89 51 08", "out:", "jmp back"),
], ids=["zero skips", "not one skips", "the game's write first", "the game's bytes first", "the game's comparison last",
        "two ways out", "one goes to the cheat", "one leaves the game's code out"])
def test_one_is_on_where_every_test_says_so(gate: tuple[str, ...]):
    assert two_valued_flags([_gate(*gate)], [], {"bflag": 4}) == frozenset({"bflag"})


@pytest.mark.parametrize("gate", [
    ("cmp [bFlag],1", "je out", CHEAT, "out:", GAME, "jmp back"),
    ("cmp [bFlag],0", "jne @f", CHEAT, "@@:", GAME, "jmp back"),
    ("cmp [bFlag],1", "je out", CHEAT, "jmp back", "out:", "readmem(code,5)", "jmp back"),
    ("cmp [bFlag],0", "je out", "db 89 51 08", "out:", "jmp back"),
    ("cmp [bFlag],0", "je out", CHEAT, "out:", "jmp back"),
    ("cmp [bFlag],1", "je out", "db C7 01 05 00 00 00", "jmp back", "out:", GAME, "jmp back"),
    ("cmp [bFlag],1", "je out", "db C7 01 05 00 00 00", "out:", GAME, "jmp back"),
    ("cmp [bFlag],0", "je out", CHEAT, "out:"),
    ("cmp [bFlag],0", "je out", CHEAT, "jmp back", "out:", GAME, "jmp back"),
    ("cmp [bFlag],0", "je out", CHEAT, "jmp done", "out:", "readmem(code,5)", "done:", "jmp back"),
    ("cmp [bOther],0", "je past", "mov [rcx+4],6", "past:", "cmp [bFlag],0", "je out", CHEAT, "out:", "jmp back"),
    ("cmp [bFlag],0", "je back", CHEAT, GAME, "jmp back"),
    ("again:", GAME, "cmp [bFlag],0", "je again", CHEAT, "jmp back"),
], ids=["one skips", "not zero skips", "one goes to the game's code", "zero leaves the game's code out", "no game's code read",
        "the cheat in bytes, two ways out", "the cheat in bytes", "no way back",
        "neither side known", "the sides meet", "another cheat's line", "out of the script", "backwards"])
def test_a_number_whose_on_side_is_not_proven_stays_a_number(gate: tuple[str, ...]):
    assert two_valued_flags([_gate(*gate)], [], {"bflag": 4}) == frozenset()


def test_two_hooks_that_disagree_prove_neither_side(tmp_path: Path):
    forward = ("cmp [bFlag],1", "jne out", CHEAT, "out:", GAME, "jmp back")
    inverse = ("second:", "cmp [bFlag],1", "je out2", CHEAT, "out2:", GAME, "jmp back")
    assert two_valued_flags([_gate(*forward, *inverse)], [], {"bflag": 4}) == frozenset()
    # And a table's record of it is the field it was, with nothing written by itself.
    def switches(*gate: str):
        script = _gate(*gate).replace("[ENABLE]", "[ENABLE]\nalloc(bFlag,4)")
        return _inspect(tmp_path, _script(1, script, _entry(2, "bFlag", address="bFlag")))

    assert _switches(switches(*forward)) == {2: ("1", "0", "code")}
    inspection = switches("cmp [bFlag],1", "je out", CHEAT, "out:", GAME, "jmp back")
    assert _switches(inspection) == {} and switch_off_values(inspection) == ()
    assert _plan(inspection, [StartupPreference(1, True, None)]) == []


# An off key that lands on the flag and on nothing else.

def _narrow(data: str) -> str:
    return (
        "[ENABLE]\nalloc(bFlag,16)\nhook:\ncmp byte ptr [bFlag],1\njne out\nmov [rcx],5\nout:\nmov [rcx+8],edx\njmp hookRet\n"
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


def test_two_records_of_one_flag_that_disagree_leave_it_alone(tmp_path: Path):
    flag = _entry(2, "Cheat", address="bFlag", more=ON_OFF)
    safe = lambda entries: {one.id: one.switch_off_is_safe for one in _inspect(tmp_path, _script(1, _narrow("dd 1"), entries)).controls if one.id != 1}
    assert safe(flag + _entry(3, "Again", address="bFlag", more=ON_OFF)) == {2: True, 3: True}
    swapped = _entry(3, "Other way", address="bFlag", more="<DropDownList>1:Disabled\n0:Enabled</DropDownList>")
    assert safe(flag + swapped) == {2: False, 3: False}
    assert safe(flag + _entry(3, "Wider", address="bFlag", kind="8 Bytes", more=ON_OFF)) == {2: False, 3: False}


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
