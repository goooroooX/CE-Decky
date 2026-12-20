"""The bytes an instruction may have been assembled from, against what an assembler and Cheat Engine's listings say."""
from __future__ import annotations

import pytest

from ce_decky.ct_encode import encodings, written_number


@pytest.mark.parametrize("line, written", [
    ("mov eax,[edx+ecx*4+0000065C]", "8b 84 8a 5c 06 00 00"),
    ("MOV EAX, [ecx*4+edx+65C]", "8b 84 8a 5c 06 00 00"),
    ("mov eax,[esp+10]", "8b 44 24 10"),
    ("mov eax,[ebp]", "8b 45 00"),
    ("mov eax,[r13+0]", "41 8b 45 00"),
    ("mov [esp+18],rbp", ""),
    ("mov [rsp+18],rbp", "48 89 6c 24 18"),
    ("sub [ebx],eax", "29 03"),
    ("sub esp,18", "83 ec 18"),
    ("sub esp,00000218", "81 ec 18 02 00 00"),
    ("and dword ptr [edi+00000380],-03", "83 a7 80 03 00 00 fd"),
    ("cmp dword ptr [ecx+000001D4],00", "83 b9 d4 01 00 00 00"),
    ("cmp eax,#300", "3d 2c 01 00 00"),
    ("mov byte ptr [rcx],1", "c6 01 01"),
    ("mov cx,[esi+98]", "66 8b 8e 98 00 00 00"),
    ("mov [00A2D8DC],edx", "89 15 dc d8 a2 00"),
    ("mov eax,[00A2D8DC]", "a1 dc d8 a2 00"),
    ("mov ebx,0", "bb 00 00 00 00"),
    ("mov r8d,[r9+r10*8+40]", "47 8b 44 d1 40"),
    ("inc dword ptr [rax]", "ff 00"),
    ("dec ecx", "49"),
    ("push rbp", "55"),
    ("pop r12", "41 5c"),
    ("movzx eax,byte ptr [rcx+4]", "0f b6 41 04"),
    ("movsxd rdx,dword ptr [rax]", "48 63 10"),
    ("imul eax,[rbx]", "0f af 03"),
    ("lea rax,[rcx+8]", "48 8d 41 08"),
    ("test eax,eax", "85 c0"),
    ("movss [ebx+00000588],xmm0", "f3 0f 11 83 88 05 00 00"),
    ("movss xmm8,[rax+160]", "f3 44 0f 10 80 60 01 00 00"),
    ("cvttss2si ecx,[edi+00000640]", "f3 0f 2c 8f 40 06 00 00"),
    ("cvtsi2ss xmm0,eax", "f3 0f 2a c0"),
    ("movd xmm0,eax", "66 0f 6e c0"),
    ("comiss xmm0,[rcx]", "0f 2f 01"),
    ("fild dword ptr [ebp-000000EC]", "db 85 14 ff ff ff"),
    ("fstp dword ptr [eax]", "d9 18"),
])
def test_an_instruction_is_known_by_the_bytes_a_compiler_wrote(line: str, written: str):
    assert (bytes.fromhex(written) in encodings(line)) is bool(written)


@pytest.mark.parametrize("line", [
    "", "out:", "db 89 51 08", "call 1234", "mov eax", "mov eax,", "mov eax,[rcx", "mov eax,[bFlag]", "mov eax,bl", "mov ah,1",
    "mov spl,al", "mov [rax],[rcx]", "mov eax,[rax+rcx+rdx]", "mov eax,[rax*3]", "mov eax,[rax-rcx]", "mov eax,word ptr [rcx]",
    "add eax,123456789", "mov byte ptr [rax],100", "lock add [rax],ecx", "mov eax,[" + "rax+" * 100 + "1]",
])
def test_a_line_it_does_not_know_has_no_answer(line: str):
    assert encodings(line) == frozenset()


def test_both_ways_an_assembler_may_write_one_line():
    assert encodings("mov eax,ecx") == {bytes.fromhex("8b c1".replace(" ", "")), bytes.fromhex("89c8")}
    assert {"83 c0 01", "81 c0 01 00 00 00", "05 01 00 00 00"} == {one.hex(" ") for one in encodings("add eax,1")}


@pytest.mark.parametrize("text, value", [
    ("10", 16), ("#10", 10), ("(int)10", 10), ("0x1F", 31), ("$1F", 31), ("-3", -3), ("00000001", 1), ("(float)1", None), ("bFlag", None), ("", None),
])
def test_a_number_is_read_as_cheat_engine_reads_it(text: str, value: int | None):
    assert written_number(text) == value
