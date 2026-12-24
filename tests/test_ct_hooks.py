"""Which of a table's own flags can be written off without killing the game."""
from __future__ import annotations

import time

import pytest

from ce_decky.ct_hooks import flags_safe_to_switch_off, flags_that_skip_to_the_games_code


SAFE_AND_UNSAFE = """
[ENABLE]
label(bEnablePlain)
label(bEnableVitals)
registersymbol(bEnablePlain)
registersymbol(bEnableVitals)

lblPlain:
cmp dword ptr [bEnablePlain],1
jne short lblPlainSkip
mulss xmm0,[fPlainMod]
lblPlainSkip:
readmem(aobPlain,7)
jmp lblPlainRet

lblStatUpdater:
cmp qword ptr [pPlayerStats],rsi
jne lblStatUpdaterSkip
sub rcx,rsi
cmp rcx,0x48
je lblStatUpdaterVitals
lblStatUpdaterDone:
add rcx,rsi
lblStatUpdaterSkip:
readmem(aobStatUpdater,3)
jmp lblStatUpdaterRet
lblStatUpdaterVitals:
cmp dword ptr [bEnableVitals],1
jne lblStatUpdaterSkip
mulss xmm4,[fVitalsMod]
jmp lblStatUpdaterDone

bEnablePlain:
dd 1
bEnableVitals:
dd 1
[DISABLE]
"""


def test_a_flag_whose_off_branch_leaves_the_hook_changed_is_not_safe():
    """The shape that killed a real game, minutes after one cheat was switched on.

    The hook turns a pointer into an offset, tests the flag, and on the branch
    taken when the flag is off returns to the game without turning it back. The
    game's own instruction then reads an offset as an address.
    """
    safe = flags_safe_to_switch_off(SAFE_AND_UNSAFE)
    assert "benablevitals" not in safe
    # And the hook beside it, which changes nothing before it tests its flag,
    # is the ordinary shape and stays usable.
    assert "benableplain" in safe


def test_a_flag_read_in_a_way_this_does_not_follow_is_not_offered_as_safe():
    """The answer is only ever `safe`, never `no finding, so fine`.

    A flag moved into a register is one whose reach this does not know, and a
    caller about to write it into a running game may not act on that silence.
    """
    script = SAFE_AND_UNSAFE.replace(
        "mulss xmm0,[fPlainMod]",
        "mov eax,[bEnablePlain]\ntest eax,eax",
    )
    assert "benableplain" not in flags_safe_to_switch_off(script)


def test_a_script_too_long_to_follow_offers_no_flag_as_safe(monkeypatch):
    """What was not walked was not read, so the flags it did not refuse are not proven either."""
    assert "benableplain" in flags_safe_to_switch_off(SAFE_AND_UNSAFE)
    monkeypatch.setattr("ce_decky.ct_hooks.MAX_WALKED", 5)
    assert flags_safe_to_switch_off(SAFE_AND_UNSAFE) == frozenset()


def test_a_flag_nothing_tests_is_not_safe_either():
    """Nothing read it here, which is not the same as nothing reading it."""
    script = SAFE_AND_UNSAFE.replace("cmp dword ptr [bEnablePlain],1\njne short lblPlainSkip\n", "")
    assert "benableplain" not in flags_safe_to_switch_off(script)


def test_the_disable_section_is_not_this_question():
    """`[DISABLE]` runs when the whole script comes down, not when a flag moves."""
    script = SAFE_AND_UNSAFE.replace("[DISABLE]", "[DISABLE]\ncmp dword ptr [bEnablePlain],1\njne lblNowhere")
    assert "benableplain" in flags_safe_to_switch_off(script)


def test_a_script_this_cannot_read_offers_nothing():
    assert flags_safe_to_switch_off(None) == frozenset()
    assert flags_safe_to_switch_off("") == frozenset()
    assert flags_safe_to_switch_off("[ENABLE]\nnothing here\n[DISABLE]") == frozenset()
    # A jump to a label this section does not define is a path this cannot
    # follow, so the flag that led there is not offered.
    script = SAFE_AND_UNSAFE.replace("jne short lblPlainSkip", "jne short lblSomewhereElse")
    assert "benableplain" not in flags_safe_to_switch_off(script)


def test_the_reader_is_bounded_rather_than_clever():
    """A script that loops on itself costs a bound, not a hang."""
    script = """
[ENABLE]
label(bEnableLoop)
registersymbol(bEnableLoop)
lblLoop:
sub rcx,rsi
cmp dword ptr [bEnableLoop],1
jne lblLoop
add rcx,rsi
jmp lblLoopRet
bEnableLoop:
dd 1
[DISABLE]
"""
    assert flags_safe_to_switch_off(script) == frozenset()


FALLTHROUGH = """
[ENABLE]
label(bEnableThing)
registersymbol(bEnableThing)
lblHook:
sub rcx,rsi
cmp dword ptr [bEnableThing],0
jne lblHookRestore
jmp lblHookRet
lblHookRestore:
add rcx,rsi
jmp lblHookRet
bEnableThing:
dd 1
[DISABLE]
"""


def test_the_unsafe_exit_counts_whichever_side_of_the_branch_it_is_on():
    """The same hook written the other way round is the same hook.

    Which branch runs when the flag is off is the switch's own key, and this
    reader does not know it. A hook that tests for zero and jumps to its restore
    leaves the exit that never restores on the side the branch falls through to,
    and attributing the flag to the jump alone reported it as safe.
    """
    assert "benablething" not in flags_safe_to_switch_off(FALLTHROUGH)


def test_the_same_shape_written_as_an_address_calculation_is_the_same_shape():
    """A hook that must not touch the flags moves its pointer with `lea`."""
    script = FALLTHROUGH.replace("sub rcx,rsi", "lea rcx,[rcx-rsi]").replace("add rcx,rsi", "lea rcx,[rcx+rsi]")
    assert "benablething" not in flags_safe_to_switch_off(script)
    # And the balanced spelling of it is still a hook this can follow, because
    # refusing every `lea` would leave the reader with nothing to prove.
    balanced = script.replace("jmp lblHookRet\nlblHookRestore:", "lblHookRestore:")
    assert "benablething" in flags_safe_to_switch_off(balanced)


def test_a_transformation_this_does_not_model_is_not_a_balanced_one():
    """A shift is a modification with no `add` to recognise as putting it back."""
    script = FALLTHROUGH.replace("sub rcx,rsi", "shl rcx,04").replace("add rcx,rsi", "shr rcx,04")
    assert "benablething" not in flags_safe_to_switch_off(script)


def test_a_modification_overwritten_before_its_restore_is_not_restored():
    """The `add` at the end put back a value that was no longer there.

    The register was loaded with something else in between, so the arithmetic
    this reader pairs up balances while the hook does not.
    """
    script = """
[ENABLE]
label(bEnableThing)
registersymbol(bEnableThing)
lblHook:
sub rcx,rsi
mov rcx,[rdx+08]
cmp dword ptr [bEnableThing],1
jne lblHookSkip
mulss xmm0,[fThingMod]
lblHookSkip:
add rcx,rsi
jmp lblHookRet
bEnableThing:
dd 1
[DISABLE]
"""
    assert "benablething" not in flags_safe_to_switch_off(script)


def test_what_a_hook_loads_before_it_tests_anything_is_not_a_finding():
    """It happens whichever way the flag goes, so it is never the difference.

    A hook reads what it needs into scratch registers first. Treating that as a
    modification somebody has to undo would refuse the ordinary shape and leave
    this reader with no positive answer to give.
    """
    script = """
[ENABLE]
label(bEnableThing)
registersymbol(bEnableThing)
lblHook:
mov r10,[rbx+20]
movsxd r11,[iOwnerOffset]
cmp dword ptr [bEnableThing],1
jne lblHookSkip
mulss xmm1,[fThingMod]
lblHookSkip:
jmp lblHookRet
bEnableThing:
dd 1
[DISABLE]
"""
    assert "benablething" in flags_safe_to_switch_off(script)


BALANCED = """
[ENABLE]
label(bEnableThing)
registersymbol(bEnableThing)
lblHook:
sub rcx,rsi
cmp dword ptr [bEnableThing],0
jne lblHookRestore
mulss xmm0,[fThingMod]
lblHookRestore:
add rcx,rsi
jmp lblHookRet
lblMutate:
mov rcx,[rdx+08]
ret
bEnableThing:
dd 1
[DISABLE]
"""


def test_a_hook_that_puts_back_what_it_changed_is_still_safe():
    """The control for the refusals below: without it they prove nothing."""
    assert "benablething" in flags_safe_to_switch_off(BALANCED)


def test_a_call_between_a_modification_and_its_restore_breaks_the_proof():
    """The `add` pairs the `sub` on paper while the callee replaced the value.

    A direct call into the script, an indirect one, and one into the game are
    all code this does not walk, so none of them leaves a proof standing.
    """
    for call in ("call lblMutate", "call qword ptr [rax+10]", "call game.exe+1234"):
        script = BALANCED.replace("mulss xmm0,[fThingMod]", call)
        assert "benablething" not in flags_safe_to_switch_off(script), call
        script = BALANCED.replace("sub rcx,rsi\n", f"sub rcx,rsi\n{call}\n")
        assert "benablething" not in flags_safe_to_switch_off(script), call


def test_a_call_made_whichever_way_the_flag_goes_is_not_the_difference():
    """Before any test and with nothing to undo, a call happens either way.

    Refusing it would refuse every hook that calls a helper on its way in,
    and a restore of what the callee changed would be an unpaired `add`,
    which is refused below.
    """
    script = BALANCED.replace("lblHook:\nsub rcx,rsi\n", "lblHook:\ncall lblMutate\nsub rcx,rsi\n")
    assert "benablething" in flags_safe_to_switch_off(script)


def test_an_add_with_no_sub_to_pair_is_a_change_on_that_path():
    """`add rcx,rsi` on one side of a flag changes what the game is handed.

    It is the same kind of change as the `inc` and the unpaired `lea` this
    already refuses, and it is how a restore of a callee's change looks.
    """
    script = BALANCED.replace("sub rcx,rsi\n", "").replace(
        "mulss xmm0,[fThingMod]", "add rcx,rsi").replace("lblHookRestore:\nadd rcx,rsi\n", "lblHookRestore:\n")
    assert "benablething" not in flags_safe_to_switch_off(script)


def test_a_branch_whose_target_this_cannot_name_is_not_walked_past():
    """`jmp game.exe+1234` leaves the hook; reading on would be reading code that never runs."""
    for jump in ("jmp game.exe+1234", "jmp qword ptr [rax]", "je game.exe+1234"):
        script = BALANCED.replace("mulss xmm0,[fThingMod]", jump)
        assert "benablething" not in flags_safe_to_switch_off(script), jump


def test_a_label_named_like_a_branch_is_still_a_label():
    """`jumpTable:` and `loopTop:` start the way a branch does and are not one."""
    for label in ("jumpTable", "loopTop"):
        script = BALANCED.replace("lblHookRestore", label)
        assert "benablething" in flags_safe_to_switch_off(script), label


def test_a_register_one_side_of_the_flag_replaces_is_not_proven_safe():
    """Both sides return to the game, and only one of them changed what it reads.

    Which side runs when the flag is off is the switch's own key, which this
    reader does not read, so a load on one side is a register the off state may
    hand the game. Measured on the table the crash came from, this refuses the
    three hooks that load `r10` or convert into `r8d` behind their flag.
    """
    one_side = BALANCED.replace("sub rcx,rsi\n", "").replace("add rcx,rsi\n", "")
    assert "benablething" in flags_safe_to_switch_off(one_side)
    for change in ("mov rcx,[rdx+08]", "movsxd r10,[rbx+04]", "cvtss2si r8d,xmm5", "pop rcx", "push rax"):
        script = one_side.replace("mulss xmm0,[fThingMod]", change)
        assert "benablething" not in flags_safe_to_switch_off(script), change
    # The same load made before the flag is tested happens either way.
    before = one_side.replace("lblHook:\n", "lblHook:\nmov r10,[rbx+20]\n")
    assert "benablething" in flags_safe_to_switch_off(before)


def test_a_flag_is_one_flag_whatever_case_it_is_spelled_in():
    """Cheat Engine resolves labels and symbols whatever their case.

    A test spelled one way and a use spelled another are one flag read two
    ways, and the use is one this does not follow; and a jump to a label spelled
    differently is still a jump this can walk.
    """
    used_otherwise = SAFE_AND_UNSAFE.replace(
        "mulss xmm0,[fPlainMod]", "mulss xmm0,[fPlainMod]\nmov eax,[BENABLEPLAIN]")
    assert "benableplain" not in flags_safe_to_switch_off(used_otherwise)
    respelled = SAFE_AND_UNSAFE.replace(
        "cmp dword ptr [bEnablePlain],1\njne short lblPlainSkip",
        "cmp dword ptr [BENABLEPLAIN],1\njne short LBLPLAINSKIP")
    safe = flags_safe_to_switch_off(respelled)
    assert "benableplain" in safe and "benablevitals" not in safe


SKIPS = """
[ENABLE]
aobscan(aobArmor,8b 01 89 02)
aobscan(aobAmmo,29 03 8b 1b)
alloc(myCode,2048)
label(_Armor)
label(_ExitArmor)
label(_BackArmor)
label(_Ammo)
label(_ExitAmmo)
label(_BackAmmo)
label(iEnableArmor)
label(pHero)
registersymbol(iEnableArmor)

myCode:
_Armor:
cmp dword ptr [iEnableArmor],0
je _ExitArmor   // off
mov ecx,[edi+644]
mov [edi+640],ecx
mov [pHero],edi
_ExitArmor:
mov ecx,[edi+640]
jmp _BackArmor

_Ammo:
pushfd
push eax
mov eax,[edi+74]
cmp eax,[pHero]
jne _ExitAmmo
cmp dword ptr [iEnableArmor],0
je _ExitAmmo
mov eax,#100
mov [edi+50C],eax
_ExitAmmo:
pop eax
popfd
sub [ebx],eax
jmp _BackAmmo

iEnableArmor:
dd 1
pHero:
dd myCode

aobArmor:
jmp _Armor
nop
_BackArmor:
aobAmmo+0a:
jmp _Ammo
_BackAmmo:
[DISABLE]
"""


def _skips(script: str, off: int = 0) -> bool:
    return flags_that_skip_to_the_games_code(script, {"ienablearmor": (off, 4)}) == {"ienablearmor"}


def test_a_flag_whose_off_side_is_the_hook_without_its_cheat_is_safe():
    """The older template: every hook tests its flag and jumps over the cheat.

    The reader that is not told which key is off refuses it, because the side
    that is on loads a register the other side does not.
    """
    assert "ienablearmor" not in flags_safe_to_switch_off(SKIPS)
    assert _skips(SKIPS)
    # The other key switches the cheat on, and that side is not the game's.
    assert not _skips(SKIPS, off=1)
    # The same question asked the other way round is the same answer.
    assert _skips(SKIPS.replace("[iEnableArmor],0\nje", "[iEnableArmor],1\njne"))
    assert not _skips(SKIPS.replace("[iEnableArmor],0\nje", "[iEnableArmor],0\njne"))


@pytest.mark.parametrize("written, instead", [
    pytest.param("[iEnableArmor],0\nje", "[iEnableArmor],1\njne", id="tested for on"),
    pytest.param("cmp dword ptr [iEnableArmor],0", "cmp [iEnableArmor],(int)0", id="no size"),
    pytest.param("mov eax,#100\nmov [edi+50C],eax", "push ecx\nmov ecx,#100\nmov [edi+50C],ecx\npop ecx", id="saved inside"),
    pytest.param("_ExitAmmo", "@@", id="anonymous label"),
    pytest.param("mov ecx,[edi+640]\njmp", "readmem(aobArmor,6)\njmp", id="the game's own bytes"),
    pytest.param("iEnableArmor:\ndd 1\n", "", id="flag kept first"),
])
def test_the_ways_tables_write_that_hook(written: str, instead: str):
    script = SKIPS.replace(written, instead)
    if written == "_ExitAmmo":
        script = script.replace("label(@@)\n", "").replace("je @@", "je @f").replace("jne @@", "jne @f")
    if not instead:
        script = script.replace("myCode:\n_Armor:", "myCode:\niEnableArmor:\ndd 1\n_Armor:")
    assert script != SKIPS
    assert _skips(script)


@pytest.mark.parametrize("written, instead", [
    # What the cheat's lines put back, which is the shape that killed a game.
    pytest.param("mov eax,#100\n", "add edi,esi\n", id="leaves a register changed"),
    # The stack.
    pytest.param("mov eax,#100\n", "push ecx\n", id="pushed on one side"),
    pytest.param("mov eax,#100\n", "pop ecx\n", id="popped on one side"),
    pytest.param("pop eax\npopfd", "popfd\npop eax", id="restored out of order"),
    pytest.param("popfd\n", "", id="left on the stack"),
    pytest.param("mov eax,#100\n", "sub esp,10\n", id="stack moved on one side"),
    # What runs after the cheat.
    pytest.param("mov ecx,[edi+640]\njmp", "mov [edi+640],ecx\njmp", id="reads what the cheat loaded"),
    pytest.param("mov ecx,[edi+640]\njmp", "jmp", id="nothing of the game's left"),
    pytest.param("sub [ebx],eax\n", "", id="only its own saving is left"),
    pytest.param("mov ecx,[edi+640]\njmp", "mov cl,[edi+640]\nmov [edi],ecx\njmp", id="replaced in part"),
    pytest.param("mov ecx,[edi+640]\njmp", "jne _BackArmor\nmov ecx,[edi+640]\njmp", id="decided by the cheat's arithmetic"),
    pytest.param("jmp _BackArmor", "jmp _BackAmmo", id="returns to another hook"),
    pytest.param("jmp _BackArmor", "ret", id="returns by itself"),
    pytest.param("mov [pHero],edi\n", "mov [pHero],edi\njmp _BackArmor\n", id="the cheat never gets there"),
    # The ways in.
    pytest.param("jmp _Armor\nnop", "jmp _Ammo\nnop", id="no way in"),
    pytest.param("pop eax\npopfd", "pop eax\npopfd\nje _Armor", id="a second way in"),
    pytest.param("jmp _BackArmor", "mov eax,ecx", id="runs on into the next hook"),
    pytest.param("aobArmor:\njmp", "jmp", id="nothing says where the jump is written"),
    pytest.param("label(pHero)", "label(pHero)\ncreatethread(_Armor)", id="its address is taken"),
    pytest.param("label(pHero)", "label(pHero)\njmp [pHero]", id="a jump through a pointer"),
    # The flag itself, and what else the cheat keeps.
    pytest.param("_Ammo:\npushfd", "_Stray:\nmov ebx,ecx\n_Ammo:\npushfd", id="other code runs on into it"),
    pytest.param("_ExitArmor:\n", "_ExitArmor:\ncmp [edi],0\njne _Middle\npush edx\n_Middle:\n", id="two paths, two stacks"),
    pytest.param("sub [ebx],eax", "sub [ebx],eax\nmov ecx,[iEnableArmor]", id="the flag is read as a number"),
    pytest.param("mov eax,[edi+74]\n", "mov eax,[pHero]\nmov eax,[eax+74]\n", id="another hook follows the pointer"),
    pytest.param("iEnableArmor:\ndd 1", "iEnableArmor:\ndb 1", id="the write reaches what stands next to it"),
    pytest.param("mov eax,#100\n", "call game.exe+10\n", id="calls out"),
    pytest.param("mov [pHero],edi\n", "mul dword ptr [edi+10]\n", id="writes a register it does not name"),
    pytest.param("mov ecx,[edi+640]\njmp", "jecxz _Last\n_Last:\nmov ecx,[edi+640]\njmp", id="a jump that asks a register"),
    pytest.param("mov ecx,[edi+640]\njmp", "readmem(aobArmor,3)\njmp", id="a copy of part of the game's bytes"),
    pytest.param("mov ecx,[edi+640]\njmp", "readmem(aobAmmo,6)\njmp", id="a copy of other bytes"),
    pytest.param("_Armor:\ncmp dword ptr [iEnableArmor],0\nje _ExitArmor   // off\nmov ecx,[edi+644]\nmov [edi+640],ecx\nmov [pHero],edi\n_ExitArmor:\nmov ecx,[edi+640]\n",
                 "_Armor:\nmov ecx,[edi+640]\ncmp dword ptr [iEnableArmor],0\nje _ExitArmor\nmovss [edi+640],xmm0\n_ExitArmor:\n",
                 id="only a load before the test"),
    pytest.param("label(pHero)", "{$lua}\n{$asm}\nlabel(pHero)", id="Lua inside"),
])
def test_anything_else_a_hook_does_around_its_flag_refuses_it(written: str, instead: str):
    script = SKIPS.replace(written, instead)
    assert script != SKIPS
    assert not _skips(script)


def test_what_both_sides_of_the_flag_do_says_nothing_about_it():
    for written, instead in (
        ("sub [ebx],eax", "sub [ebx],ecx"),
        ("mov eax,[edi+74]\n", "mov eax,[edi+74]\nlea ebx,[ebx+4]\n"),
        ("mov eax,[edi+74]\n", "mov eax,[edi+74]\ncall game.exe+10\n"),
    ):
        assert _skips(SKIPS.replace(written, instead)), instead


def test_the_hook_that_killed_a_game_is_refused_with_its_way_in_written_out():
    """The same crash shape, given everything the other rules ask for."""
    script = SAFE_AND_UNSAFE.replace("[ENABLE]\n", "[ENABLE]\nalloc(newmem,64)\naobscan(aobStatUpdater,8b 01)\naobscan(aobPlain,8b 02)\n").replace(
        "\nlblPlain:", "\nnewmem:\nlblPlain:").replace(
        "[DISABLE]", "aobPlain:\njmp lblPlain\nlblPlainRet:\naobStatUpdater:\njmp lblStatUpdater\nlblStatUpdaterRet:\n[DISABLE]")
    assert flags_that_skip_to_the_games_code(script, {"benableplain": (0, 4), "benablevitals": (0, 4)}) == {"benableplain"}
    # And with the cheat's side the one that turns the pointer back, which even
    # the game's own bytes after it do not make good.
    forwards = SKIPS.replace("mov ecx,[edi+640]\njmp", "readmem(aobArmor,6)\njmp").replace("mov [pHero],edi\n", "add edi,esi\n")
    assert _skips(forwards)
    assert not _skips(forwards.replace("_Armor:\ncmp", "_Armor:\nsub edi,esi\ncmp"))
    # Unless the hook put the game's value away first.
    assert _skips(forwards.replace("_Armor:\ncmp", "_Armor:\npush edi\nsub edi,esi\ncmp").replace("_ExitArmor:\nread", "_ExitArmor:\npop edi\nread"))


def test_reading_a_script_made_to_be_slow_is_bounded():
    size = 1_900_000
    flag = "[ENABLE]\niEnableArmor:\ndd 1\n"
    for script in (
        flag + "mov a" + " " * size,
        flag + "{" * size,
        flag + "_Armor:\n" + "game.exe+1:\njmp _Armor\n_Back:\n" * 60_000,
        flag + "".join(f"l{index}:\n" for index in range(4000)) + "jmp l3999\n" * 100_000,
    ):
        started = time.monotonic()
        assert flags_that_skip_to_the_games_code(script[:size], {"ienablearmor": (0, 4)}) == frozenset()
        assert time.monotonic() - started < 10
