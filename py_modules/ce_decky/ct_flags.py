"""Which of a table's numbers can only ever mean off and on, read from its own code.

A table's script often gates a cheat behind a number it allocates itself and
offers that number as an ordinary record, with no list to say what it takes.
The panel then drew a box to type `0` or `1` into, and switching the record off
only released it: the `1` stayed, and the cheat went on running.

The record's name cannot settle this. Over the sampled corpus a counter carries
the same `b` prefix the flags do, and hotkeys that write 0 and 1 belong to a
counter and a speed as readily as to a flag. The code can: where every mention
of the symbol, in every script of the table, is a comparison with 0 or 1 decided
on equality alone, no other value can do anything those two do not.

That leaves which of the two is on, and the name cannot settle it either. It is
read from the same tests: 1 is on where, at every one of them, 1 is the side
that runs the cheat beside the game's own code (`Gates.cheat_side`). A number
that switches a cheat off at 1, or whose sides could not be told apart at any
one test, stays a number: the panel and Auto-load write a switch by themselves,
and this one they would write the wrong way round.

**It answers in one direction only.** A symbol this names is a flag. One it
does not name was either a real number or written in a way this cannot follow,
and stays the field it was: a load may carry the value on to be multiplied, a
write by the script itself makes a one-shot button of it, an ordered branch
makes a threshold, and Lua may do anything.
"""
from __future__ import annotations

import re
from typing import Iterable

from .ct_hooks import MAX_FLAG_TESTS, Gates

# A script longer than this is not read, and then nothing about the table is:
# a mention this did not look at is one it cannot call a comparison.
MAX_SCRIPT_CHARS = 2_000_000

_WORD = re.compile(r"[A-Za-z_]\w*")
_DECLARES = re.compile(
    r"^(?:alloc|globalalloc|label|registersymbol|unregistersymbol|dealloc)\s*\([^()]*\)$", re.IGNORECASE)
_PLACEMENT = re.compile(r"^([A-Za-z_]\w*)\s*:\s*(.*)$")
_DATA = re.compile(r"^d([bwdq])\s+(.+)$", re.IGNORECASE)
_DATA_BYTES = {"b": 1, "w": 2, "d": 4, "q": 8}
_TEST = re.compile(
    r"^cmp\s+(?:(?:byte|word|dword|qword)\s+(?:ptr\s*)?)?\[\s*([A-Za-z_]\w*)\s*\]\s*,\s*"
    r"(?:(?:byte|word|dword|qword)\s+)?(\S+)$", re.IGNORECASE)
_EQUALITY_BRANCH = re.compile(r"^j(?:e|ne|z|nz)\s+\S", re.IGNORECASE)
_BLOCK_COMMENT = re.compile(r"\{(?!\$)[^{}]*\}")
_ZERO_OR_ONE = re.compile(r"^(?:\(int\))?[#$]?(?:0x)?0*([01])$|^(?:\(int\))?[#$]?(?:0x)?(0)+$", re.IGNORECASE)


def zero_or_one(text: str | None) -> str | None:
    """`0` or `1` where that is the number this text writes, whatever its spelling."""
    if text is None:
        return None
    found = _ZERO_OR_ONE.match(text.strip())
    if found is None:
        return None
    return found.group(1) or "0"


def _lines(script: str) -> list[str]:
    # A brace in Lua is a table rather than a comment, and cutting one out would
    # hide the mention inside it. A script that switches to Lua anywhere keeps
    # its braces, and a commented mention in it refuses the symbol instead.
    if "{$lua" not in script.casefold():
        script = _BLOCK_COMMENT.sub("", script)
    return [line for raw in script.splitlines() if (line := raw.split("//", 1)[0].strip())]


def two_valued_flags(
    scripts: Iterable[str], lua: Iterable[str], candidates: dict[str, int],
) -> frozenset[str]:
    """The candidates, casefolded, that no code of this table can tell apart beyond 0 for off and 1 for on.

    `candidates` is each symbol a record stands at, casefolded, with how many
    bytes that record reads and writes: a record wider than the number the
    script declares reads its neighbour as well, so it is not that flag.
    """
    if not candidates:
        return frozenset()
    tested: set[str] = set()
    placed: set[str] = set()
    refused: set[str] = set()
    tests = 0
    for text in lua:
        refused.update(word.casefold() for word in _WORD.findall(text))
    for script in scripts:
        if len(script) > MAX_SCRIPT_CHARS:
            return frozenset()
        lines = _lines(script)
        gates: Gates | None = None
        for index, line in enumerate(lines):
            named = {word.casefold() for word in _WORD.findall(line)} & candidates.keys()
            if not named or _DECLARES.match(line):
                continue
            following = lines[index + 1] if index + 1 < len(lines) else ""
            placement = _PLACEMENT.match(line)
            if placement:
                symbol = placement.group(1).casefold()
                # What else the line names is a use of it, such as a pointer.
                refused |= named - {symbol}
                data = _DATA.match(placement.group(2) or following)
                values = data.group(2).split() if data else []
                if (data is None or zero_or_one(values[0]) is None
                        or len(values) * _DATA_BYTES[data.group(1).lower()] < candidates.get(symbol, 0)):
                    refused.add(symbol)
                placed.add(symbol)
                continue
            test = _TEST.match(line)
            number = zero_or_one(test.group(2)) if test else None
            if test and number is not None and _EQUALITY_BRANCH.match(following):
                tests += 1
                gates = gates or Gates(lines)
                if tests > MAX_FLAG_TESTS or gates.cheat_side(index, number) != "1":
                    refused.add(test.group(1).casefold())
                tested.add(test.group(1).casefold())
                continue
            refused |= named
    return frozenset((tested & placed & candidates.keys()) - refused)
