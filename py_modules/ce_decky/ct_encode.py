"""The bytes one written x86 instruction may have been assembled from.

A table's hook runs the game's own code again as readily in words,
`sub [ebx],eax`, as in the bytes the script puts back when it is switched off,
`db 29 03`. Telling that line from one the author added takes comparing the
two, and what can be compared is bytes.

This is not an assembler. It answers with every encoding it knows for a line,
because the game's compiler chose one and Cheat Engine would choose another,
and with nothing for a line it does not know. A caller may act on a match and
on nothing else: no match says only that this could not tell.

Numbers are hexadecimal unless marked, as Cheat Engine reads them, and both the
32-bit and the 64-bit forms are offered: an instruction that names no 64-bit
register does not say which kind of game it is for, and the bytes it is
compared with do.
"""
from __future__ import annotations

import re
from typing import NamedTuple

_NAMES = {
    8: ("rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi", *(f"r{n}" for n in range(8, 16))),
    4: ("eax", "ecx", "edx", "ebx", "esp", "ebp", "esi", "edi", *(f"r{n}d" for n in range(8, 16))),
    2: ("ax", "cx", "dx", "bx", "sp", "bp", "si", "di", *(f"r{n}w" for n in range(8, 16))),
    1: ("al", "cl", "dl", "bl", "", "", "", "", *(f"r{n}b" for n in range(8, 16))),
}
# The number and the size of each register. `ah` and `spl` share one number and
# a prefix tells them apart, so those eight are left out and a line naming one
# has no answer.
_REGISTERS = {name: (number, size) for size, names in _NAMES.items() for number, name in enumerate(names) if name}
_VECTORS = {f"xmm{number}": number for number in range(16)}
_SIZES = {"byte": 1, "word": 2, "dword": 4, "qword": 8}
_LINE = re.compile(r"([a-z][a-z0-9]*)(?:\s+(.*))?", re.IGNORECASE)
_MEMORY = re.compile(r"(?:(byte|word|dword|qword)\s+(?:ptr\s*)?)?\[([^\[\]]+)\]", re.IGNORECASE)
_TERM = re.compile(r"([+-]?)([^+-]+)")
_NUMBER = re.compile(r"(-?)(?:(#|\(int\))(\d+)|(?:0x|\$)?([0-9a-f]+))", re.IGNORECASE)
MAX_LINE_CHARS = 200

_ARITHMETIC = {"add": 0, "or": 1, "adc": 2, "sbb": 3, "and": 4, "sub": 5, "xor": 6, "cmp": 7}
# Each vector instruction: its mandatory prefix, its opcode into a register,
# and its opcode into memory where it has one.
_VECTOR_OPS = {
    "movss": (b"\xf3", 0x10, 0x11), "movsd": (b"\xf2", 0x10, 0x11), "movups": (b"", 0x10, 0x11),
    "movaps": (b"", 0x28, 0x29), "movdqa": (b"\x66", 0x6F, 0x7F), "movdqu": (b"\xf3", 0x6F, 0x7F),
    "comiss": (b"", 0x2F, None), "ucomiss": (b"", 0x2E, None), "comisd": (b"\x66", 0x2F, None),
    "ucomisd": (b"\x66", 0x2E, None), "xorps": (b"", 0x57, None), "andps": (b"", 0x54, None),
    **{f"{name}ss": (b"\xf3", code, None) for name, code in (
        ("sqrt", 0x51), ("add", 0x58), ("mul", 0x59), ("sub", 0x5C), ("min", 0x5D), ("div", 0x5E), ("max", 0x5F))},
    **{f"{name}sd": (b"\xf2", code, None) for name, code in (
        ("sqrt", 0x51), ("add", 0x58), ("mul", 0x59), ("sub", 0x5C), ("min", 0x5D), ("div", 0x5E), ("max", 0x5F))},
}
_TO_WHOLE = {"cvttss2si": (b"\xf3", 0x2C), "cvtss2si": (b"\xf3", 0x2D), "cvttsd2si": (b"\xf2", 0x2C), "cvtsd2si": (b"\xf2", 0x2D)}
_FROM_WHOLE = {"cvtsi2ss": (b"\xf3", 0x2A), "cvtsi2sd": (b"\xf2", 0x2A)}
# x87 instructions over memory: the opcode and its extension, by operand size.
_FLOATING_OPS = {
    "fld": {4: (0xD9, 0), 8: (0xDD, 0)}, "fst": {4: (0xD9, 2), 8: (0xDD, 2)}, "fstp": {4: (0xD9, 3), 8: (0xDD, 3)},
    "fild": {4: (0xDB, 0), 2: (0xDF, 0), 8: (0xDF, 5)}, "fistp": {4: (0xDB, 3), 2: (0xDF, 3), 8: (0xDF, 7)},
    **{name: {4: (0xD8, extension), 8: (0xDC, extension)} for name, extension in (
        ("fadd", 0), ("fmul", 1), ("fcom", 2), ("fcomp", 3), ("fsub", 4), ("fsubr", 5), ("fdiv", 6), ("fdivr", 7))},
}


class _Place(NamedTuple):
    """One way to write an operand: its ModRM byte without the other operand, what follows it, and its prefix bits."""

    modrm: int
    after: bytes
    extended: int


def written_number(text: str) -> int | None:
    """The number this is as Cheat Engine reads one, or `None` where it is something else."""
    found = _NUMBER.fullmatch(text.strip())
    if found is None:
        return None
    value = int(found.group(3)) if found.group(2) else int(found.group(4), 16)
    return -value if found.group(1) else value


def _signed(value: int, size: int) -> bytes | None:
    """This number in so many bytes, whether it was written signed or not."""
    if not -(1 << size * 8 - 1) <= value < 1 << size * 8:
        return None
    return (value & (1 << size * 8) - 1).to_bytes(size, "little")


def _places(text: str) -> list[_Place]:
    """Every way to write the address between these brackets."""
    registers: list[tuple[int, int]] = []
    offset = 0
    compact = re.sub(r"\s", "", text).lower()
    if "".join(sign + term for sign, term in _TERM.findall(compact)) != compact:
        return []
    for sign, term in _TERM.findall(compact):
        name, _, scale = term.partition("*")
        if name in _REGISTERS:
            number, size = _REGISTERS[name]
            if sign == "-" or size < 4 or scale not in ("", "1", "2", "4", "8"):
                return []
            registers.append((number, int(scale or 1)))
        else:
            value = written_number(term)
            if value is None:
                return []
            offset += -value if sign == "-" else value
    if offset >= 1 << 31:
        offset -= 1 << 32
    far = _signed(offset, 4)
    if far is None or len(registers) > 2:
        return []
    if not registers:
        return [_Place(0x05, far, 0), _Place(0x04, b"\x25" + far, 0)]
    found: list[_Place] = []
    pairs = [(registers[0], None)] if len(registers) == 1 else [(registers[0], registers[1]), (registers[1], registers[0])]
    for (base, base_scale), index in pairs:
        if base_scale != 1 or (index is not None and index[0] == 4):
            continue
        near = _signed(offset, 1) if -128 <= offset < 128 else None
        for mode, after in ((0x00, b"" if offset == 0 and base % 8 != 5 else None), (0x40, near), (0x80, far)):
            if after is None:
                continue
            if index is None and base % 8 != 4:
                found.append(_Place(mode | base % 8, after, base >> 3))
            else:
                number, scale = index or (4, 1)
                packed = {1: 0, 2: 1, 4: 2, 8: 3}[scale] << 6 | number % 8 << 3 | base % 8
                found.append(_Place(mode | 4, bytes([packed]) + after, base >> 3 | number >> 3 << 1))
    if len(registers) == 1 and registers[0][1] != 1 and registers[0][0] != 4:
        number, scale = registers[0]
        packed = {2: 1, 4: 2, 8: 3}[scale] << 6 | number % 8 << 3 | 5
        found.append(_Place(0x04, bytes([packed]) + far, number >> 3 << 1))
    return found


def _write(
    opcode: bytes, other: int, places: list[_Place], *, prefix: bytes = b"", wide: bool = False, after: bytes = b"",
) -> set[bytes]:
    """The instruction at each of these places, `other` being its second operand or its extension."""
    written = set()
    for place in places:
        extended = (wide << 3) | (other >> 3) << 2 | place.extended
        written.add(
            prefix + (bytes([0x40 | extended]) if extended else b"") + opcode
            + bytes([place.modrm | other % 8 << 3]) + place.after + after)
    return written


def encodings(line: str) -> frozenset[bytes]:
    """Every encoding known for this one instruction, or nothing."""
    found = _LINE.fullmatch(line.strip()) if len(line) <= MAX_LINE_CHARS else None
    if found is None:
        return frozenset()
    mnemonic = found.group(1).lower()
    operands = [part.strip().lower() for part in (found.group(2) or "").split(",")] if found.group(2) else []
    if len(operands) == 1:
        return frozenset(_one(mnemonic, operands[0]))
    if len(operands) == 2:
        return frozenset(_two(mnemonic, *operands))
    return frozenset()


def _at(text: str) -> tuple[list[_Place], int | None] | None:
    """Where this memory operand is and the size written beside it, or `None` where it is not one."""
    found = _MEMORY.fullmatch(text)
    return (_places(found.group(2)), _SIZES.get((found.group(1) or "").lower())) if found else None


def _one(mnemonic: str, operand: str) -> set[bytes]:
    register, memory = _REGISTERS.get(operand), _at(operand)
    if mnemonic in _FLOATING_OPS and memory:
        code = _FLOATING_OPS[mnemonic].get(memory[1] or 4)
        return _write(bytes([code[0]]), code[1], memory[0]) if code else set()
    if mnemonic in ("push", "pop") and register and register[1] in (4, 8):
        code = (0x50 if mnemonic == "push" else 0x58) + register[0] % 8
        return {(b"\x41" if register[0] >> 3 else b"") + bytes([code])}
    if mnemonic not in ("inc", "dec", "neg", "not") or not (register or memory):
        return set()
    number, size = register or (0, memory[1] or 4)  # type: ignore[index]
    places = [_Place(0xC0 | number % 8, b"", number >> 3)] if register else memory[0]  # type: ignore[index]
    code, extension = {"inc": (0xFE, 0), "dec": (0xFE, 1), "not": (0xF6, 2), "neg": (0xF6, 3)}[mnemonic]
    written = _write(bytes([code | (size > 1)]), extension, places, prefix=b"\x66" if size == 2 else b"", wide=size == 8)
    if register and size in (2, 4) and number < 8 and mnemonic in ("inc", "dec"):
        written.add((b"\x66" if size == 2 else b"") + bytes([(0x40 if mnemonic == "inc" else 0x48) + number]))
    return written


def _two(mnemonic: str, into: str, source: str) -> set[bytes]:
    if mnemonic in _VECTOR_OPS or mnemonic in _TO_WHOLE or mnemonic in _FROM_WHOLE or mnemonic in ("movd", "movq"):
        return _vector(mnemonic, into, source)
    target, memory = _REGISTERS.get(into), _at(into)
    other, read = _REGISTERS.get(source), _at(source)
    if mnemonic in ("movzx", "movsx", "movsxd", "imul", "lea"):
        return _widened(mnemonic, target, other, read)
    if not (target or memory) or (memory and read):
        return set()
    if target and other and target[1] != other[1]:
        return set()
    size = target[1] if target else other[1] if other else (memory[1] or 4)  # type: ignore[index]
    for written_size in (memory and memory[1], read and read[1]):
        if written_size and written_size != size:
            return set()
    prefix, wide, whole = b"\x66" if size == 2 else b"", size == 8, size > 1
    here = [_Place(0xC0 | target[0] % 8, b"", target[0] >> 3)] if target else memory[0]  # type: ignore[index]
    if mnemonic == "test":
        return _write(bytes([0x84 | whole]), other[0], here, prefix=prefix, wide=wide) if other else set()
    if mnemonic != "mov" and mnemonic not in _ARITHMETIC:
        return set()
    base = 0x88 if mnemonic == "mov" else _ARITHMETIC[mnemonic] * 8
    written: set[bytes] = set()
    if other:
        written |= _write(bytes([base | whole]), other[0], here, prefix=prefix, wide=wide)
    if target and (other or read):
        there = [_Place(0xC0 | other[0] % 8, b"", other[0] >> 3)] if other else read[0]  # type: ignore[index]
        written |= _write(bytes([base | 2 | whole]), target[0], there, prefix=prefix, wide=wide)
    if other or read:
        # The short forms that hold the address itself, for the first register.
        if mnemonic == "mov" and (target or other) == (0, size) and size != 8:
            for place in (read or memory or ([], None))[0]:
                if place.modrm == 0x05:
                    written.add(prefix + bytes([(0xA0 if read else 0xA2) | whole]) + place.after)
        return written
    value = written_number(source)
    if value is None:
        return set()
    full = _signed(value, min(size, 4))
    if full is None or size == 8 and not -(1 << 31) <= value < 1 << 31:
        return set()
    if mnemonic == "mov":
        written |= _write(bytes([0xC6 | whole]), 0, here, prefix=prefix, wide=wide, after=full)
        if target and size != 8:
            rex = b"\x41" if target[0] >> 3 else b""
            written.add(prefix + rex + bytes([(0xB8 if whole else 0xB0) + target[0] % 8]) + full)
        return written
    extension = _ARITHMETIC[mnemonic]
    written |= _write(bytes([0x80 | whole]), extension, here, prefix=prefix, wide=wide, after=full)
    low = value - (1 << size * 8) if value >= 1 << size * 8 - 1 else value
    if whole and -128 <= low < 128:
        written |= _write(b"\x83", extension, here, prefix=prefix, wide=wide, after=_signed(low, 1) or b"")
    if target and target[0] == 0:
        written.add(prefix + (b"\x48" if wide else b"") + bytes([base | 4 | whole]) + full)
    return written


def _widened(
    mnemonic: str, target: tuple[int, int] | None, other: tuple[int, int] | None, read: tuple[list[_Place], int | None] | None,
) -> set[bytes]:
    """The instructions whose first operand is always a register."""
    if not target or target[1] == 1 or not (other or read):
        return set()
    size = other[1] if other else read[1]  # type: ignore[index]
    there = [_Place(0xC0 | other[0] % 8, b"", other[0] >> 3)] if other else read[0]  # type: ignore[index]
    if mnemonic == "lea":
        code = None if other else b"\x8d"
    elif mnemonic == "imul":
        code = b"\x0f\xaf" if size in (None, target[1]) else None
    elif mnemonic == "movsxd":
        code = b"\x63" if size in (None, 4) and target[1] == 8 else None
    else:
        code = bytes([0x0F, (0xB6 if mnemonic == "movzx" else 0xBE) | (size == 2)]) if size in (1, 2) and size < target[1] else None
    if code is None:
        return set()
    return _write(code, target[0], there, prefix=b"\x66" if target[1] == 2 else b"", wide=target[1] == 8)


def _vector(mnemonic: str, into: str, source: str) -> set[bytes]:
    target, other = _VECTORS.get(into), _VECTORS.get(source)
    whole_into, whole_source = _REGISTERS.get(into), _REGISTERS.get(source)
    memory, read = _at(into), _at(source)

    def place(number: int) -> list[_Place]:
        return [_Place(0xC0 | number % 8, b"", number >> 3)]

    if mnemonic in _VECTOR_OPS:
        prefix, load, store = _VECTOR_OPS[mnemonic]
        written: set[bytes] = set()
        if target is not None and (other is not None or read):
            written |= _write(bytes([0x0F, load]), target, read[0] if read else place(other or 0), prefix=prefix)
        if store is not None and other is not None and (target is not None or memory):
            written |= _write(bytes([0x0F, store]), other, memory[0] if memory else place(target or 0), prefix=prefix)
        return written
    if mnemonic in _TO_WHOLE:
        prefix, code = _TO_WHOLE[mnemonic]
        if not whole_into or whole_into[1] < 4 or (other is None and not read):
            return set()
        there = read[0] if read else place(other or 0)
        return _write(bytes([0x0F, code]), whole_into[0], there, prefix=prefix, wide=whole_into[1] == 8)
    if mnemonic in _FROM_WHOLE:
        prefix, code = _FROM_WHOLE[mnemonic]
        if target is None or not (read or whole_source and whole_source[1] >= 4):
            return set()
        size = whole_source[1] if whole_source else (read[1] or 4)  # type: ignore[index]
        there = place(whole_source[0]) if whole_source else read[0]  # type: ignore[index]
        return _write(bytes([0x0F, code]), target, there, prefix=prefix, wide=size == 8)
    wide = mnemonic == "movq"
    written = set()
    for vector, whole, at, code in ((target, whole_source, read, 0x6E), (other, whole_into, memory, 0x7E)):
        if vector is None or not (at or whole and whole[1] == (8 if wide else 4)):
            continue
        there = at[0] if at else place(whole[0])  # type: ignore[index]
        written |= _write(bytes([0x0F, code]), vector, there, prefix=b"\x66", wide=wide)
        if wide and at:
            short = (b"\xf3", 0x7E) if code == 0x6E else (b"\x66", 0xD6)
            written |= _write(bytes([0x0F, short[1]]), vector, at[0], prefix=short[0])
    return written
