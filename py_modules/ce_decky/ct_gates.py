"""Which side of a test of a table's own number runs the cheat.

Knowing that a number is only ever asked about as 0 or 1 does not say which of
them is on. `cmp [flag],1` and `je` past the cheat switches it on with 0, and
everything that writes this number by itself would then switch on what it was
meant to switch off.

Nor does it help that something is skipped. The lines a jump passes over are
the cheat in one table and the game's own `sub [rcx],eax` in the next, where
passing over them is what makes the player invulnerable, and in the script the
two look alike. What tells them apart is the code the hook was written over.
The script puts it back when it is switched off, so its bytes are there to be
read, and the side that is off is the one that runs exactly that code: every
instruction of it, in order, and nothing else that could change anything.

**It answers in one direction only.** Where neither side could be read as the
game's own code, or both could, no side is named and the number stays a number.
"""
from __future__ import annotations

import re
from bisect import bisect_right
from typing import NamedTuple

from .ct_encode import encodings
from .ct_hooks import (
    _ALL_REGISTERS, _ALLOCATED, _ANONYMOUS, _ANY_JUMP, _ARITHMETIC, _COMPARES, _COPIED, _DECLARES, _EQUAL_JUMPS, _GOES, _HOLDS,
    _INSTRUCTION, _LABEL, _LOADS, _PADDING, _PLACED_AT, _POP, _PUSH, _REGISTERS, _SCANNED, MAX_HOOK_LINES, _effect, _held, _leaves,
    _place, _words,
)

_DEFINED = re.compile(r"^\s*define\s*\(\s*([A-Za-z_]\w*)\s*,\s*([^()]+?)\s*\)\s*$", re.IGNORECASE)
_JUMPS_TO = re.compile(r"^\s*j[a-z]+\s+(?:(?:short|near|long|far)\s+)?", re.IGNORECASE)


class _Replaced(NamedTuple):
    """The game's own code one jump was written over."""

    # Every name the script gives the place.
    places: frozenset[str]
    # How much of it the jump and its padding cover, and what was there where
    # the script puts it back.
    length: int
    code: bytes | None
    # The labels right behind it, which the hook goes back to.
    back: frozenset[str]


class Gates:
    """One script's lines, its `[DISABLE]` included, without comments and blank lines."""

    def __init__(self, lines: list[str]) -> None:
        self.lines = lines
        self.places: dict[str, list[int]] = {}
        for at, line in enumerate(lines):
            if found := _LABEL.match(line):
                self.places.setdefault(found.group(1).casefold(), []).append(at)
            elif _ANONYMOUS.match(line):
                self.places.setdefault("@f", []).append(at)
        self.disabled = next((at for at, line in enumerate(lines) if line.upper() == "[DISABLE]"), len(lines))
        self.scanned = {found.group(1).casefold() for line in lines if (found := _SCANNED.match(line))}
        self.allocated = {found.group(1).casefold() for line in lines if (found := _ALLOCATED.match(line))}
        self.declared = {name for line in lines if _DECLARES.match(line) for name in _words(line)}
        self.defined = {found.group(1).casefold(): found.group(2) for line in lines if (found := _DEFINED.match(line))}
        self.entries = self._entries(self._restored())
        # The names of the table's own memory, which is every one the script
        # gives a place except those it gives the game's code.
        self.named = self.places.keys() | self.allocated
        self.own = self.named - self.scanned - {
            name for replaced in self.entries.values() for name in replaced.places | replaced.back}

    def _restored(self) -> dict[str, bytes | None]:
        """What the script writes back at each place, or `None` where it writes two different things there."""
        restored: dict[str, bytes | None] = {}
        at = self.disabled + 1
        while at < len(self.lines):
            first, written = at, b""
            while at < len(self.lines) and (one := self._bytes(self.lines[at])) is not None:
                written += one
                at += 1
            for place in self._names_of(first) if written else ():
                restored[place] = written if restored.get(place, written) == written else None
            at += not written
        return restored

    def _names_of(self, at: int) -> frozenset[str]:
        """What the script calls the place this line is written at.

        A line that names an address starts a place, and the labels declared
        for it that follow are more names of the same one. What stands above
        that line is the end of whatever was written before.
        """
        names = set()
        while at > 0 and _PLACED_AT.match(self.lines[at - 1]):
            at -= 1
            name = _place(self.lines[at].rstrip(": "))
            names.add(name)
            if name not in self.declared:
                break
        return frozenset(names)

    def _bytes(self, line: str) -> bytes | None:
        """The bytes a `db` line writes, or `None` for anything else."""
        found = _HOLDS.match(line)
        if not found or found.group(1).lower() != "b":
            return None
        written = " ".join(self.defined.get(word.casefold(), word) for word in found.group(2).replace(",", " ").split()).split()
        if not all(re.fullmatch(r"[0-9A-Fa-f]{1,2}", one) for one in written):
            return None
        return bytes(int(one, 16) for one in written)

    def _entries(self, restored: dict[str, bytes | None]) -> dict[int, _Replaced]:
        """Each line a hook begins at, with the code of the game its one jump replaced."""
        sites: dict[str, list[int]] = {}
        for at, line in enumerate(self.lines[:self.disabled]):
            if found := _GOES.match(line):
                sites.setdefault(found.group(2).casefold(), []).append(at)
        entries: dict[int, _Replaced] = {}
        for name, jumps in sites.items():
            at = self.places.get(name, [])
            if len(jumps) != 1 or len(at) != 1 or not _leaves(self.lines[jumps[0]]):
                continue
            places = self._names_of(jumps[0])
            if not places or places & self.allocated:
                continue
            after, length = jumps[0] + 1, 5
            while after < len(self.lines) and _PADDING.match(self.lines[after]):
                kind, *counts = self.lines[after].split()
                length += len(counts) if kind.lower() == "db" else int(counts[0], 16) if counts else 1
                after += 1
            back = set()
            while after < len(self.lines) and (found := _LABEL.match(self.lines[after])):
                if found.group(1).casefold() in self.scanned | self.allocated:
                    break
                back.add(found.group(1).casefold())
                after += 1
            written = {restored[place] for place in places if place in restored}
            code = next(iter(written)) if len(written) == 1 else None
            if not written or code is not None and len(code) == length:
                entries[at[0]] = _Replaced(places, length, code, frozenset(back))
        return entries

    def cheat_side(self, test: int, number: str) -> str | None:
        """`0` or `1`, whichever runs the cheat at this test against `number`, or `None` where neither is proven."""
        jump, target = self.lines[test + 1].split() if test + 1 < len(self.lines) else [], self._target(test + 1)
        entry = next((at for at in range(test, max(-1, test - MAX_HOOK_LINES), -1) if at in self.entries), None)
        if (not jump or jump[0].lower() not in _EQUAL_JUMPS or entry is None or target is None
                or not test + 2 < target < test + MAX_HOOK_LINES):
            return None
        jumps = number if _EQUAL_JUMPS[jump[0].lower()] else "10"[int(number)]
        taken, fallen = (_Walk(self, self.entries[entry], test, resume, target).from_(entry + 1) for resume in (target, test + 2))
        if taken == fallen:
            return None
        return "10"[int(jumps)] if taken else jumps

    def _target(self, jump: int) -> int | None:
        """The line a jump goes to, forwards and in these lines, or `None`."""
        if jump >= len(self.lines):
            return None
        places = self.places.get(self.lines[jump].split()[-1].casefold(), [])
        found = bisect_right(places, jump)
        return places[found] if found < len(places) else None


class _Walk:
    """One way through a hook, and whether it is the replaced code and nothing besides.

    Besides the game's own instructions a hook may use a register, as long as
    the game has its own value back before it needs it, keep notes in the
    table's own memory and ask questions. A line some other question may pass
    over belongs to whatever asked it, which is another cheat, and is left out
    of account. Everything else changes the game, and then this way through it
    is not the game's own.
    """

    def __init__(self, gates: Gates, replaced: _Replaced, test: int, resume: int, joined: int) -> None:
        self.gates = gates
        self.lines = gates.lines
        self.replaced = replaced
        self.test = test
        self.resume = resume
        self.cheat = range(test + 2, joined)
        # How much of the replaced code has run.
        self.run = 0
        # The registers that hold something of the hook's now.
        self.used: frozenset[str] = frozenset()
        # What is on the stack: how it was written, the registers it keeps, and
        # which of those held something of the hook's already.
        self.saved: list[tuple[str, frozenset[str], frozenset[str]]] = []

    def from_(self, at: int) -> bool:
        """Whether the way from this line is the game's own code, whole and in order, and back to the game."""
        lines, test = self.lines, self.test
        stop = min(len(lines), at + 3 * MAX_HOOK_LINES)
        # Lines before this one are run only where the questions so far say so.
        reached = 0
        # Whether the test is itself asked only where another question says so,
        # which makes the lines up to it that question's as well.
        inside = False
        others: set[str | None] = set()
        asked = _Asked(self)
        while at < stop:
            if at == test:
                kept = frozenset().union(*(registers - stale for _, registers, stale in self.saved))
                # What another cheat wrote and these lines write again may be
                # the game's own value put back.
                if others & {one for index in self.cheat if (one := _into(lines[index])) is not None} - kept:
                    return False
                at, reached = self.resume, 0
                continue
            line, after = lines[at], at > test
            if _leaves(line):
                if at < reached:
                    return False
                if back := self._leads_back(line):
                    return self.run == back >= self.replaced.length and not self.saved and not self.used
                into = self.gates._target(at)
                if into is None:
                    return False
                at = into
                continue
            if _ANY_JUMP.match(line):
                into = stop if self._leads_back(line) else self.gates._target(at)
                if into is None or not _COMPARES.match(lines[at - 1]) or (after and asked.about(lines[at - 1])):
                    return False
                if after or into <= test:
                    reached = max(reached, into)
                else:
                    inside = True
                if after:
                    asked.jumps(into)
            elif at < reached and at not in self.cheat:
                others.add(_into(line))
            elif not self._allows(at, at >= reached):
                if not inside or after:
                    return False
                others.add(_into(line))
            if after:
                asked.past(at)
            at += 1
        return False

    def _allows(self, at: int, always: bool) -> bool:
        """Whether this line is the next of the replaced code, or the hook's own business."""
        line, gates = self.lines[at], self.gates
        # What is compared right before a jump decided here is the hook's own
        # question, even where the game goes on to compare the same.
        following = self.lines[at + 1] if at + 1 < len(self.lines) else ""
        question = bool(_COMPARES.match(line) and _ANY_JUMP.match(following) and not _leaves(following))
        if always and not question and (took := self._copied(line)):
            self.run += took
            return True
        if _LABEL.match(line) or _ANONYMOUS.match(line) or _DECLARES.match(line) or _PADDING.match(line):
            return True
        if question or not always:
            return question
        if moved := _PUSH.match(line):
            self.saved.append((_moved(line, 4), _held(moved), _held(moved) & self.used))
            return True
        if moved := _POP.match(line):
            if not self.saved or self.saved[-1][0] != _moved(line, 3):
                return False
            _, registers, stale = self.saved.pop()
            self.used = self.used - registers | stale
            return True
        found = _INSTRUCTION.match(line)
        into = found.group(2).partition(",")[0] if found else ""
        if not found or found.group(1).lower() not in _LOADS | _ARITHMETIC:
            return False
        if "[" in into:
            return bool(_words(into) & gates.own) and not _REGISTERS.search(into)
        writes = _effect(line)[1]
        self.used |= writes
        return bool(writes)

    def _copied(self, line: str) -> int:
        """How many bytes of the replaced code, from where it stands now, this line is.

        None where a register the hook is using is one it needs, and for bytes
        nothing here reads that is any of them.
        """
        replaced, run = self.replaced, self.run
        if found := _COPIED.match(line):
            place, offset = _split(_place(found.group(1) or ""), replaced.places)
            return int(found.group(2)) if place and offset == run and not self.used else 0
        if replaced.code is None:
            return 0
        ahead = replaced.code[run:]
        written = self.gates._bytes(line)
        if written is not None:
            return len(written) if not self.used and ahead.startswith(written) else 0
        reads, writes = _effect(line)
        took = 0 if self.used & reads else max((len(one) for one in encodings(line) if ahead.startswith(one)), default=0)
        if took:
            self.used -= writes
        return took

    def _leads_back(self, line: str) -> int:
        """How much of the replaced code this jump leaves to have run already, or none where it is not back to the game."""
        if line.split()[-1].casefold() in self.replaced.back:
            return self.replaced.length
        return _split(_place(_JUMPS_TO.sub("", line)), self.replaced.places)[1]


class _Asked:
    """Whether a later question of the hook is about something the cheat's lines worked out."""

    def __init__(self, walk: _Walk) -> None:
        cheat = [walk.lines[at] for at in walk.cheat]
        self.lines = walk.lines
        self.registers = frozenset().union(*(_effect(line)[1] for line in cheat))
        self.names = frozenset().union(*(_words(into) for line in cheat if (into := _into(line)) and "[" in into)) & walk.gates.named
        # The registers written over since, on every way to here, and on every
        # way a jump takes to a line further down.
        self.fresh: frozenset[str] = frozenset()
        self.arriving: dict[int, frozenset[str]] = {}

    def about(self, line: str) -> bool:
        return bool(_effect(line)[0] & self.registers - self.fresh or _words(line) & self.names)

    def jumps(self, into: int) -> None:
        self.arriving[into] = self.arriving.get(into, self.fresh) & self.fresh

    def past(self, at: int) -> None:
        reads, writes = _effect(self.lines[at])
        self.fresh = (self.fresh | writes - reads) & self.arriving.get(at, _ALL_REGISTERS)


def _into(line: str) -> str | None:
    """What this instruction writes: a register by its one name, an address as it is written, or `None`."""
    found = _INSTRUCTION.match(line)
    if not found or any(kind.match(line) for kind in (
            _LABEL, _ANONYMOUS, _DECLARES, _PADDING, _COMPARES, _ANY_JUMP, _PUSH, _POP)):
        return None
    first = found.group(2).partition(",")[0]
    if "[" in first:
        return _place(first[first.index("["):])
    writes = _effect(line)[1]
    return next(iter(writes)) if len(writes) == 1 else _place(first) or None


def _moved(line: str, mnemonic: int) -> str:
    """What a push keeps or a pop puts back, spelled so that the two of a pair are the same."""
    return _place(line.strip()[mnemonic:])


def _split(address: str, places: frozenset[str]) -> tuple[str | None, int]:
    """One of these places and how far behind it this address is, or `None`."""
    for place in places:
        if address == place:
            return place, 0
        if address.startswith(place + "+") and re.fullmatch(r"[0-9a-f]{1,4}", address[len(place) + 1:]):
            return place, int(address[len(place) + 1:], 16)
    return None, 0
