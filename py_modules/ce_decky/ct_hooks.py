"""Which of a table's own flags can be switched off without breaking the game.

A table's Auto Assembler script patches the game's code and gates each patch
behind a flag of its own, so switching a cheat off is writing that flag. That is
what CE Decky does when it holds a script's own defaults off, and what the user
does from the picker, and one real table showed it is not always safe: a hook
turns a pointer into an offset, tests a flag, and the branch taken when the flag
is off returns to the game without turning it back. The game's own instruction
then reads an offset as an address and the process dies, minutes later, with no
sign that a cheat table was involved.

What this reads is the script's own code: labels, direct jumps, `sub`/`add`
pairs on the same two operands, and the `lea` that does the same arithmetic.
An instruction that writes a register out of that register's own value is a
transformation this cannot follow, and a path carrying one is not a path this
can call balanced. An `add` with no `sub` to pair it with is one of those. So is
a call made once something is waiting to be undone or once a flag has been
tested, because the callee is code this does not walk and nothing obliges it to
leave a register alone; and a branch whose target this cannot name is an exit
it cannot read. Once a flag has been tested, a load into a register and a push
or a pop are refused too: they are one side of the branch handing the game a
register or a stack the other side does not, and which side is off is the
switch's own key, which `flags_safe_to_switch_off` does not read.

`flags_that_skip_to_the_games_code` is given that key and answers for the plain
shape those refusals cost the most: a hook that jumps over the cheat's lines
when the flag is off and runs the rest either way. It compares the hook with
those lines and without them, so a register they load is no longer a refusal by
itself, only one that something after them relies on.

`Gates` answers a question before either of those: which of two numbers is the
one that runs the cheat, for `ct_flags.py`, which has no on/off list to read it
from.

**It answers in one direction only.** A flag comes back as safe when every
mention of it is a test this could follow and every path through those tests
leaves the hook the way it found it. Anything else - a mention this does not
recognise, a jump this cannot follow, a walk past its own bound - is not safe,
because the whole point is to write a value into a running game and a claim of
safety this cannot support is the one thing that must not be made. The absence
of a finding is never evidence that a table is well written.
"""
from __future__ import annotations

import re
from bisect import bisect_right
from collections import Counter

# A script longer than this is not read at all. The same bound the scan reader
# works under, for the same reason: this is a file somebody downloaded.
MAX_SCRIPT_CHARS = 2_000_000
# What one question may cost before the answer becomes "this cannot be read".
# A hook is tens of lines; a walk that needs more than this is a script shaped
# in a way this does not follow.
MAX_STATES = 4000
# How many unmatched modifications a path may carry. Deeper than this is a block
# doing something this model has no opinion about.
MAX_PENDING = 4
# How many labels a script may hold before this stops reading it.
MAX_LABELS = 4096
# How far a hook is read either way from the test of its flag, and how many
# tests of the flags asked about one script may hold. Together they bound what
# `flags_that_skip_to_the_games_code` may cost on a file made to be slow.
MAX_HOOK_LINES = 200
MAX_FLAG_TESTS = 512
MAX_HOOKS = 512

_JUMP = re.compile(
    r"^\s*(jmp|je|jne|jz|jnz|jl|jg|jle|jge|ja|jb|jae|jbe|jnc|jc|jns|js|jp|jnp)"
    r"\s+(?:short\s+|near\s+)?([A-Za-z_@][\w@]*)\s*$", re.IGNORECASE)
_LABEL = re.compile(r"^\s*([A-Za-z_][\w]*):\s*$")
_SUBADD = re.compile(r"^\s*(sub|add)\s+([a-z0-9]+)\s*,\s*([a-z0-9]+)\s*$", re.IGNORECASE)
# The same arithmetic written as an address calculation, which is how a hook
# that must not touch the flags moves a pointer: `lea rcx,[rcx-rsi]` and the
# `lea rcx,[rcx+rsi]` that puts it back.
_LEA = re.compile(
    r"^\s*lea\s+([a-z0-9]+)\s*,\s*\[\s*([a-z0-9]+)\s*([+-])\s*([a-z0-9]+)\s*\]\s*$", re.IGNORECASE)
# A general-purpose register, which is what a hook hands the game back. A
# floating-point register carries a cheat's own multiplier rather than the
# address the game is about to read, so it is not what this is looking for.
_REGISTER = (
    r"(?:r[abcd]x|r[sd]i|r[sb]p|r(?:8|9|1[0-5])[dwb]?|e[abcd]x|e[sd]i|e[sb]p"
    r"|[abcd]x|[abcd][lh]|[sd]il|spl|bpl)")
# An instruction that writes one of those registers, and what it reads to do it.
_WRITES = re.compile(rf"^\s*([a-z][a-z0-9]*)\s+({_REGISTER})\s*(?:,\s*(.*))?$", re.IGNORECASE)
# Instructions that read a register without writing it, so a hook is free to
# use them between a modification and the branch that undoes it.
_READ_ONLY = frozenset({"cmp", "test", "push", "ret", "retn", "nop", "int", "int3"})
# Instructions that replace a register's whole value out of somewhere else. What
# they overwrite is gone whichever way the flag goes, so they are not something
# one branch has to put back - unless the register already carries a
# modification this is waiting to see undone, which is that modification being
# lost rather than restored.
_REPLACES = frozenset({
    "mov", "movsx", "movsxd", "movzx", "movaps", "movss", "movsd", "movups", "pop",
    "cvtss2si", "cvtsi2ss", "cvttss2si", "cvtsd2si", "cvtsi2sd",
})
# A test of one of the table's own flags against a number. The right side has
# to be a literal: `cmp qword ptr [pPlayerStats],rsi` is the script comparing a
# pointer it captured, which is not a switch and not this question.
_TEST = re.compile(
    r"^\s*cmp\s+(?:dword|qword|word|byte)\s+ptr\s*\[\s*([A-Za-z_][\w]*)\s*\]\s*,\s*"
    r"((?:0x)?[0-9][0-9A-Fa-f]*)\s*$",
    re.IGNORECASE)
_RETURN = re.compile(r"^\s*(ret|retn)\s*$", re.IGNORECASE)
# Any branch at all, including the ones `_JUMP` cannot name a target for: an
# address such as `game.exe+1234`, a pointer in memory, a loop instruction.
_ANY_JUMP = re.compile(r"^\s*(j[a-z]+|loop[a-z]*)\b", re.IGNORECASE)
# A call runs code this does not walk, and nothing obliges it to leave a
# register the way it found it.
_CALL = re.compile(r"^\s*call\b", re.IGNORECASE)
# What moves the stack pointer by itself. Paired on one path it is the hook
# saving what it uses; on one side of a flag only, it is an exit that hands the
# game a stack the other side does not.
_STACK = re.compile(r"^\s*(push|pop)[a-z]*\b", re.IGNORECASE)
# The lines a symbol is allowed to appear in without being a use of its value:
# its own declaration, and the directives that give it a name.
_DECLARES = re.compile(r"^\s*(label|registersymbol|unregistersymbol|alloc|globalalloc)\s*\(", re.IGNORECASE)
_DATA = re.compile(r"^\s*(dd|dq|dw|db|align|readmem)\b", re.IGNORECASE)
_WORD = re.compile(r"[A-Za-z_][\w]*")

_UNREADABLE = "unreadable"


def _enable_section(script: str) -> list[str]:
    """The lines Cheat Engine runs when the script is switched on.

    `[DISABLE]` is the restore and runs when the whole script comes down, which
    is not what switching one of its flags does, so it is not this question.
    """
    lines = script.splitlines()
    start = next((index for index, line in enumerate(lines) if line.strip().upper() == "[ENABLE]"), None)
    stop = next((index for index, line in enumerate(lines) if line.strip().upper() == "[DISABLE]"), len(lines))
    return lines[(start + 1) if start is not None else 0:stop]


def _without_comment(line: str) -> str:
    for marker in ("//", "--"):
        at = line.find(marker)
        if at != -1:
            line = line[:at]
    return line


def _changes_a_register(line: str, pending: list[tuple[str, str]], dependent: bool = False) -> bool:
    """Whether this line changes a register in a way the walk cannot follow.

    The question is not whether the line writes a register. A hook loads what it
    needs into scratch registers before it tests anything, and that load happens
    whichever way the flag goes, so it is never the difference between a cheat
    being on and the game being handed something it cannot use. After a flag
    has been tested (`dependent`) the same load is exactly that difference, so
    it counts there.

    What is that difference is a register whose own value an instruction
    transforms, because such a value has to be put back and this can only
    recognise `sub`/`add` and the `lea` spelling of them putting it back. A
    shift, a negation, an address calculation into some other register and an
    instruction this has never heard of are all read as one of those, and the
    unknown mnemonic is read that way deliberately: the answer this file may not
    give is `safe`.
    """
    found = _WRITES.match(line)
    if not found:
        return False
    mnemonic, into, reads = found.group(1).lower(), found.group(2).lower(), found.group(3)
    if mnemonic in _READ_ONLY:
        return False
    sources = {word.lower() for word in _WORD.findall(reads or "")}
    if into in sources or mnemonic not in _REPLACES:
        return True
    # Once a flag has been tested, a replacement is no longer something that
    # happens whichever way the flag goes: it is one side of the branch handing
    # the game a register the other side does not, and which side is off is the
    # switch's own key, which this does not read.
    if dependent:
        return True
    # A replacement is only a loss where it overwrites a modification this is
    # still waiting to see undone.
    return any(into == left for left, _right in pending)


class _Script:
    def __init__(self, lines: list[str]) -> None:
        self.lines = lines
        # Keyed casefolded, as every name this file compares is: Cheat Engine
        # resolves a label and a symbol whatever their case, so `bEnableFlag`
        # and `BENABLEFLAG` are one flag, and a use spelled differently from
        # its test is still a use.
        self.at: dict[str, int] = {}
        for index, line in enumerate(lines):
            found = _LABEL.match(line)
            if found and len(self.at) < MAX_LABELS:
                self.at.setdefault(found.group(1).casefold(), index)

    def unbalanced_exits(self, start: int) -> set[tuple[tuple, frozenset[str]]]:
        """Exits reachable from one label that undo less than the block did.

        Walked from the block's own entry rather than from a branch, because the
        modification is made before the flag is tested: a hook subtracts a base
        from a pointer, tests, and adds it back on its way out. Each state
        carries the flags whose branches it took, which is what names the cheats
        whose being off leads to an exit that never added it back.

        A flag is carried into both sides of its own branch. Which side runs
        when the flag is off is the switch's own key, which this does not read,
        and the dangerous shape is written either way round: a hook that tests
        for zero and jumps to its restore leaves the unbalanced exit on the side
        the branch falls through to. Attributing one side only reported such a
        flag as safe, which is the one answer this may not give.

        A path also carries whether something happened on it that this cannot
        read, and that never comes off again. An instruction that writes a
        register out of that register's own value is a modification like the
        `sub` above, without the `add` this would recognise as putting it back;
        a load into a register that is already carrying one loses the value the
        `add` was going to restore. Either way the exits after it are exits this
        cannot call balanced.
        """
        seen: set[tuple[int, tuple, bool, frozenset[str]]] = set()
        found: set[tuple[tuple, frozenset[str]]] = set()
        work: list[tuple[int, tuple, bool, frozenset[str]]] = [(start, (), False, frozenset())]
        while work:
            index, balance, opaque, because = work.pop()
            key = (index, balance, opaque, because)
            if key in seen:
                continue
            seen.add(key)
            if len(seen) > MAX_STATES or len(balance) > MAX_PENDING:
                return {((_UNREADABLE,), because)}
            if index >= len(self.lines):
                if balance or opaque:
                    found.add((balance, because))
                continue
            line = self.lines[index]
            state = list(balance)
            lea = _LEA.match(line)
            edit = _SUBADD.match(line)
            if lea:
                into, base, sign, other = (group.lower() for group in lea.groups())
                if into == base and sign == "-":
                    state.append((into, other))
                elif into == base and (into, other) in state:
                    state.remove((into, other))
                else:
                    opaque = True
            elif edit:
                kind, left, right = edit.group(1).lower(), edit.group(2).lower(), edit.group(3).lower()
                if kind == "sub":
                    state.append((left, right))
                elif (left, right) in state:
                    state.remove((left, right))
                else:
                    # An `add` with no `sub` to pair it with is a register
                    # changed out of its own value, which is what `inc` is and
                    # what an unpaired `lea` already counts as. Left alone, it
                    # is the restore a call made invisible.
                    opaque = True
            elif _CALL.match(line):
                # Whatever the callee does is on this path. Before any flag is
                # tested and with nothing waiting to be undone, it happens
                # whichever way the flag goes and a restore of it would be an
                # unpaired `add`; after either, the `add` this pairs may be
                # restoring a value the callee already replaced.
                opaque = opaque or bool(state) or bool(because)
            elif _STACK.match(line) and because:
                # After a flag is tested, a push or a pop is one side of the
                # branch moving the stack and, for a pop, replacing a register,
                # and this does not know which side is off.
                opaque = True
            elif _ANY_JUMP.match(line) and not (_JUMP.match(line) or _LABEL.match(line)):
                # A branch whose target this cannot name is not a line to walk
                # past. Where it goes is unknown, and so is what it undoes.
                found.add(((_UNREADABLE,), because))
                if not line.strip().lower().startswith("jmp"):
                    work.append((index + 1, tuple(state), True, because))
                continue
            elif not (_JUMP.match(line) or _RETURN.match(line) or _LABEL.match(line) or _DATA.match(line)):
                opaque = opaque or _changes_a_register(line, state, bool(because))
            now = tuple(state)
            hop = _JUMP.match(line)
            if hop:
                target, conditional = hop.group(2), hop.group(1).lower() != "jmp"
                test = _TEST.match(self.lines[index - 1]) if index >= 1 else None
                flag = test.group(1).casefold() if test and test.group(1).casefold() in self.at else None
                taken = because | {flag} if (conditional and flag) else because
                if target.endswith("Ret"):
                    # Returning to the game is this hook's exit: the injection
                    # template names that label for the point it came from, and
                    # what the game does next is not this question.
                    if now or opaque:
                        found.add((now, taken))
                elif target.casefold() not in self.at:
                    found.add(((_UNREADABLE,), taken))
                else:
                    work.append((self.at[target.casefold()], now, opaque, taken))
                if conditional:
                    work.append((index + 1, now, opaque, taken))
                continue
            if _RETURN.match(line):
                if now or opaque:
                    found.add((now, because))
                continue
            work.append((index + 1, now, opaque, because))
        return found


def flags_safe_to_switch_off(script: str | None) -> frozenset[str]:
    """Every symbol of this script whose flag can be written off safely, casefolded.

    A positive list, and deliberately so: a caller writing into a running game
    may act on what this found, never on what it did not find.
    """
    if not script or len(script) > MAX_SCRIPT_CHARS:
        return frozenset()
    # Blank lines carry nothing and are dropped, so that "the line before this
    # jump" and "the line after this test" mean the same thing in both halves of
    # this file. They did not while blanks were kept: a blank between a flag's
    # test and its branch left the branch attributed to no flag at all, which is
    # a flag reported safe because the path that breaks it was not tied to it.
    lines = [line for line in (_without_comment(line) for line in _enable_section(script)) if line.strip()]
    reader = _Script(lines)
    if not reader.at:
        return frozenset()

    # Where each symbol is mentioned, and whether that mention is a test this
    # can follow. A symbol read some other way - moved into a register, added
    # to, used as an address - is one whose value this does not know the reach
    # of, so it is not offered as safe.
    tested: set[str] = set()
    used_otherwise: set[str] = set()
    for index, line in enumerate(lines):
        if _LABEL.match(line) or _DECLARES.match(line) or _DATA.match(line):
            continue
        test = _TEST.match(line)
        if test and test.group(1).casefold() in reader.at:
            following = _JUMP.match(lines[index + 1]) if index + 1 < len(lines) else None
            if following and following.group(1).lower() != "jmp":
                tested.add(test.group(1).casefold())
                continue
        for word in _WORD.findall(line):
            if word.casefold() in reader.at:
                used_otherwise.add(word.casefold())

    refused: set[str] = set()
    for start in reader.at.values():
        for _balance, because in reader.unbalanced_exits(start):
            refused |= because
    return frozenset(tested - used_otherwise - refused)


def bytes_held(script: str | None) -> dict[str, int]:
    """How many bytes this script declares right at each of its symbols, casefolded, fewest first."""
    if not script or len(script) > MAX_SCRIPT_CHARS:
        return {}
    lines = [line for line in (_without_comment(line) for line in _enable_section(script)) if line.strip()]
    held: dict[str, int] = {}
    for line, after in zip(lines, lines[1:]):
        if (found := _LABEL.match(line)) and (holds := _HOLDS.match(after)):
            name = found.group(1).casefold()
            size = len(holds.group(2).split()) * _HOLDS_BYTES[holds.group(1).lower()]
            held[name] = min(size, held.get(name, size))
    return held


# The branches decided on equality alone, and whether being equal takes them.
_EQUAL_JUMPS = {"je": True, "jz": True, "jne": False, "jnz": False}
# The same test as `_TEST` with the spellings Cheat Engine also takes, against
# one digit, which is one number in every base.
_DIGIT_TEST = re.compile(
    r"^\s*cmp\s+(?:(?:byte|word|dword|qword)\s+(?:ptr\s*)?)?\[\s*([A-Za-z_]\w*)\s*\]\s*,\s*"
    r"(?:byte\s+|word\s+|dword\s+)?(?:\(int\))?#?(?:0x)?0*([0-9])\s*$", re.IGNORECASE)
_BLOCK_COMMENT = re.compile(r"\{[^{}]*\}")
_ANONYMOUS = re.compile(r"^\s*@@:\s*$")
_NEXT_ANONYMOUS = re.compile(r"(?<![\w@])@f(?!\w)", re.IGNORECASE)
# A line that says where the lines after it go: a scanned symbol, or an address
# written out with an offset or a module, which no `_LABEL` is.
_PLACED_AT = re.compile(r"^\s*[^\s\[\],@][^\[\],]*:\s*$")
_SCANNED = re.compile(r"^\s*(?:aobscan\w*|define)\s*\(\s*([A-Za-z_]\w*)\s*,", re.IGNORECASE)
_ALLOCATED = re.compile(r"^\s*(?:global)?alloc\w*\s*\(\s*([A-Za-z_]\w*)\s*,", re.IGNORECASE)
# A name for a number too small to be an address is an offset and not memory.
_OFFSET = re.compile(r"^\s*define\s*\(\s*([A-Za-z_]\w*)\s*,\s*(?:0x)?[0-9A-Fa-f]{1,5}\s*\)\s*$", re.IGNORECASE)
_POINTER = re.compile(r"^\s*d[dq]\s+[A-Za-z_]\w*\s*$", re.IGNORECASE)
_NUMBERS = re.compile(r"^\s*d[dq]\b", re.IGNORECASE)
# A number as a script declares it, and how many bytes each of its kind takes.
_HOLDS = re.compile(r"^\s*d([bwdq])\s+(.+)$", re.IGNORECASE)
_HOLDS_BYTES = {"b": 1, "w": 2, "d": 4, "q": 8}
_PADDING = re.compile(r"^\s*(?:nop(?:\s+[0-9A-Fa-f]+)?|db(?:\s+90)+)\s*$", re.IGNORECASE)
_COPIED = re.compile(r"^\s*(?:readmem\s*\(([^(),]+),\s*(\d+)\s*\)|reassemble\s*\([^()]+\))\s*$", re.IGNORECASE)
# A jump to a name, whatever decides it.
_GOES = re.compile(r"^\s*(j(?!e?cxz|rcxz)[a-z]{1,4})\s+(?:short\s+|near\s+|long\s+)?([A-Za-z_]\w*)\s*$", re.IGNORECASE)
# What moves the stack by a known amount, and what puts it back.
_PUSH = re.compile(
    rf"^\s*(?:push(?:(all|fd|fq|f|ad|a)|\s+({_REGISTER}))|sub\s+[er]sp\s*,\s*(\w+))\s*$", re.IGNORECASE)
_POP = re.compile(
    rf"^\s*(?:pop(?:(all|fd|fq|f|ad|a)|\s+({_REGISTER}))|add\s+[er]sp\s*,\s*(\w+))\s*$", re.IGNORECASE)
_INSTRUCTION = re.compile(r"^\s*([a-z][a-z0-9]*)\b\s*(.*)$", re.IGNORECASE)
# The registers a write to replaces whole. Writing `al` or `r8b` leaves the rest.
_WIDE = re.compile(r"^(?:[er](?:[abcd]x|[sd]i|[sb]p)|r\d+d?)$", re.IGNORECASE)
_REGISTERS = re.compile(rf"(?<!\w){_REGISTER}(?!\w)", re.IGNORECASE)
_MEMORY = re.compile(r"^(?:(?:byte|word|dword|qword|tbyte|xmmword|oword)\s+(?:ptr\s*)?)?(?:[c-g]s:)?\[", re.IGNORECASE)
_VECTOR = re.compile(r"^[xy]mm\d+\b", re.IGNORECASE)
_FLOATING = re.compile(r"^(?:st\s*\(?|(?:(?:d|q|t)?(?:word|byte)\s+(?:ptr\s*)?)?\[)", re.IGNORECASE)
_LOADS = frozenset({"mov", "movsx", "movsxd", "movzx", "movd", "movq", "cvtss2si", "cvttss2si", "cvtsd2si", "cvttsd2si", "lea"})
_ARITHMETIC = frozenset({"add", "sub", "and", "or", "xor", "inc", "dec", "neg", "not", "shl", "shr", "sar", "sal"})
_VECTOR_OPS = re.compile(
    r"^(?!(?:mul|div)\b)v?(?:mov|add|sub|mul|div|min|max|sqrt|and|or|xor|cvt|comis|ucomis|unpck|shuf|pxor|pand|por)[a-z0-9]*$", re.IGNORECASE)
_FLOATING_OPS = re.compile(r"^f(?:ld|st|stp|ild|ist|istp|add|sub|subr|mul|div|divr|com|comp|ucom|comi)[a-z]*$", re.IGNORECASE)
# What a conditional jump may be decided by here: the line right before it.
_COMPARES = re.compile(r"^\s*(?:cmp|test|v?u?comis[sd]|fu?comip?)\b", re.IGNORECASE)
_ALL_REGISTERS = frozenset({"a", "b", "c", "d", "si", "di", "sp", "bp", *(str(number) for number in range(8, 16))})


def _words(line: str) -> set[str]:
    return {word.casefold() for word in _WORD.findall(line)}


def _leaves(line: str) -> bool:
    """Whether nothing runs on past this line."""
    return bool(_RETURN.match(line)) or line.strip().lower().startswith("jmp")


def _whole(register: str) -> str:
    """One name for a register at every width: `rax`, `eax`, `ax` and `al` are one."""
    name = register.lower()
    if name[0] == "r" and name[1].isdigit():
        return name[1:].rstrip("dwb")
    if len(name) == 3:
        name = name[1:] if name[0] in "re" else name[:-1]
    return name[0] if name[-1] in "xlh" else name


def _place(text: str) -> str:
    """An address as it is written, without what does not change it."""
    return re.sub(r"\s", "", text).casefold()


def _held(moved: re.Match[str]) -> frozenset[str]:
    """The registers one push keeps, or one pop puts back."""
    if moved.group(2):
        return frozenset({_whole(moved.group(2))})
    return _ALL_REGISTERS - {"sp"} if (moved.group(1) or "").lower().startswith("a") else frozenset()


def _effect(line: str) -> tuple[frozenset[str], frozenset[str]]:
    """The registers this line reads and writes, which is all of them where that is not known."""
    nothing: frozenset[str] = frozenset()
    if _LABEL.match(line) or _GOES.match(line) or _PADDING.match(line):
        return nothing, nothing
    if moved := _PUSH.match(line):
        return _held(moved), nothing
    if moved := _POP.match(line):
        return nothing, _held(moved)
    found = _INSTRUCTION.match(line)
    if not found or _DATA.match(line):
        return _ALL_REGISTERS, _ALL_REGISTERS
    mnemonic, operands = found.group(1).lower(), found.group(2).strip()
    named = frozenset(_whole(one.group(0)) for one in _REGISTERS.finditer(operands))
    first, _, rest = operands.partition(",")
    first = first.strip()
    if mnemonic in ("cmp", "test"):
        return named, nothing
    if _VECTOR_OPS.match(mnemonic) and (_MEMORY.match(first) or _VECTOR.match(first)):
        return named, nothing
    if _FLOATING_OPS.match(mnemonic) and (not operands or _FLOATING.match(first)):
        return named, nothing
    if _MEMORY.match(first) and (mnemonic == "mov" or mnemonic in _ARITHMETIC):
        return named, nothing
    if re.fullmatch(_REGISTER, first, re.IGNORECASE):
        into = frozenset({_whole(first)})
        kept = nothing if _WIDE.match(first) else into
        if mnemonic == "xor" and rest.strip().lower() == first.lower():
            return kept, into
        if mnemonic in _ARITHMETIC:
            return named, into
        if mnemonic in _LOADS:
            return frozenset(_whole(one.group(0)) for one in _REGISTERS.finditer(rest)) | kept, into
    return _ALL_REGISTERS, _ALL_REGISTERS


class _Hook:
    """One hook read whole: from the jump over the game's code to the jump back."""

    def __init__(
        self, start: int, end: int, spans: list[tuple[int, int]], kept: dict[int, frozenset[str]], patched: tuple[str, int],
    ) -> None:
        self.start = start
        self.end = end
        # Every jump inside it and the line it goes to, which is `end` for one
        # that goes back to the game.
        self.spans = spans
        # At each line, the registers whose value from the game is on the stack.
        self.kept = kept
        # Where the jump is written, and how many bytes it and its padding take.
        self.patched = patched

    def copies_what_it_replaced(self, line: str) -> bool:
        """Whether this line is every byte the jump was written over, copied."""
        found = _COPIED.match(line)
        return bool(found and found.group(1) and _place(found.group(1)) == self.patched[0] and int(found.group(2)) >= self.patched[1])

    def always_runs(self, index: int, inside: range | None = None) -> bool:
        """Whether no jump passes this line over, or none of those on these lines does."""
        return not any(jump < index < target for jump, target in self.spans if inside is None or jump in inside)


class _Hooks:
    """The hooks of one script whose every line can be accounted for."""

    def __init__(self, script: str) -> None:
        anonymous = 0
        self.lines: list[str] = []
        for line in _enable_section(_BLOCK_COMMENT.sub("", script)):
            line = _without_comment(line).strip()
            if not line:
                continue
            if _ANONYMOUS.match(line):
                anonymous += 1
                line = f"anonymous__{anonymous}:"
            self.lines.append(_NEXT_ANONYMOUS.sub(f"anonymous__{anonymous + 1}", line))
        lines = self.lines
        self.names = [found.group(1).casefold() if (found := _LABEL.match(line)) else None for line in lines]
        self.at = {name: index for index, name in enumerate(self.names) if name is not None}
        self.repeated = {name for name, count in Counter(self.names).items() if name is not None and count > 1}
        self.scanned = {found.group(1).casefold() for line in lines if (found := _SCANNED.match(line)) and not _OFFSET.match(line)}
        self.allocated = {found.group(1).casefold() for line in lines if (found := _ALLOCATED.match(line))}
        self.own_names = self.at.keys() | self.scanned | self.allocated
        self.mentions: dict[str, list[int]] = {}
        self.jumps: dict[str, list[int]] = {}
        for index, line in enumerate(lines):
            for word in _words(line):
                self.mentions.setdefault(word, []).append(index)
            if found := _GOES.match(line):
                self.jumps.setdefault(found.group(2).casefold(), []).append(index)
        # Whether anything goes where a number in the table's memory says.
        self.indirect = any(
            "[" in line and _words(line) & self.own_names
            for line in lines if _ANY_JUMP.match(line) or _CALL.match(line))

    def all(self) -> list[_Hook]:
        sites = [index for index, line in enumerate(self.lines)
                 if (found := _GOES.match(line)) and _leaves(line) and found.group(2).casefold() in self.at]
        found = []
        for site in sites[:MAX_HOOKS]:
            patch = self._patch(site)
            hook = self._read(site, *patch) if patch else None
            if hook:
                found.append(hook)
        return found

    def _patch(self, site: int) -> tuple[set[str], tuple[str, int]] | None:
        """The labels after this jump, and what it covers, where it is written over the game's own code."""
        lines, names = self.lines, self.names
        head, placed = site - 1, False
        while head >= 0 and not placed and (names[head] is not None or _PLACED_AT.match(lines[head])):
            if names[head] in self.jumps or names[head] in self.allocated:
                return None
            placed = names[head] is None or names[head] in self.scanned
            head -= 1
        if not placed:
            return None
        place = _place(lines[head + 1].rstrip(": "))
        after, covered = site + 1, 5
        while after < len(lines) and _PADDING.match(lines[after]):
            kind, *counts = lines[after].split()
            covered += len(counts) if kind.lower() == "db" else int(counts[0], 16) if counts else 1
            after += 1
        back: set[str] = set()
        while after < len(lines) and (name := names[after]) is not None and name not in self.scanned | self.allocated:
            back.add(name)
            after += 1
        back -= self.repeated
        return (back, (place, covered)) if back else None

    def _unreached(self, name: str) -> bool:
        """Whether nothing in the script goes to this label or takes its address."""
        return all(
            self.names[index] == name or _DECLARES.match(self.lines[index])
            or (_POINTER.match(self.lines[index]) and not self.indirect)
            for index in self.mentions[name])

    def _ended(self, index: int) -> bool:
        """Whether what stands before this line ends there rather than running on into it."""
        for before in range(index - 1, max(-1, index - MAX_HOOK_LINES), -1):
            line, name = self.lines[before], self.names[before]
            if _leaves(line) or _NUMBERS.match(line):
                return True
            if name is not None:
                if not self._unreached(name):
                    return False
                if name in self.allocated:
                    return True
            elif not (_PADDING.match(line) or _COPIED.match(line) or _DATA.match(line)):
                return False
        return False

    def _decided_here(self, index: int) -> bool:
        """Whether what this conditional jump asks was worked out right before it, on its own path."""
        for before in range(index - 1, max(-1, index - MAX_HOOK_LINES), -1):
            line = self.lines[before]
            if _COMPARES.match(line):
                return True
            found = _INSTRUCTION.match(line)
            if self.names[before] is not None or _leaves(line) or not found:
                return False
            if not (_GOES.match(line) or found.group(1).lower() in _LOADS or re.match(r"v?mov", line.strip(), re.IGNORECASE)):
                return found.group(1).lower() in _ARITHMETIC and _effect(line)[1] != _ALL_REGISTERS
        return False

    def _read(self, site: int, back: set[str], patched: tuple[str, int]) -> _Hook | None:
        lines, names = self.lines, self.names
        found = _GOES.match(lines[site])
        entry = found.group(2).casefold() if found else ""
        if entry in self.repeated:
            return None
        start = top = self.at[entry]
        while start + 1 < len(lines) and names[start + 1] is not None:
            start += 1
        while names[top] not in self.allocated and top > 0 and names[top - 1] is not None:
            top -= 1
        group = [name for name in names[top:start + 1] if name is not None]
        # One way in, and no other mention of where it starts. A pointer that
        # starts out as that address is not one, unless something jumps through
        # a pointer.
        if self.repeated.intersection(group) or any(
                index != site and names[index] not in group and not _DECLARES.match(lines[index])
                and (self.indirect or not _POINTER.match(lines[index]))
                for name in group for index in self.mentions[name]):
            return None
        if names[top] not in self.allocated and not self._ended(top):
            return None
        spans: list[tuple[int, int]] = []
        leaving: list[int] = []
        kept: dict[int, frozenset[str]] = {}
        # What is on the stack here, as each push wrote it and the registers it
        # kept the game's value of, or `None` where no path arrives.
        stack: tuple[tuple[str, frozenset[str]], ...] | None = ()
        arriving: dict[int, tuple[tuple[str, frozenset[str]], ...]] = {}
        changed: frozenset[str] = frozenset()
        for index in range(start + 1, min(len(lines), start + MAX_HOOK_LINES)):
            line = lines[index]
            if (name := names[index]) is not None:
                # Placed somewhere else, or reached from somewhere else.
                if name in self.scanned | self.allocated | self.repeated or any(
                        not (start < one < index) and names[one] != name and not _DECLARES.match(lines[one])
                        for one in self.mentions[name]):
                    return None
                if index in arriving:
                    if stack is not None and stack != arriving[index]:
                        return None
                    stack = arriving[index]
                continue
            if stack is None:
                return None
            kept[index] = frozenset().union(*(registers for _wrote, registers in stack))
            if found := _GOES.match(line):
                always = found.group(1).lower() == "jmp"
                if not always and not self._decided_here(index):
                    return None
                if (into := found.group(2).casefold()) in back:
                    if stack:
                        return None
                    if always and not any(target > index for _jump, target in spans):
                        spans.extend((jump, index) for jump in leaving)
                        return _Hook(start, index, spans, kept, patched)
                    leaving.append(index)
                else:
                    target = self.at.get(into)
                    if target is None or target <= index or arriving.setdefault(target, stack) != stack:
                        return None
                    spans.append((index, target))
                stack = None if always else stack
                continue
            if _leaves(line) or _ANY_JUMP.match(line):
                return None
            if found := _PUSH.match(line):
                stack += (((found.group(1) or found.group(2) or found.group(3)).lower(), _held(found) - changed),)
            elif found := _POP.match(line):
                if not stack or stack[-1][0] != (found.group(1) or found.group(2) or found.group(3)).lower():
                    return None
                stack = stack[:-1]
            changed |= _effect(line)[1]
        return None


def flags_that_skip_to_the_games_code(script: str | None, off_keys: dict[str, tuple[int, int]]) -> frozenset[str]:
    """The flags of this script, casefolded, whose off side is the hook without its cheat.

    `off_keys` is what each symbol is written for off, and how many bytes that
    write takes: more than the script declared there would reach what stands
    next to it. The question is what is
    different for the game when the cheat's lines are left out, so it is asked
    of hooks read whole: one way in, the jump the script writes over the game's
    own code, every line from there accounted for, the stack put back, and the
    one way out to the line after that jump. A flag is named when, at every
    test of it, all of this was read:

    - off is the side that jumps, forwards, to a label the side that is on
      reaches too, so what runs from there runs with the cheat on as well;
    - no register the cheat's lines write is one the hook had already changed
      and not saved. That would be the cheat putting something back, and
      leaving it out is what handed a real game a broken pointer;
    - nor is one read after them or left for the game, unless the hook runs a
      copy of the very bytes it replaced. Otherwise what wrote it may have been
      the game's own instruction, kept only on the side that is on;
    - nothing the cheat's lines keep in the table's own memory is used anywhere
      but in a comparison. A pointer only they capture is one that another hook
      would follow before it was ever set;
    - something of the hook always runs, whatever is skipped, because the
      game's own instruction has to be there.

    What it does not read is the processor's own flags. Comparing the cheat's
    flag replaces them with the cheat on as well as off, so a hook whose game
    needs them back saves them itself. A floating-point register is a number
    and not an address, as everywhere in this file.

    Like everything here it answers in one direction: a flag not named was not
    proven, which says nothing about the table.
    """
    if not script or not off_keys or len(script) > MAX_SCRIPT_CHARS or "{$" in script:
        return frozenset()
    read = _Hooks(script)
    lines, names = read.lines, read.names
    if len(read.at) > MAX_LABELS or sum(len(read.mentions.get(symbol, ())) for symbol in off_keys) > MAX_FLAG_TESTS:
        return frozenset()
    hooks = read.all()

    def skips(test: int, off: int) -> bool:
        flag, jump = _DIGIT_TEST.match(lines[test]), _GOES.match(lines[test + 1]) if test + 1 < len(lines) else None
        hook = next((one for one in hooks if one.start < test < one.end), None)
        if flag is None or jump is None or hook is None or jump.group(1).lower() not in _EQUAL_JUMPS:
            return False
        if (int(flag.group(2)) == off) is not _EQUAL_JUMPS[jump.group(1).lower()]:
            return False
        target = next(target for at, target in hook.spans if at == test + 1)
        cheat = range(test + 2, target)
        if not cheat or (_leaves(lines[target - 1]) and not any(at in cheat and to == target for at, to in hook.spans)):
            return False
        touched: frozenset[str] = frozenset()
        put_back: list[frozenset[str]] = []
        for index in cheat:
            if moved := _PUSH.match(lines[index]):
                put_back.append(_held(moved) - touched)
            elif _POP.match(lines[index]):
                if not put_back:
                    return False
                same = put_back.pop()
                touched = touched - same if hook.always_runs(index, cheat) else touched
            else:
                touched |= _effect(lines[index])[1]
            for name in _words(lines[index]) & read.own_names:
                if names[index] is None and not any(kind.match(lines[index]) for kind in (_GOES, _COMPARES)) \
                        and not _reads_only(lines[index], name) and not _compared_elsewhere(read, name, cheat):
                    return False
        before = frozenset().union(*(_effect(lines[index])[1] for index in range(hook.start + 1, test)))
        if "sp" in touched or put_back or touched & (before - hook.kept[test]):
            return False
        whole = False
        for index in range(target, hook.end):
            if hook.copies_what_it_replaced(lines[index]):
                # The game's own instructions, reading what the game left them.
                whole = whole or hook.always_runs(index)
                continue
            reads, writes = _effect(lines[index])
            if reads & touched:
                return False
            if hook.always_runs(index):
                touched -= writes
        if touched and not whole:
            return False
        return any(
            names[index] is None and hook.always_runs(index) and _is_the_games(read, index, hook, index > test)
            for index in range(hook.start + 1, hook.end))

    answer = set()
    for symbol, (off, width) in off_keys.items():
        if symbol not in read.at or symbol in read.repeated or read.at[symbol] + 1 >= len(lines):
            continue
        holds = _HOLDS.match(lines[read.at[symbol] + 1])
        if holds is None or len(holds.group(2).split()) * _HOLDS_BYTES[holds.group(1).lower()] < width:
            continue
        uses = [index for index in read.mentions[symbol] if index != read.at[symbol] and not _DECLARES.match(lines[index])]
        if uses and all(
                (found := _DIGIT_TEST.match(lines[index])) and found.group(1).casefold() == symbol and skips(index, off)
                for index in uses):
            answer.add(symbol)
    return frozenset(answer)


class Gates:
    """One script's lines, and which side of a test of its own number is the cheat.

    Knowing that a number is only ever asked about as 0 or 1 does not say which
    of them is on. `cmp [flag],1` and `je` past the cheat switches it on with 0,
    and everything that writes this number by itself would then switch on what
    it was meant to switch off. What tells the sides apart is the game's own
    code, which the hook has to run whichever way the number goes.

    `lines` is the whole script without its comments and blank lines, its
    `[DISABLE]` included, because the bytes written back there are what tells a
    copy of the game's code from a cheat spelled out in bytes.
    """

    def __init__(self, lines: list[str]) -> None:
        self.lines = lines
        self.places: dict[str, list[int]] = {}
        for at, line in enumerate(lines):
            if found := _LABEL.match(line):
                self.places.setdefault(found.group(1).casefold(), []).append(at)
            elif _ANONYMOUS.match(line):
                self.places.setdefault("@f", []).append(at)
        self.own = self.places.keys() | {found.group(1).casefold() for line in lines if (found := _ALLOCATED.match(line))}
        disabled = next((at for at, line in enumerate(lines) if line.upper() == "[DISABLE]"), len(lines))
        self.restored = "|".join(found for line in lines[disabled:] if (found := self._bytes(line)))
        self.copies: dict[int, bool] = {}
        self.judged: dict[tuple[int, bool], bool] = {}

    def cheat_side(self, test: int, number: str) -> str | None:
        """`0` or `1`, whichever runs the cheat at this test against `number`, or `None` where neither is proven.

        The lines the jump passes over are extra where the rest runs after them
        as well, and then the side that falls into them is the cheat: the game's
        own code has to be read outside them. Where those lines are the only
        ones holding a copy of it, the side that leaves it out is the cheat
        instead. Where the two sides never meet, it is the side with no copy.
        """
        lines = self.lines
        jump = lines[test + 1].split() if test + 1 < len(lines) else []
        target = self._target(test + 1)
        if (not jump or jump[0].lower() not in _EQUAL_JUMPS or target is None
                or not test + 2 < target < test + MAX_HOOK_LINES):
            return None
        end = next((at for at in range(target, min(len(lines), target + MAX_HOOK_LINES))
                    if _leaves(lines[at]) or lines[at].startswith("[")), None)
        if end is None or not _leaves(lines[end]):
            return None
        jumps = number if _EQUAL_JUMPS[jump[0].lower()] else "10"[int(number)]
        falls = "10"[int(jumps)]
        passed, rest, before = range(test + 2, target), range(target, end), range(self._start(test), test)
        copied, copied_after, copied_before = (any(map(self._is_a_copy, part)) for part in (passed, rest, before))
        if any(_leaves(lines[at]) for at in passed):
            if not _leaves(lines[target - 1]) or copied == copied_after or copied_before:
                return None
            into = self._target(target - 1)
            # Meeting again further down is neither of the two shapes.
            return None if into is not None and into < end else falls if copied_after else jumps
        if copied:
            return None if copied_after or copied_before else jumps
        # How far the jumps so far go. A line one of them goes past is run for
        # a reason of its own, such as another cheat, and a jump this cannot
        # follow may go past any.
        reached = 0
        for at in range(before.start, end):
            if at >= reached and (at in before or at in rest) and self._is_the_games(at, at > test):
                return falls
            if _ANY_JUMP.match(lines[at]):
                into = self._target(at)
                reached = max(reached, end if into is None else into)
        return None

    def _target(self, jump: int) -> int | None:
        """The line a jump goes to, forwards and in these lines, or `None`."""
        if jump >= len(self.lines):
            return None
        places = self.places.get(self.lines[jump].split()[-1].casefold(), [])
        found = bisect_right(places, jump)
        return places[found] if found < len(places) else None

    def _start(self, test: int) -> int:
        """Where the lines that run into this test begin."""
        at = test
        while at > 0 and test - at < MAX_HOOK_LINES:
            line = self.lines[at - 1]
            if _leaves(line) or line.startswith("[") or (
                    not self._is_a_copy(at - 1) and (_HOLDS.match(line) or re.match(r"\w+\s*\(", line))):
                break
            at -= 1
        return at

    def _is_a_copy(self, at: int) -> bool:
        """Whether this line is the game's own code written out again.

        Copied by a command that names where from, or as bytes the script puts
        back when it is switched off. Any other bytes may be the cheat's.
        """
        if at not in self.copies:
            written = self._bytes(self.lines[at])
            self.copies[at] = bool(_COPIED.match(self.lines[at])) or bool(written) and written in self.restored
        return self.copies[at]

    @staticmethod
    def _bytes(line: str) -> str:
        """The bytes a `db` line writes, spelled one way, or nothing for one byte or for anything else."""
        found = _HOLDS.match(line)
        if not found or found.group(1).lower() != "b" or _PADDING.match(line):
            return ""
        written = [one.upper().zfill(2) for one in found.group(2).split()]
        return " ".join(written) + " " if len(written) > 1 and all(re.fullmatch(r"[0-9A-F]{2}", one) for one in written) else ""

    def _is_the_games(self, at: int, after: bool) -> bool:
        """Whether this line does something neither the cheat nor the hook has a use for.

        Before the test a register is loaded for the test as readily as for the
        game, so there a load is not one.
        """
        if (at, after) not in self.judged:
            self.judged[at, after] = self._judge(at, after)
        return self.judged[at, after]

    def _judge(self, at: int, after: bool) -> bool:
        line = self.lines[at]
        if self._is_a_copy(at):
            return True
        if (_LABEL.match(line) or _ANONYMOUS.match(line) or _DATA.match(line) or _ANY_JUMP.match(line)
                or any(kind.match(line) for kind in (_PUSH, _POP, _PADDING)) or _words(line) & self.own):
            return False
        if _COMPARES.match(line):
            # What the game compares for itself is left for the code the hook
            # goes back to; a jump decided here is the hook's own question.
            return _leaves(self.lines[at + 1]) or not _ANY_JUMP.match(self.lines[at + 1])
        return after or not _effect(line)[1]


def _is_the_games(read: _Hooks, index: int, hook: _Hook, after: bool) -> bool:
    """Whether this line does something the hook itself has no use for.

    Before the flag is tested a register is loaded for the test or the cheat as
    readily as for the game, so there a load is not one.
    """
    line = read.lines[index]
    if _COPIED.match(line) or _DATA.match(line):
        return True
    if any(kind.match(line) for kind in (_GOES, _PUSH, _POP, _PADDING)) or _words(line) & read.own_names:
        return False
    if _COMPARES.match(line):
        return not _GOES.match(read.lines[index + 1])
    writes = _effect(line)[1]
    return not writes or (after and not writes <= hook.kept[index])


def _reads_only(line: str, name: str) -> bool:
    """Whether this line takes the number at this name and leaves it as it is."""
    found = _INSTRUCTION.match(line)
    if not found or _CALL.match(line):
        return False
    first, comma, rest = found.group(2).partition(",")
    mnemonic = found.group(1).lower()
    return bool(
        (comma and name not in _words(first) and name in _words(rest) and "[" in rest
         and (mnemonic in _LOADS - {"lea"} or mnemonic in _ARITHMETIC or _VECTOR_OPS.match(mnemonic)))
        or (not comma and re.match(r"f(?:ld|ild|add|sub|mul|div|com)", mnemonic)))


def _compared_elsewhere(read: _Hooks, name: str, cheat: range) -> bool:
    """Whether everything outside these lines that names this only compares it."""
    return name in read.at and all(
        index in cheat or read.names[index] == name or _DECLARES.match(read.lines[index]) or _COMPARES.match(read.lines[index])
        for index in read.mentions[name])
