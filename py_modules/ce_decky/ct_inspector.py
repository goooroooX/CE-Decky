from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass, field, fields, replace
from functools import cached_property
from pathlib import Path
from hashlib import sha256 as _sha256
import io
import re
import xml.etree.ElementTree as ET
import unicodedata

from .atomic import read_regular_bytes
from .ct_flags import two_valued_flags, zero_or_one
from .ct_encode import written_number
from .ct_hooks import (
    bytes_held, declared_values, flags_safe_to_switch_off, flags_that_skip_to_the_games_code, without_comments,
)
from .ct_machinery import inert_alone
from .ct_scans import TableScan, read_scans
from .table_markers import is_auto_assembler_marker, is_embedded_file, is_form_marker, is_lua_marker, local_tag
from .table_store import MAX_CT_BYTES, MAX_XML_ELEMENTS, TableContentError, _FORBIDDEN_XML_MARKERS
from .text import fit_utf8, is_unsafe_display_character, utf8_len

MAX_INSPECTION_ENTRIES = 100_000
MAX_INSPECTION_DEPTH = 128
# How many distinct byte patterns one table may declare before this stops
# collecting them. The largest in the corpus declares 26 in one script and a
# few dozen across a table, so this is a bound on a table built to be one
# rather than a judgement about what an author may write.
MAX_TABLE_SCANS = 512
MAX_DESCRIPTION_BYTES = 4096
MAX_VARIABLE_TYPE_BYTES = 1024
# What one record's own value list may be, measured against real tables rather
# than picked. The largest list observed on this device is 268.6 KiB of 6508
# values, and one table carries three of them: at 256 KiB the first of the three
# refused the whole table, and at 4096 values each of the three silently lost
# 2412 of the items it exists to let the user choose between. Both are headroom
# over that, and neither is the real bound: the whole `.CT` is already limited
# to `MAX_CT_BYTES`, and the size of the list is what the byte limit guards
# before it is split at all.
# What one dropped whole list is marked with, so the count of values lost and
# the count of lists lost stay two different numbers.
DROPPED_VALUE_LIST = "CT dropdown list beyond the size limit"
MAX_DROPDOWN_BYTES = 1024 * 1024
MAX_DROPDOWN_VALUES = 16_384
MAX_DROPDOWN_VALUE_BYTES = 4096
MAX_DROPDOWN_LABEL_BYTES = 4096
# What a colliding label is told apart by. The value it is made from is
# table semantics and is never trimmed, but this hint is display text, and a
# long value must not push the label it disambiguates off the screen.
MAX_DROPDOWN_HINT_BYTES = 64
MAX_TABLE_VERSION_BYTES = 256
MAX_ADDRESS_HINT_BYTES = 256 * 1024
MAX_PROCESS_CANDIDATES = 256
# `aobscanmodule(name,Game.exe,AOB)` is the standard Cheat Engine idiom for
# naming the target module, so a comma and the surrounding parentheses have to
# delimit a hint just like a path separator or a quote does.
_PROCESS_RE = re.compile(r"(?i)(?:^|[\\/\s\"',(\[=])((?:[^\\/\s\"',()\[\]=]+\.exe))(?:$|[+\-\s\"',)\]:])")


# A table author's own "attach to the game" button. Its script opens the game's
# process and does nothing else: no patch, no allocation, nothing to disable.
# CE Decky attaches by exact PID before any of this runs, so the record is
# machinery rather than a cheat, and switching it on would re-open the process
# by name and can move Cheat Engine off the exact process CE Decky attached to.
# Recognised by what the script does, never by what it is called: a body with no
# assembly in it cannot change the game.
#
# Every line has to be one attach call and nothing else, which is a parse rather
# than a search. Asking only whether a line contains an attach call anywhere
# classified a line that opens the process and then does something else as if
# the something else were not there, and a `process(...)` of the author's own
# writing is not Cheat Engine's anything: neither is identifiable, so neither
# may hide a record. Anything this cannot read as canonical stays an ordinary
# script, which is the visible outcome.
ATTACH_CALL_NAMES = frozenset({"openprocess", "attachtoprocess", "getprocessidfromprocessname"})
_ATTACH_STATEMENT_RE = re.compile(r"(?i)^\s*(?:local\s+[A-Za-z_]\w*\s*=\s*)?([A-Za-z_]\w*)\s*\(")
# Every name, with the bracket that makes it a call where it has one. The bracket
# is optional so that a long name without one is passed over once, rather than
# read again from each of its letters.
_NAME_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_.]*)\s*(\()?")


def _script_sections(text: str) -> tuple[str, str]:
    """Split an Auto Assembler script into its ENABLE and DISABLE bodies."""
    enable, _, rest = text.partition("[ENABLE]")
    if not rest:
        return "", ""
    body, _, disable = rest.partition("[DISABLE]")
    return body, disable


def _is_attach_statement(line: str) -> bool:
    """Whether this whole line is one recognized attach call and nothing else."""
    match = _ATTACH_STATEMENT_RE.match(line)
    if match is None or match.group(1).casefold() not in ATTACH_CALL_NAMES:
        return False
    depth = 0
    for index in range(line.index("(", match.end(1) - 1), len(line)):
        character = line[index]
        if character == "(":
            depth += 1
        elif character == ")":
            depth -= 1
            if depth:
                continue
            # Anything after the call closes is another statement on this line,
            # and the call is then not all this line does.
            if line[index + 1:].strip() not in {"", ";"}:
                return False
            # `openProcess(getProcessIDFromProcessName("game.exe"))` is the same
            # idiom nested; anything else inside it is not identifiable.
            return all(
                name.casefold() in ATTACH_CALL_NAMES
                for name, call in _NAME_RE.findall(line[match.end():index]) if call
            )
    return False


def _activates_children(element: ET.Element) -> bool:
    """Whether Cheat Engine switches on every record inside this one when it is switched on.

    `moActivateChildrenAsWell` on the record's `<Options>`, or the older
    `moBindActivation` that Cheat Engine reads as it, each set only by the exact
    text `1` (`MemoryRecordUnit.pas` at `ec45d5f4`, where the options are loaded
    and where `setActive` applies them). Starting such a script starts every
    cheat inside it, so whatever its own code proves, it is never inert alone.
    """
    options = _first_child(element, "Options")
    return options is not None and any(
        options.get(name) == "1" for name in ("moActivateChildrenAsWell", "moBindActivation"))


def _is_attach_only(text: str | None) -> bool:
    if not text or "[ENABLE]" not in text:
        return False
    enable, disable = _script_sections(text)
    if _meaningful_script_lines(disable):
        return False
    lines = _meaningful_script_lines(enable)
    if not lines:
        return False
    return all(_is_attach_statement(line) for line in lines)


def _meaningful_script_lines(body: str) -> list[str]:
    """Script lines that do something: no comments, no mode markers, no labels."""
    lines: list[str] = []
    for raw in body.splitlines():
        line = raw.split("//", 1)[0].strip()
        if not line or line.startswith("{$") or line in {"{", "}"} or line.endswith(":"):
            continue
        if line.startswith("{") and line.endswith("}"):
            continue
        lines.append(line)
    return lines


# What can say that a record is an on/off cheat, in the order it is asked:
# the record's own list, the list of another record it names, a width of one
# bit, the table's own code (`ct_flags`), and a name that states both sides.
SWITCH_SOURCES = ("list", "link", "bit", "code", "name")


@dataclass(frozen=True)
class TableControl:
    id: int | None
    description: str
    path: tuple[str, ...]
    variable_type: str | None
    kind: str
    group_header: bool
    has_assembler_script: bool
    dropdown_values: tuple[tuple[str, str], ...] = ()
    dropdown_read_only: bool = False
    # What this record is written for on and for off, where it is an on/off
    # cheat rather than a number or a choice between named things. Set, the
    # panel draws a switch and nothing else. Both or neither, and a list, where
    # the record has one, stays exactly as the author wrote it.
    switch_on_value: str | None = None
    switch_off_value: str | None = None
    # What said so, which is one of `SWITCH_SOURCES`.
    switch_source: str | None = None
    # The list above is another record's, which this one names. Cheat Engine
    # reads such a list from that record, so one list may stand behind
    # thousands of these; it is carried once, in `TableInspection.as_dict`.
    dropdown_linked: bool = False
    # What the enclosing Auto Assembler script declares this record's address to
    # hold, where that address is a symbol the script itself allocates and the
    # declaration can be read: `bEnableGodMode:\n  dd 1` gives `1`.
    #
    # It says what the table does on its own, before anybody chooses anything.
    # Used for two things and nothing else: holding a flag off that the script
    # would otherwise switch on, and saying so once at Review. A declaration
    # this cannot read costs both of those rather than deciding anything wrong,
    # and the symbol is the script's own, so a record named here is one that
    # exists once that script has run.
    declared_default: str | None = None
    # This record only attaches Cheat Engine to the game; it is not a cheat.
    attach_only: bool = False
    # This script, switched on by itself, provably changes nothing the game
    # runs until a record inside it writes the memory it allocates: a hook
    # that records a pointer, or one whose own switches all start off.
    # `ct_machinery` reads the script's code and answers in one direction
    # only, so `false` is anything from a cheat to a script it could not
    # follow. The panel puts a script this is true of, with records inside
    # it, behind **Scripts**, and starts it whenever one of those records is.
    inert_alone: bool = False
    # Whether writing this record's off value is something the table's own code
    # was read and found to survive.
    #
    # A script gates each of its patches behind a flag of its own, and switching
    # a cheat off is writing that flag. One real table's hook turns a pointer
    # into an offset, tests the flag, and on the branch taken when the flag is
    # off returns to the game without turning it back: the game then reads an
    # offset as an address and dies. `ct_hooks` reads the script's own code and
    # answers in one direction only, so `false` here means anything from "this
    # cheat cannot be switched off safely" to "this was not something the reader
    # could follow" - and either way nothing writes it on the user's behalf.
    switch_off_is_safe: bool = False
    # Whether this record's address is memory one of the table's own scripts
    # allocates, rather than the game's. Decided by the address and never by
    # where the record sits: a table groups a plain `game.exe+10` switch under
    # a script as readily as it groups the script's own flags there, and only
    # the flags go away with the script's `[DISABLE]`. Read across the whole
    # table, because a symbol a script allocates is global once it runs and a
    # record reading it may sit anywhere. Backend only, so not in `as_dict`.
    script_owned: bool = False
    # The script whose start brings `declared_default` with it. For a record
    # inside the script that declares it, the nearest such script above it.
    # One read through a pointer that script keeps has the script and no
    # default: what is declared there is the pointer, not the number behind it.
    # For one filed beside its script, or inside an unrelated one, the one
    # script that allocates its address, set only on evidence: exactly one
    # script of the table whose own code allocates and registers the symbol
    # the address is counted from, and then `declared_default` and
    # `switch_off_is_safe` are read from that script's code, because the
    # hand-down only ever reaches what a script holds. It is stricter than
    # `script_owned` on purpose: this one switches a script on. Two scripts
    # giving the name an address, or none, leave it unset, and
    # an answer this cannot attribute decides nothing. The panel reads it too,
    # for the presses that start a script, so it travels in `as_dict`.
    owner_script_id: int | None = None
    # Where this record sits in the table: one token per level, its place among
    # its siblings there, so an equal prefix is the same record and nothing
    # else. `path` is what the table calls those records and is for showing;
    # two siblings may both be called `Enable`, so every decision about which
    # record encloses which - the scripts a cheat needs switched on, the flags a
    # script brings with it - is taken from this one.
    structure: tuple[str, ...] = ()
    # The memory this record stands in, as the symbol its address is computed
    # from and the first and last bit it reads and writes from there, where
    # another record of the table stands in some of the same. A table lists one
    # flag twice as readily as it packs eight into a byte, and whatever writes a
    # record nobody asked about has to know which: through the one it would
    # switch off the cheat just chosen at the other, and beside the other it
    # would not. Unset is a record with its memory to itself, or one this could
    # not place.
    storage: tuple[str, int, int] | None = None

    def as_dict(self) -> dict[str, object]:
        # Not `asdict`, which copies every entry of a list thousands of records
        # may share before any of them is written out.
        value: dict[str, object] = {item.name: getattr(self, item.name) for item in fields(self)}
        value.pop("script_owned", None)
        value.pop("dropdown_linked", None)
        value["path"] = list(self.path)
        value["structure"] = list(self.structure)
        value["storage"] = None if self.storage is None else list(self.storage)
        value["dropdown_values"] = [list(item) for item in self.dropdown_values]
        return value


@dataclass(frozen=True)
class TableInspection:
    sha256: str
    table_version: str | None
    total_entries: int
    has_lua: bool
    has_auto_assembler: bool
    embedded_files: int
    process_candidates: tuple[str, ...]
    controls: tuple[TableControl, ...]
    ambiguous_record_ids: tuple[int, ...] = ()
    unsupported_record_id_count: int = 0
    # A designed window the table carries. Cheat Engine instantiates it when the
    # table is opened and its controls carry Lua handlers, so a table with one
    # runs code and puts a window on screen while carrying no `<LuaScript>` at
    # all - which Review used to describe as no executable content.
    has_forms: bool = False
    # Two-entry lists whose labels this could not place as an on/off pair, one
    # entry per distinct pair. Nothing behaves differently for one: it keeps its
    # dropdown, which is the right outcome for every such pair in the corpus.
    # They are reported so the next version's vocabulary is chosen from what
    # users actually met rather than from another guess.
    unrecognised_pairs: tuple[tuple[str, str], ...] = ()
    # A `<Signature>` element on the table's root. Cheat Engine refuses a signed
    # table by returning false from its own load, with no dialog and nothing in
    # its log, and every one of the 16 signed tables this project has put in
    # front of this Cheat Engine was refused. It is a structural fact about the
    # bytes, read here and stated at Review; it refuses nothing by itself.
    has_signature: bool = False
    # What that element carried, for the diagnostics log only. Which of Cheat
    # Engine's three refusals runs is not established, and one of them is a
    # Windows CNG call under Wine rather than anything about the table, so a
    # later report needs the parts rather than a verdict.
    has_signed_hash: bool = False
    has_public_key: bool = False
    public_key_bytes: int = 0
    # Labels this had to remove an invisible or bidirectional character from,
    # and values it could not carry. Both used to refuse the whole table.
    sanitized_labels: int = 0
    dropped_values: int = 0
    # Whole value lists too large to carry, counted apart from the values.
    # One of them is one picker gone from a record, not one value: the list this
    # was added for holds 6508 of them, and counting it among the values told
    # the user reading Review that a table which lost a picker had lost a value.
    dropped_value_lists: int = 0
    # Every byte pattern this table's scripts scan for, in the order the table
    # declares them and with a name read once. A script finds the game's code
    # with these, and one of them being absent from the build in front of the
    # user is what kills every cheat that script owns at the same moment.
    #
    # The patterns themselves stay on this side: what a screen needs is how
    # many there are and which of them a check could not find, and an absolute
    # sixty-byte pattern per record is not something the panel decides with.
    scans: tuple[TableScan, ...] = ()
    # Symbols this table declares more than once, meaning different code each
    # time. Two scripts of one table routinely scan under the same symbol - a
    # build for one graphics backend and a build for another - and only the
    # first of them is in `scans`, so an answer about that one is not an answer
    # about the cheats the other owns. Named here so that what is said about
    # them is that they could not be reduced to one answer.
    repeated_scans: tuple[str, ...] = ()
    # Records that name another record's list: how many were given it, and how
    # many were left as they are because no record of that name has one, or
    # several do and disagree.
    linked_lists: int = 0
    unresolved_links: int = 0

    def as_dict(self) -> dict[str, object]:
        controls: list[dict[str, object]] = []
        lists: list[list[list[str]]] = []
        shared: dict[int, int] = {}
        for control in self.controls:
            item = control.as_dict() if not control.dropdown_linked else replace(control, dropdown_values=()).as_dict()
            if control.dropdown_linked:
                # By identity: every record given one list was given that object.
                key = id(control.dropdown_values)
                if key not in shared:
                    shared[key] = len(lists)
                    lists.append([list(entry) for entry in control.dropdown_values])
                item["dropdown_list"] = shared[key]
            controls.append(item)
        return {
            "sha256": self.sha256,
            "table_version": self.table_version,
            "total_entries": self.total_entries,
            "has_lua": self.has_lua,
            "has_auto_assembler": self.has_auto_assembler,
            "has_forms": self.has_forms,
            # The parts the signature carried stay out of this: they are for the
            # diagnostics log, and the panel decides nothing with them.
            "has_signature": self.has_signature,
            "sanitized_labels": self.sanitized_labels,
            "dropped_values": self.dropped_values,
            "dropped_value_lists": self.dropped_value_lists,
            # The count, not the patterns: a sentence about a missing one says
            # how many the table has, and the check that finds it runs here.
            "scan_count": len(self.scans),
            "embedded_files": self.embedded_files,
            "process_candidates": list(self.process_candidates),
            # A list several records borrow is sent once and named by its place
            # here. Copied onto each of them, one table's answer went from
            # 0.4 MB to 2.5 MB.
            "dropdown_lists": lists,
            "controls": controls,
            "ambiguous_record_ids": list(self.ambiguous_record_ids),
            "unsupported_record_id_count": self.unsupported_record_id_count,
        }


class TableBlobUnavailable(ValueError):
    """The stored file could not be read, or is not the bytes it is filed under.

    Separate from every refusal below it because it says nothing about a table:
    the file is missing, unreadable or not what this digest names, which is a
    state of the store on this device rather than a property of any content. A
    caller that records what it could not use has to be able to tell the two
    apart, or a table nobody has a copy of any more is written down as one that
    does not work.
    """


# The one element this may remove, and the whole of the transform. Matched with
# its own line where it has one, so the result is the file it was minus that
# element rather than the file with a hole punched in it.
_SIGNATURE_BYTES_RE = re.compile(
    rb"[ \t]*<Signature\b[^>]*>.*?</Signature>[ \t]*\r?\n?"
    rb"|[ \t]*<Signature\b[^>]*/>[ \t]*\r?\n?",
    re.DOTALL,
)
# The subtrees a derived table has to carry unchanged. Everything Cheat Engine
# executes or resolves is in one of them, so comparing these is what says the
# transform removed a signature rather than editing a table.
SIGNIFICANT_SUBTREES = ("CheatEntries", "LuaScript", "UserdefinedSymbols", "Forms", "Structures", "Comments")


class TableTransformError(ValueError):
    """A derivation this refused to produce, with the proof that failed."""


def strip_signature(blob: bytes) -> bytes:
    """The same table without its `<Signature>` element, and nothing else.

    A byte-level removal rather than a reserialisation: rewriting the XML would
    produce a file that differs from the author's everywhere the two writers
    disagree, and the user would be agreeing to bytes nobody has seen. One
    element goes, the rest of the file is the bytes it already was.

    Matching bytes rather than elements is what makes that possible, and it is
    only safe because of what follows it: a table whose Lua happens to contain
    the text of a signature element would be cut in the wrong place here, and
    `assert_only_signature_removed` is what refuses that result rather than
    storing it. Nothing produced by this is stored without that proof.
    """
    matches = list(_SIGNATURE_BYTES_RE.finditer(blob))
    if not matches:
        raise TableTransformError("this table carries no signature to remove")
    if len(matches) > 1:
        raise TableTransformError("this table carries more than one signature element")
    match = matches[0]
    return blob[:match.start()] + blob[match.end():]


def assert_only_signature_removed(original: bytes, derived: bytes) -> None:
    """Prove the derived bytes are the original table minus its signature.

    CE Decky is producing executable content here rather than only carrying it,
    so the result is checked against the source rather than trusted from the
    edit that made it: every subtree Cheat Engine executes or resolves has to be
    byte-identical after parsing, the root has to keep every other child it had,
    and the only element that may have gone is the signature. Anything else and
    nothing is produced at all.
    """
    for data, side in ((original, "source"), (derived, "result")):
        _reject_dtd_and_entities_bytes(data)
        _preflight_xml_structure(data)
        if len(data) > MAX_CT_BYTES:
            raise TableTransformError(f"the {side} table is larger than this store accepts")
    try:
        before = ET.fromstring(original)
        after = ET.fromstring(derived)
    except ET.ParseError as exc:
        raise TableTransformError(f"the result is not valid XML ({exc})") from exc
    if local_tag(before.tag) != "CheatTable" or local_tag(after.tag) != "CheatTable":
        raise TableTransformError("the result is not a Cheat Engine table")
    if before.attrib != after.attrib:
        raise TableTransformError("the result changed the table's own attributes")
    if _first_child(after, "Signature") is not None:
        raise TableTransformError("the result still carries a signature")
    removed = _child_tags(before) - _child_tags(after)
    if removed != {"Signature"} or _child_tags(after) - _child_tags(before):
        raise TableTransformError("the result removed or added something other than the signature")
    for name in SIGNIFICANT_SUBTREES:
        source_subtree = _first_child(before, name)
        result_subtree = _first_child(after, name)
        if (source_subtree is None) != (result_subtree is None):
            raise TableTransformError(f"the result does not carry the same {name}")
        if source_subtree is None:
            continue
        if _subtree_bytes(source_subtree) != _subtree_bytes(result_subtree):
            raise TableTransformError(f"the result changed {name}")


def _child_tags(root: ET.Element) -> set[str]:
    return {local_tag(child.tag) for child in root}


def _subtree_bytes(element: ET.Element) -> bytes:
    """One subtree, without the whitespace that follows it.

    An element's serialisation carries its tail, which is the text between it
    and whatever comes next, and removing the signature necessarily changes the
    tail of the element in front of it. Comparing that would refuse every
    derivation this exists to allow, which is what it did on the first real
    table it was run against.
    """
    clone = deepcopy(element)
    clone.tail = None
    return ET.tostring(clone)


def read_table_root(path: Path, sha256: str) -> tuple[ET.Element, bytes]:
    """One exact stored table as a DOM, or the reason it is not one.

    Every guard that stands between a file on disk and a parsed table lives
    here: the bounded read, the exact digest, the DTD refusal, the structural
    preflight and the root-element check. It is a function of its own because
    the source view reads the same bytes for a different purpose, and a second
    reader that parsed what this one refuses would be a weaker reader of the
    same untrusted file rather than another view of it.
    """
    digest = _normalize_sha(sha256)
    try:
        data = read_regular_bytes(path, max_bytes=MAX_CT_BYTES)
    except (OSError, ValueError) as exc:
        raise TableBlobUnavailable("table blob is missing or is not a regular file") from exc
    if not data:
        raise TableBlobUnavailable("table blob is empty")
    if _sha256(data).hexdigest() != digest:
        raise TableBlobUnavailable("table blob failed exact SHA-256 verification before inspection")
    _reject_dtd_and_entities_bytes(data)
    _preflight_xml_structure(data)
    try:
        root = ET.fromstring(data)
    except ET.ParseError as exc:
        raise TableContentError(f"the file is not a valid Cheat Engine table: its XML is malformed ({exc})") from exc
    if local_tag(root.tag) != "CheatTable":
        raise TableContentError("the file is not a Cheat Engine table: its XML root is not CheatTable")
    return root, data


def inspect_table(path: Path, sha256: str) -> TableInspection:
    digest = _normalize_sha(sha256)
    root, _ = read_table_root(path, digest)

    controls: list[TableControl] = []
    processes: set[str] = set()
    # What this table could not be taken exactly as written. Counted rather than
    # swallowed: a label that had a spoofing character removed, and a value this
    # cannot carry, are both things the user is entitled to be told about.
    sanitized: list[str] = []
    dropped: list[str] = []
    unrecognised: list[tuple[str, str]] = []
    scans: dict[str, TableScan] = {}
    repeated: set[str] = set()
    allocated: set[str] = set()
    owners: list[frozenset[str]] = []
    script_facts: list[ScriptFacts] = []
    records: list[RecordFacts] = []
    has_lua = False
    has_auto_assembler = False
    has_forms = False
    embedded_files = 0
    total_entries = 0

    # The markers themselves are classified in one place, so what Review says a
    # table carries and what the store recorded about the same bytes cannot
    # disagree.
    for parent in root.iter():
        parent_tag = local_tag(parent.tag)
        for element in parent:
            tag = local_tag(element.tag)
            if is_lua_marker(tag, element.text):
                has_lua = True
            if is_auto_assembler_marker(tag, element.text):
                has_auto_assembler = True
            # A window is recognised from the element and the container it sits
            # in, so the root itself is not a candidate: `<CheatTable>` holds no
            # window of its own and is the only element with no parent here.
            if is_form_marker(tag, parent_tag):
                has_forms = True
            if is_embedded_file(tag):
                embedded_files += 1

    signature = _first_child(root, "Signature")
    signed_hash = None if signature is None else _first_child(signature, "SignedHash")
    public_key = None if signature is None else _first_child(signature, "PublicKey")

    top_entries = _first_child(root, "CheatEntries")
    if top_entries is not None:
        position = 0
        for child in top_entries:
            if local_tag(child.tag) == "CheatEntry":
                total_entries += _walk_entry(
                    child, (), controls, processes, sanitized, dropped, unrecognised, None, scans, repeated,
                    allocated=allocated, owners=owners, structure=(str(position),), script_facts=script_facts,
                    records=records,
                )
                position += 1
                if total_entries > MAX_INSPECTION_ENTRIES:
                    raise ValueError(".CT inspection exceeds entry limit")
    # Settled after the walk, because the script that allocates a symbol may
    # come after the record that reads it.
    controls = [
        _with_owner(replace(control, script_owned=True), facts.place, script_facts)
        if not owner.isdisjoint(allocated) else control
        for control, owner, facts in zip(controls, owners, records)
    ]
    controls, linked_lists, unresolved_links = _with_linked_lists(controls, records, unrecognised)
    lua_texts = [element.text or "" for element in root.iter() if local_tag(element.tag) == "LuaScript"]
    controls = _with_flags_the_code_proves(controls, records, script_facts, lua_texts)
    controls = _with_defaults_as_their_keys(controls, records, script_facts)
    controls = _with_only_writes_that_fit(controls, records, script_facts)
    controls = _with_hooks_that_skip_the_cheat(controls, records, script_facts, lua_texts)
    controls = _with_shared_storage(controls, records)

    id_counts: dict[int, int] = {}
    unsupported_ids = 0
    for control in controls:
        if control.id is None:
            unsupported_ids += 1
        else:
            id_counts[control.id] = id_counts.get(control.id, 0) + 1

    return TableInspection(
        sha256=digest,
        table_version=_display_text(root.attrib.get("CheatEngineTableVersion"), "CT table version", MAX_TABLE_VERSION_BYTES, sanitized) if root.attrib.get("CheatEngineTableVersion") is not None else None,
        total_entries=total_entries,
        has_lua=has_lua,
        has_forms=has_forms,
        unrecognised_pairs=tuple(unrecognised),
        has_signature=signature is not None,
        has_signed_hash=signed_hash is not None and bool((signed_hash.text or "").strip()),
        has_public_key=public_key is not None and bool((public_key.text or "").strip()),
        public_key_bytes=_public_key_bytes(public_key),
        sanitized_labels=len(sanitized),
        dropped_values=sum(1 for item in dropped if item != DROPPED_VALUE_LIST),
        dropped_value_lists=dropped.count(DROPPED_VALUE_LIST),
        scans=tuple(scans.values()),
        repeated_scans=tuple(sorted(repeated)),
        # An Auto Assembler record with no script body is a control kind, not
        # something the table can execute, so the kind and the marker are
        # answered separately.
        has_auto_assembler=has_auto_assembler,
        embedded_files=embedded_files,
        # Two hints can differ only in case, and casefold alone then leaves the
        # order to set iteration, so the same table would not always inspect to
        # the same result. The exact spelling breaks the tie.
        process_candidates=tuple(sorted(processes, key=lambda name: (name.casefold(), name))),
        controls=tuple(controls),
        ambiguous_record_ids=tuple(sorted(record_id for record_id, count in id_counts.items() if count > 1)),
        unsupported_record_id_count=unsupported_ids,
        linked_lists=linked_lists,
        unresolved_links=unresolved_links,
    )


def _preflight_xml_structure(data: bytes) -> None:
    """Bound total XML structure before building the inspector DOM."""
    element_count = 0
    entry_depth = 0
    try:
        for event, element in ET.iterparse(io.BytesIO(data), events=("start", "end")):
            tag = local_tag(element.tag)
            if event == "start":
                element_count += 1
                if element_count > MAX_XML_ELEMENTS:
                    raise ValueError(f".CT XML exceeds element limit ({MAX_XML_ELEMENTS})")
                if tag == "CheatEntry":
                    entry_depth += 1
                    if entry_depth > MAX_INSPECTION_DEPTH:
                        raise ValueError(f".CT inspection exceeds nesting depth limit ({MAX_INSPECTION_DEPTH})")
            else:
                if tag == "CheatEntry":
                    entry_depth -= 1
                element.clear()
    except ET.ParseError as exc:
        raise TableContentError(f"the file is not a valid Cheat Engine table: its XML is malformed ({exc})") from exc


def _walk_entry(
    element: ET.Element,
    parents: tuple[str, ...],
    controls: list[TableControl],
    processes: set[str],
    sanitized: list[str] | None = None,
    dropped: list[str] | None = None,
    unrecognised: list[tuple[str, str]] | None = None,
    declared: dict[str, str] | None = None,
    scans: dict[str, TableScan] | None = None,
    repeated: set[str] | None = None,
    safe: frozenset[str] | None = None,
    *,
    allocated: set[str] | None = None,
    owners: list[frozenset[str]] | None = None,
    structure: tuple[str, ...] = (),
    script_facts: list[ScriptFacts] | None = None,
    declarers: dict[str, int | None] | None = None,
    records: list[RecordFacts] | None = None,
) -> int:
    if len(parents) >= MAX_INSPECTION_DEPTH:
        raise ValueError(f".CT inspection exceeds nesting depth limit ({MAX_INSPECTION_DEPTH})")
    description = _display_text(_child_text(element, "Description") or "", "CT control description", MAX_DESCRIPTION_BYTES, sanitized).strip('"').strip() or "<unnamed>"
    path = parents + (description,)
    raw_id = (_child_text(element, "ID") or "").strip()
    try:
        record_id = int(raw_id)
        if record_id < 0 or record_id > 0x7FFFFFFF:
            record_id = None
    except ValueError:
        record_id = None
    variable_type_raw = _optional_text(_child_text(element, "VariableType"))
    variable_type = _display_text(variable_type_raw, "CT VariableType", MAX_VARIABLE_TYPE_BYTES, sanitized) if variable_type_raw is not None else None
    group_header = (_child_text(element, "GroupHeader") or "").strip() == "1"
    assembler_text = _child_text(element, "AssemblerScript")
    has_assembler = assembler_text is not None or (variable_type or "").casefold() == "auto assembler script"
    if scans is not None and assembler_text and len(scans) < MAX_TABLE_SCANS:
        # One list for the whole table, and a name read once: two scripts of one
        # table routinely scan under the same symbol, and a check that looked
        # for it twice would report it twice on the screen that names it.
        #
        # Keyed rather than searched, because this runs per record: rebuilding
        # the set of names already held, for every script of a table that may
        # carry a hundred thousand records, is quadratic in a file this parser
        # is handed by whoever wrote it.
        for scan in read_scans(assembler_text)[0]:
            if len(scans) >= MAX_TABLE_SCANS:
                break
            key = scan.name.casefold()
            first = scans.get(key)
            if first is None:
                scans[key] = scan
            elif repeated is not None and (
                (first.directive, first.module, first.pattern) != (scan.directive, scan.module, scan.pattern)
            ):
                # The same symbol standing for different code. The one kept is
                # the first the file happens to hold, so nothing said about it
                # is an answer about the other, and the check is told to leave
                # that symbol alone rather than answer for it by document order.
                repeated.add(scan.name)

    dropdown_element = _first_child(element, "DropDownList")
    dropdown = _parse_dropdown((dropdown_element.text or "") if dropdown_element is not None else "", sanitized, dropped)
    # Cheat Engine keeps a list's options as attributes of `<DropDownList>`
    # itself, each set only by the exact text `1`: `ReadOnly`, `DescriptionOnly`
    # and `DisplayValueAsItem` (`MemoryRecordUnit.pas` at `ec45d5f4`, where it
    # loads and saves them). Cheat Engine reads nothing else; a
    # `<DropDownReadOnly>` element is not part of its format, and is still
    # accepted here because this reader always has. Reading the element alone
    # left every read-only list in the corpus open to a typed value.
    options = {
        name for name in ("ReadOnly", "DescriptionOnly", "DisplayValueAsItem")
        if dropdown_element is not None and dropdown_element.get(name) == "1"
    }
    dropdown_read_only = "ReadOnly" in options or (_child_text(element, "DropDownReadOnly") or "").strip() == "1"
    if {"ReadOnly", "DescriptionOnly", "DisplayValueAsItem"} <= options:
        # With all three set, an entry whose value is exactly `*` is the caption
        # Cheat Engine shows for a value the list does not hold, and choosing it
        # writes nothing: its own picker cancels the edit. It is not a choice,
        # and counting it as one kept `0:Disabled`, `1:Enabled`, `*:--` from
        # reading as the on/off pair it is.
        dropdown = tuple(item for item in dropdown if item[0] != "*")
    address = _child_text(element, "Address") or ""
    # What this script's own code was read as surviving, read once: the script
    # facts below and the hand-down to the records it holds both ask it.
    own_safe = frozenset(flags_safe_to_switch_off(assembler_text)) if assembler_text else frozenset()
    if allocated is not None and assembler_text:
        # Unbounded on purpose. A bound would have to read the names past it
        # as the game's memory, which is a stop writing a flag nobody proved
        # safe, and what bounds this is already the file: every name is a
        # line of a script the size limit has admitted.
        names = _allocated_symbols(assembler_text)
        allocated.update(names)
        if script_facts is not None:
            script_facts.append(ScriptFacts(
                record_id, structure, frozenset(names), _declared_defaults(assembler_text),
                own_safe, assembler_text, _provided_symbols(assembler_text),
            ))
    for candidate in _process_candidates(address, "CT Address"):
        processes.add(candidate)
    # Cheat Engine writes `{ Game : <exe> }` into every Auto Assembler script it
    # generates, and disassembly lines carry the module too. A table that names
    # no process in any Address usually still names it here, which is the only
    # place the author's intent is recorded at all.
    if assembler_text:
        for candidate in _process_candidates(assembler_text, "CT AssemblerScript"):
            processes.add(candidate)

    # A record that declares itself read-only is a dropdown whether or not the
    # table author left the list empty. Classifying it as a value made the
    # picker offer a text field for a record that says it accepts nothing, and
    # the backend's `dropdown_read_only and dropdown_values` guards then let any
    # value through because the second half was false.
    kind = (
        "group" if group_header
        else "script" if has_assembler
        else "dropdown" if dropdown or dropdown_read_only
        else "value"
    )
    switch_on_value, unrecognised_pair = _switch_on_value(dropdown) if kind == "dropdown" else (None, None)
    switch_off_value = _other_key(dropdown, switch_on_value)
    switch_source = None if switch_on_value is None else "list"
    offsets = _first_child(element, "Offsets")
    base = _place_at(address)
    facts = RecordFacts(
        name=_plain_name(_child_text(element, "Description")),
        linked_to=_plain_name(_child_text(element, "DropDownListLink")) or None,
        place=base if offsets is None or not len(offsets) else None,
        bits=_bits_of(element, variable_type),
    )
    if records is not None:
        records.append(facts)
    if kind == "value" and facts.linked_to is None:
        if (variable_type or "").casefold() == "binary" and (_child_text(element, "BitLength") or "").strip() == "1":
            # One bit holds 0 or 1 and nothing else, and Cheat Engine reads and
            # writes that bit alone.
            switch_on_value, switch_off_value, switch_source = "1", "0", "bit"
        elif (variable_type or "").casefold() in _NUMBER_BYTES and _name_states_both_sides(description):
            switch_on_value, switch_off_value, switch_source = "1", "0", "name"
    # What the script above this record says its address holds. The address is a
    # symbol that script allocates, so this is read from the enclosing script
    # rather than from this record's own.
    # Casefolded on both sides, because Cheat Engine resolves `bEnableFlag` and
    # `benableflag` to the same symbol; so are the script's answers below.
    symbol = facts.symbol
    declared_default = (declared or {}).get(symbol) if symbol else None
    named = base[0] if base is not None and base[1] == 0 else None
    # And which script that was, which is the script whose start brings this
    # default with it: the nearest declaring one, as for the value itself.
    declaring_script = (declarers or {}).get(named) if named in (declared or {}) else None
    # Whether this record's own flag was read and found safe to write off, asked
    # of the enclosing script for the same reason `declared_default` is: the
    # address is a symbol that script allocates and the code that reads it is
    # that script's.
    switch_off_is_safe = bool(symbol) and symbol in (safe or frozenset())
    if unrecognised_pair is not None and unrecognised is not None and unrecognised_pair not in unrecognised:
        if len(unrecognised) < MAX_UNRECOGNISED_PAIRS:
            unrecognised.append(unrecognised_pair)
    controls.append(
        TableControl(
            id=record_id,
            description=description,
            path=path,
            variable_type=variable_type,
            kind=kind,
            group_header=group_header,
            has_assembler_script=has_assembler,
            attach_only=_is_attach_only(assembler_text),
            inert_alone=kind == "script" and not _activates_children(element) and inert_alone(assembler_text),
            dropdown_values=dropdown,
            dropdown_read_only=dropdown_read_only,
            switch_on_value=switch_on_value,
            switch_off_value=switch_off_value,
            switch_source=switch_source,
            declared_default=declared_default,
            owner_script_id=declaring_script,
            switch_off_is_safe=switch_off_is_safe,
            structure=structure,
        )
    )
    if owners is not None:
        owners.append(_address_symbols(address, element))

    count = 1
    # A record inside this one is read against this script's declarations as
    # well as those of the scripts above it; the nearest one wins, because that
    # is the one that allocated the symbol last.
    nested_declared = declared
    nested_declarers = declarers
    nested_safe = safe
    if assembler_text:
        own = _declared_defaults(assembler_text)
        if own:
            nested_declared = {**(declared or {}), **own}
            nested_declarers = {**(declarers or {}), **{name: record_id for name in own}}
        # Read once per script, beside its declarations, and handed down to the
        # records it holds: the answer is about this script's own code.
        #
        # The nearest script wins here exactly as it does for declarations, and
        # for the same reason: a symbol this script allocates is read by this
        # script's hooks, so an answer another script gave for the same name is
        # not about this one. Union alone would let a parent's `safe` stand for
        # a child's unsafe hook, which is the one direction this may not err in.
        nested_safe = ((safe or frozenset()) - set(own)) | own_safe
    nested = _first_child(element, "CheatEntries")
    if nested is not None:
        position = 0
        for child in nested:
            if local_tag(child.tag) == "CheatEntry":
                count += _walk_entry(
                    child, path, controls, processes, sanitized, dropped, unrecognised, nested_declared, scans, repeated, nested_safe,
                    allocated=allocated, owners=owners, structure=structure + (str(position),),
                    script_facts=script_facts, declarers=nested_declarers, records=records,
                )
                position += 1
                if count > MAX_INSPECTION_ENTRIES:
                    raise ValueError(".CT inspection exceeds entry limit")
    return count


def _unique_dropdown_label(label: str, value: str, seen: set[str]) -> str:
    """A display label no other value in this dropdown already renders as.

    Cleaning and cutting labels is what keeps a table with one decorated line
    usable, but two lines whose labels differ only in what was removed then
    render as the same controller choice, and nothing on screen says which of
    them writes which value. The value is what is actually written, so the value
    is what tells them apart; it is added to the display text only, and the
    semantic value carried alongside it is untouched.
    """
    if label not in seen:
        return label
    hint = _display_text(value, "CT dropdown label", MAX_DROPDOWN_HINT_BYTES)
    ordinal = 0
    while True:
        ordinal += 1
        suffix = f" ({hint})" if ordinal == 1 else f" ({hint}) #{ordinal}"
        # The ceiling bounds what the panel renders, so the label gives up its
        # tail to the part that distinguishes it rather than the other way
        # round.
        head = _fit(label, "CT dropdown label", max(0, MAX_DROPDOWN_LABEL_BYTES - utf8_len(suffix, "CT dropdown label")))
        candidate = f"{head}{suffix}".strip()
        if candidate and candidate not in seen:
            return candidate


# What a two-entry list says when it is an on/off switch rather than a choice
# between two named things. The labels are the whole of the rule: neither the
# variable type nor the key values decide it.
#
# `scripts/table_ui_probe.py --summary` over the 142 real tables in the sampled
# corpus: 541 records declare exactly two entries and this places 468 of them,
# 86.5%. The 73 it leaves are two named alternatives, `Male / Female`,
# `CMYK / RGB`, `Set Own Ammo / Unlimited Ammo`, and they keep their list
# because there the labels are the information. `No Gravity / Original Value`
# is why a negative word alone is not enough to decide a side.
_SWITCH_OFF_WORDS = frozenset({
    "no", "off", "disabled", "disable", "inactive", "locked", "false", "unavailable", "none",
    "deactivated", "deactivate",
    # The misspelling one author carried through every list of a table.
    "disbaled",
    "\u043d\u0435\u0442", "\u5426",
})
_SWITCH_ON_WORDS = frozenset({
    "yes", "on", "enabled", "enable", "active", "unlocked", "true", "available",
    "activated", "activate",
    "\u0434\u0430", "\u662f",
})
# Words, and nothing else: a label is `\U0001f44d ON`, `Enabled (default)` or
# `\u5426` as often as it is one bare word, so the emoji, the punctuation and the
# brackets are separators rather than something to strip by name.
_SWITCH_WORD = re.compile(r"[^\W_]+", re.UNICODE)
# How many distinct unrecognised pairs one table reports. The log line exists to
# choose the next version's vocabulary from what users actually met, and the
# corpus's 1294 dropdown records reduce to 42 distinct unplaced pairs across all
# 142 tables, so this is headroom rather than a limit anything real meets.
MAX_UNRECOGNISED_PAIRS = 64


# `bEnableGodMode:` on one line and `dd 1` under it, which is how a Cheat Engine
# script allocates and initialises a flag. The value is taken exactly as written,
# so a `(float)0.1` stays that and never compares equal to a switch's key.
_DECLARATION_RE = re.compile(
    r"(?mi)^[\t ]*([A-Za-z_]\w*)[\t ]*:[\t ]*(?:\r?\n[\t ]*)*(?:dd|dw|db|dq)[\t ]+([^\s/;]+)"
)
_ALLOCATION_RE = re.compile(r"(?mi)^[\t ]*(?:alloc|globalalloc|label)[\t ]*\([\t ]*([A-Za-z_]\w*)")
_PLACEMENT_RE = re.compile(r"(?m)^[\t ]*([A-Za-z_]\w*)[\t ]*:")
# What a script makes visible outside itself: a name it registers, and one it
# allocates globally, which Cheat Engine registers on its own.
_REGISTRATION_RE = re.compile(r"(?mi)^[\t ]*registersymbol[\t ]*\(([^)\n]*)\)")
_GLOBAL_ALLOCATION_RE = re.compile(r"(?mi)^[\t ]*globalalloc[\t ]*\([\t ]*([A-Za-z_]\w*)")
_OWN_ALLOCATION_RE = re.compile(r"(?mi)^[\t ]*alloc(?:nx|xo)?[\t ]*\([\t ]*([A-Za-z_]\w*)")
# A name that stands for an address found or written elsewhere, not for memory
# of the script's own.
_ELSEWHERE_RE = re.compile(r"(?mi)^[\t ]*(?:aobscan\w*|define)[\t ]*\([\t ]*([A-Za-z_]\w*)")
# Where a script goes over to Lua or C, and back.
_LANGUAGE_RE = re.compile(r"(?i)\{\$(lua|luacode|c|ccode|asm)\b[^}]*\}")
# An address is up to 256 KiB of a downloaded file's text, and one pattern that
# reads it again from each of its characters stops this whole process for as long
# as that takes. So none here puts two repeats that match the same text side by
# side, and none searches for something that has to be read to its end first.
#
# The parts of an address a module's name is one of: something quoted, and what
# stands between two operators. And the extension that says it is one.
_ADDRESS_PART_RE = re.compile(r'"[^"]*"|[^"\[\]+*]+')
_EXTENSION_RE = re.compile(r"\.[A-Za-z]\w*")
# One symbol and constants beside it, quoted or not, and one of those constants.
_SYMBOL_AND_OFFSETS_RE = re.compile(
    r'"?\s*([A-Za-z_]\w*)\s*(?:"\s*)?((?:[+-]\s*(?:0[xX]|\$)?[0-9A-Fa-f]{1,8}\s*){0,8})"?')
_OFFSET_RE = re.compile(r"([+-])\s*(?:0[xX]|\$)?([0-9A-Fa-f]+)")
_ADDRESS_WORD_RE = re.compile(r"\b[A-Za-z_]\w*")
# What one script's declarations may cost to read. The largest real script here
# declares 48; a file that declares more than this is not what this sentence is
# about, and the records simply keep their own defaults.
MAX_DECLARATIONS = 4096


def _public_key_bytes(element) -> int:
    """How long the signature's key is, for the log and for nothing else.

    A count that refuses the table would be a diagnostic deciding the outcome,
    which is the one thing this may not do, so text that will not encode is
    measured rather than rejected.
    """
    if element is None:
        return 0
    return len((element.text or "").strip().encode("utf-8", "replace"))


@dataclass(frozen=True)
class ScriptFacts:
    """What one script of a table allocates, declares and was read as surviving."""

    record_id: int | None
    structure: tuple[str, ...]
    allocates: frozenset[str]
    declares: dict[str, str]
    safe: frozenset[str]
    text: str = field(default="", repr=False)
    # The names switching this script on is known to give an address, which is
    # what starting it for a record outside it is decided on. `allocates` is
    # read more widely than is, because what it decides is a write left out.
    provides: frozenset[str] = frozenset()

    @cached_property
    def laid_out(self) -> dict[str, list[tuple[int, str]]]:
        """Everything this script puts at each of its names when it is switched on."""
        return declared_values(_without_disable(self.text))

    def declared_at(self, symbol: str, offset: int) -> str | None:
        """What this script puts so many bytes behind that name, or `None` where no value of its starts there."""
        if offset == 0:
            return self.declares.get(symbol)
        at = 0
        for size, text in self.laid_out.get(symbol, ()):
            if at >= offset:
                break
            at += size
        else:
            return None
        return text if at == offset else None


def _with_owner(control: TableControl, place: tuple[str, int] | None, scripts: list[ScriptFacts]) -> TableControl:
    """The record with the script that allocates it, where that was not handed down to it.

    A record under its script already has that script's declaration and its
    answer about safety handed down to it. One filed beside the script had
    neither, so the flag the script switches on by itself was neither held off
    when the script started nor named among the cheats left on.

    Switching such a record on starts its script, so this is decided on
    evidence and never on a likeness: the address is one symbol and constants
    beside it, and exactly one script of the table gives that symbol an
    address when it is switched on (`_provided_symbols`). Two are a question
    this cannot answer, and an ID the table uses for more than one script
    names none of them.

    What the script declares and how it was read are about the name itself. A
    record some bytes behind it is another number, with the default the script
    puts at exactly that place where it puts one, and nothing read of its off.
    That holds inside the script as well, where only the name is handed down:
    there it is the nearest script declaring the name, as for the name itself.
    """
    if place is None or control.owner_script_id is not None:
        # Handed down already, nearest script first.
        return control
    symbol, offset = place
    around = [
        script for script in scripts if symbol in script.declares
        and len(script.structure) < len(control.structure) and control.structure[:len(script.structure)] == script.structure]
    if around:
        nearest = max(around, key=lambda script: len(script.structure))
        return replace(control, owner_script_id=nearest.record_id, declared_default=nearest.declared_at(symbol, offset))
    defining = [script for script in scripts if symbol in script.provides]
    if len(defining) != 1 or defining[0].record_id is None:
        return control
    owner = defining[0]
    if sum(1 for script in scripts if script.record_id == owner.record_id) != 1:
        return control
    if control.structure[:len(owner.structure)] == owner.structure:
        return control
    return replace(
        control,
        owner_script_id=owner.record_id,
        declared_default=owner.declared_at(symbol, offset),
        switch_off_is_safe=offset == 0 and symbol in owner.safe,
    )


def _without_disable(script: str) -> str:
    """This script without what it runs when it is switched off."""
    kept: list[str] = []
    disabling = False
    for line in script.splitlines():
        marker = line.strip().casefold()
        if marker in {"[enable]", "[disable]"}:
            disabling = marker == "[disable]"
        elif not disabling:
            kept.append(line)
    return "\n".join(kept)


def _switched_on_code(script: str) -> str:
    """The Auto Assembler this script itself runs when it is switched on, without its comments.

    Not what a Lua or C block holds: a line there that reads like a declaration
    may be one in text the block assembles, or never does.
    """
    parts = _LANGUAGE_RE.split(_without_disable(script))
    languages = ["asm", *(part.casefold() for part in parts[1::2])]
    return "\n".join(without_comments(part) for language, part in zip(languages, parts[::2]) if language == "asm")


def _provided_symbols(script: str) -> frozenset[str]:
    """The names of this script's own memory that a record outside it can stand at once it runs.

    Cheat Engine keeps a script's allocations and labels to that script; a
    record reads only what the script registers, or allocates globally. A name
    found by a scan or defined as an address is the game's memory.
    """
    code = _switched_on_code(script)
    registered = {
        name.casefold() for names in _REGISTRATION_RE.findall(code) for name in _ADDRESS_WORD_RE.findall(names)}
    own = {name.casefold() for name in (*_OWN_ALLOCATION_RE.findall(code), *_PLACEMENT_RE.findall(code))}
    everywhere = {name.casefold() for name in _GLOBAL_ALLOCATION_RE.findall(code)}
    return frozenset((own & registered | everywhere) - {name.casefold() for name in _ELSEWHERE_RE.findall(code)})


def _allocated_symbols(script: str) -> set[str]:
    """Every name this script defines, which is where its own memory is named.

    `alloc`, `globalalloc` and `label` declare one and a `name:` line places
    it. A scan result is not one: `aobscanmodule(INJECT, ...)` names the game's
    own code, and a record at `INJECT` is the game's memory however the script
    registers the name.

    A `name:` line also places a patch in the game's code, so this reads a
    little more as the script's than is. That is the side it may err on: a
    record read as the script's keeps the value it has at a stop, while one
    read as the game's gets its off key written, and a flag nobody proved safe
    is exactly the record that write must not reach. A table's own flags are
    often placed with no `label` at all, which is why the placement counts.
    """
    names = {match.group(1).casefold() for match in _ALLOCATION_RE.finditer(script)}
    names.update(match.group(1).casefold() for match in _PLACEMENT_RE.finditer(script))
    return names


def _address_symbols(address: str, element: ET.Element) -> frozenset[str]:
    """The names this record's address is computed from, outside any bracket.

    Casefolded, because Cheat Engine resolves `bEnableFlag` and `benableflag`
    to the same symbol. What a bracket holds is a pointer read out of memory,
    and what it points at is the game's; a record carrying `<Offsets>` is the
    same, its address being only where the pointer chain starts. Nor is any
    part of a module's name one, or `"game.exe"+10` would be a script's
    memory wherever a script's header says `Game : game.exe`. Anything else
    that names a script's symbol, quoted or with a constant beside it, is that
    script's memory, which is the side this may err on.
    """
    offsets = _first_child(element, "Offsets")
    if offsets is not None and any(local_tag(child.tag) == "Offset" for child in offsets):
        return frozenset()
    outside = _ADDRESS_PART_RE.sub(_without_module, _outside_brackets(address))
    return frozenset(word.casefold() for word in _ADDRESS_WORD_RE.findall(outside))


def _outside_brackets(address: str) -> str:
    """The address with every bracket and what it holds taken out, a nested one whole.

    One without its other half is left where it is, and so is what follows it.
    """
    kept: list[str] = []
    opened: list[int] = []
    for part in re.split(r"([\[\]])", address):
        if part == "[":
            opened.append(len(kept))
        elif part == "]" and opened:
            del kept[opened.pop():]
            part = " "
        kept.append(part)
    return "".join(kept)


def _without_module(part: re.Match[str]) -> str:
    """One part of an address without the module it names, quoted or not, and everything before its extension.

    None of the words in `"game.exe"+10` is a symbol, whatever a script calls its own.
    """
    text = part.group(0)
    if text.startswith('"'):
        return " " if "." in text else text
    ends = [found.end() for found in _EXTENSION_RE.finditer(text)]
    return " " + text[ends[-1]:] if ends else text


def _declared_defaults(script: str | None) -> dict[str, str]:
    """Each symbol this script gives a value when it is switched on, casefolded, and that value."""
    if not script:
        return {}
    declared: dict[str, str] = {}
    for symbol, value in _DECLARATION_RE.findall(without_comments(_without_disable(script))):
        if len(declared) >= MAX_DECLARATIONS:
            break
        # First declaration wins, which is the one that runs, whatever the
        # case of the one after it.
        declared.setdefault(symbol.casefold(), value)
    return declared


def _switch_side(label: str) -> int | None:
    """`1` for a label that says on, `-1` for one that says off, else `None`."""
    words = {word.casefold() for word in _SWITCH_WORD.findall(unicodedata.normalize("NFKC", label))}
    says_off = bool(words & _SWITCH_OFF_WORDS)
    says_on = bool(words & _SWITCH_ON_WORDS)
    # A label that says both says neither: `Off/On` as one entry is a list of
    # choices the author wrote out, not a side of a switch.
    if says_off == says_on:
        return None
    return 1 if says_on else -1


def _switch_on_value(dropdown: tuple[tuple[str, str], ...]) -> tuple[str | None, tuple[str, str] | None]:
    """The key meaning on, or the pair that was not recognised as a switch.

    The key is whatever the author wrote, not `1`. The corpus carries four
    distinct key pairs behind these labels: `0` off and `1` on in 28 tables,
    `1` off and `0` on in 3, and one each of `1040`/`2400` and `2`/`1`. Writing
    `1` for on would switch the records in five of those 33 tables the wrong
    way, which is a cheat that reports itself on and is not.
    """
    if len(dropdown) != 2:
        return None, None
    (first_value, first_label), (second_value, second_label) = dropdown
    # Two entries that write the same value cannot switch anything, whatever
    # they are called. A table may declare that; a switch drawn for it would
    # write the same key for on and for off.
    if first_value == second_value:
        return None, None
    sides = (_switch_side(first_label), _switch_side(second_label))
    if sides == (-1, 1):
        return second_value, None
    if sides == (1, -1):
        return first_value, None
    return None, (first_label, second_label)


def _other_key(dropdown: tuple[tuple[str, str], ...], on: str | None) -> str | None:
    """The key of a two-entry list that is not `on`, where `on` is one of them."""
    return None if on is None else next((value for value, _ in dropdown if value != on), None)


# Behind every address a record may name, for one whose type does not say how
# much it holds.
MAX_STORAGE_BIT = 1 << 40
# How many bytes a record of each plain number type reads and writes.
_NUMBER_BYTES = {"byte": 1, "2 bytes": 2, "4 bytes": 4, "8 bytes": 8, "float": 4, "double": 8}
_STATED_KEY_RE = re.compile(r"(?<![\w.])(\d+)\s*[=:]")
# One word and then the end of what was said about that number. More than one
# word is a description, `0 = no reduction`, rather than a side of a switch.
_STATED_SIDE_RE = re.compile(
    r"(?<![\w.])(\d+)\s*[=:]\s*([^\W\d_]+)\s*(?=[,;:/|)\]}&]|\d+\s*[=:]|$)", re.UNICODE)


def _name_states_both_sides(name: str) -> bool:
    """Whether this name says what 0 is and what 1 is, as off and on, and no third.

    `Infinite coin (1 = On, 0 = Off)`. One side alone says nothing about the
    other: `Minimum amount (0 = Off)` is a real number everywhere but at zero.
    Only a name that gives 1 the on side, because that is the only one any
    sampled table writes and the keys here are not read from a list.
    """
    sides = {key: _switch_side(word) for key, word in _STATED_SIDE_RE.findall(name)}
    return sides == {"0": -1, "1": 1} and len(_STATED_KEY_RE.findall(name)) == 2


@dataclass(frozen=True)
class RecordFacts:
    """What settling a record after the walk needs beside its control."""

    name: str
    linked_to: str | None
    # The symbol its address is counted from and how many bytes behind it, where
    # it is that and constants, and not read through a pointer.
    place: tuple[str, int] | None = None
    # The first bit from its address this record is, and how many, or `None`
    # where its type does not say.
    bits: tuple[int, int] | None = None

    @property
    def symbol(self) -> str | None:
        """The one symbol this record's address is, where it is nothing more."""
        return self.place[0] if self.place is not None and self.place[1] == 0 else None

    @property
    def reaches(self) -> int | None:
        """How many bytes from that address a write to this record may change."""
        return None if self.bits is None else max(1, (sum(self.bits) + 7) // 8)

    @property
    def bit(self) -> int | None:
        """For a `Binary` record of one bit, which one it is."""
        return self.bits[0] if self.bits is not None and self.bits[1] == 1 else None


def _bits_of(element: ET.Element, variable_type: str | None) -> tuple[int, int] | None:
    """The first bit this record is and how many, or `None` where its type does not say."""
    kind = (variable_type or "").casefold()
    if kind != "binary":
        return (0, 8 * _NUMBER_BYTES[kind]) if kind in _NUMBER_BYTES else None
    first, length = ((_child_text(element, name) or "").strip() for name in ("BitStart", "BitLength"))
    if not re.fullmatch(r"[0-9]{0,3}", first) or not re.fullmatch(r"[0-9]{1,3}", length):
        return None
    # Nothing written is bit 0, which is what Cheat Engine starts a record at.
    return int(first or 0), int(length)


def _plain_name(text: str | None) -> str:
    """A record's name as one record names another: its quotes off, nothing else."""
    name = text or ""
    return name[1:-1] if len(name) > 1 and name[0] == name[-1] == '"' else name


def _place_at(address: str) -> tuple[str, int] | None:
    """The one symbol this address is counted from, casefolded, and how many bytes behind it, or `None` for any other.

    The one reading of it, for which script a record belongs to and for which
    records stand in the same memory: `bFlag+C` and `bFlag+8+4` are one place,
    and every constant is hexadecimal, as Cheat Engine reads it.
    """
    found = _SYMBOL_AND_OFFSETS_RE.fullmatch(address.strip())
    if found is None:
        return None
    return found.group(1).casefold(), sum(
        int(digits, 16) * (-1 if sign == "-" else 1) for sign, digits in _OFFSET_RE.findall(found.group(2)))


def _with_shared_storage(controls: list[TableControl], records: list[RecordFacts]) -> list[TableControl]:
    """Say where each record stands whose memory another record of the table stands in as well.

    Compared by bits from one symbol, so two records of one flag share it and
    two bits of one byte do not. A type that does not say how much it holds is
    taken to hold everything behind its address, which is the side that leaves
    something unwritten.
    """
    placed: dict[str, list[tuple[int, int, int]]] = {}
    for index, (control, facts) in enumerate(zip(controls, records)):
        if control.id is None or control.kind not in {"value", "dropdown"} or facts.place is None:
            continue
        name, offset = facts.place
        first, count = facts.bits or (0, 0)
        first += offset * 8
        placed.setdefault(name, []).append((first, first + count - 1 if count else MAX_STORAGE_BIT, index))
    shared: dict[int, tuple[str, int, int]] = {}
    for name, spans in placed.items():
        # In order of where they start, so whatever a record reaches back into
        # reaches the one that has come furthest so far.
        furthest: tuple[int, int, int] | None = None
        for span in sorted(spans):
            if furthest is not None and span[0] <= furthest[1]:
                for first, last, index in (furthest, span):
                    shared[index] = (name, first, last)
            furthest = span if furthest is None else max(furthest, span, key=lambda one: one[1])
    return [replace(control, storage=shared[index]) if index in shared else control for index, control in enumerate(controls)]


def _with_linked_lists(
    controls: list[TableControl], records: list[RecordFacts], unrecognised: list[tuple[str, str]],
) -> tuple[list[TableControl], int, int]:
    """Give each record that names another record's list that list.

    `<DropDownListLink>` is how a table shares one list among many records, and
    everything about the list is then the other record's: its entries and
    whether it may be typed over (`getlinkedDropDownMemrec` and the getters
    beside it in `MemoryRecordUnit.pas` at `ec45d5f4`). A record's own list is
    not read once it names another. The name is looked up without regard to
    case, and a group header may hold the list as well as a cheat may.

    Cheat Engine keeps one record per name, the last it was told of. Several of
    one name are used here only where those with a list agree, because which
    of them it keeps is the order it loaded them in. A record that names one
    that itself names another is followed; a circle has no list.

    A read-only list with nothing in it is a list all the same, whether its
    author left it empty, wrote only a caption, or wrote more than this
    carries: what names it takes no value, where a name nothing answers to
    leaves the record as it was.
    """
    by_name: dict[str, list[int]] = {}
    for index, facts in enumerate(records):
        if facts.name:
            by_name.setdefault(facts.name.casefold(), []).append(index)
    settled: dict[str, tuple[tuple[tuple[str, str], ...], bool] | None] = {}

    def list_of(name: str) -> tuple[tuple[tuple[str, str], ...], bool] | None:
        # Walked rather than recursed: a chain is as long as the table says.
        chain: list[str] = []
        found: tuple[tuple[tuple[str, str], ...], bool] | None = None
        key = name.casefold()
        while key not in settled and key not in chain:
            chain.append(key)
            own = [controls[index] for index in by_name.get(key, ()) if records[index].linked_to is None
                   and controls[index].dropdown_values]
            if not own:
                own = [controls[index] for index in by_name.get(key, ()) if records[index].linked_to is None
                       and controls[index].dropdown_read_only]
            if own:
                first = own[0]
                if all((other.dropdown_values, other.dropdown_read_only) == (first.dropdown_values, first.dropdown_read_only)
                       for other in own):
                    found = (first.dropdown_values, first.dropdown_read_only)
                break
            onward = {records[index].linked_to.casefold() for index in by_name.get(key, ())
                      if records[index].linked_to is not None}
            if len(onward) != 1:
                break
            key = onward.pop()
        else:
            found = settled.get(key)
        for step in chain:
            settled[step] = found
        return found

    answer: list[TableControl] = []
    linked = unresolved = 0
    for control, facts in zip(controls, records):
        if facts.linked_to is None or control.kind not in {"value", "dropdown"}:
            answer.append(control)
            continue
        found = list_of(facts.linked_to)
        if found is None:
            unresolved += 1
            answer.append(control)
            continue
        linked += 1
        values, read_only = found
        on, pair = _switch_on_value(values)
        if pair is not None and pair not in unrecognised and len(unrecognised) < MAX_UNRECOGNISED_PAIRS:
            unrecognised.append(pair)
        answer.append(replace(
            control, kind="dropdown", dropdown_values=values, dropdown_read_only=read_only, dropdown_linked=True,
            switch_on_value=on, switch_off_value=_other_key(values, on), switch_source=None if on is None else "link",
        ))
    return answer, linked, unresolved


def _with_flags_the_code_proves(
    controls: list[TableControl], records: list[RecordFacts], scripts: list[ScriptFacts], lua: list[str],
) -> list[TableControl]:
    """Mark the records whose number the table's own scripts read only as off or on.

    Asked only of a plain whole number at a symbol exactly one script
    allocates and declares as 0 or 1.
    """
    allocated: dict[str, int] = {}
    for script in scripts:
        for name in script.allocates:
            allocated[name] = allocated.get(name, 0) + 1
    asked: dict[int, str] = {}
    widths: dict[str, int] = {}
    for index, (control, facts) in enumerate(zip(controls, records)):
        width = _NUMBER_BYTES.get((control.variable_type or "").casefold())
        if (control.kind != "value" or control.switch_on_value is not None or facts.symbol is None
                or control.owner_script_id is None or width is None
                or (control.variable_type or "").casefold() in {"float", "double"}
                or allocated.get(facts.symbol) != 1 or zero_or_one(control.declared_default) is None):
            continue
        asked[index] = facts.symbol
        widths[facts.symbol] = max(width, widths.get(facts.symbol, 0))
    proven = two_valued_flags((script.text for script in scripts), lua, widths)
    if not proven:
        return controls
    return [
        replace(control, switch_on_value="1", switch_off_value="0", switch_source="code")
        if asked.get(index) in proven else control
        for index, control in enumerate(controls)
    ]


# One digit, which is the same number in every base, as a list or a script writes it.
_ONE_DIGIT_RE = re.compile(r"(?:\(int\))?[#$]?(?:0x)?0*([0-9])", re.IGNORECASE)


def _one_digit(text: str | None) -> str | None:
    found = _ONE_DIGIT_RE.fullmatch((text or "").strip())
    return found.group(1) if found else None


def _declared_bit(values: list[tuple[int, str]], bit: int) -> str | None:
    """This bit of what a script declares at one symbol, or `None` where that is not to be read."""
    if bit < 0:
        return None
    for size, text in values:
        if bit < size * 8:
            whole = written_number(text)
            return None if whole is None else str(whole >> bit & 1)
        bit -= size * 8
    return None


def _with_defaults_as_their_keys(
    controls: list[TableControl], records: list[RecordFacts], scripts: list[ScriptFacts],
) -> list[TableControl]:
    """Write what a script declares for a switch as the key it equals.

    Everything that asks whether a script brings a cheat on with it compares
    the declaration with the on key as text, here and in the panel, and a
    script writes `#1`, `01` or `00000001` as readily as the list beside it
    writes `1`. Read literally such a cheat came on with its script, neither
    held off nor named. Only one digit is compared, which is one number
    whatever base either side is in, and a floating-point record is left alone,
    because `dd 1` is not the number 1 there. A record of one bit is read out of
    everything the script declares there, whichever way it came to be a switch:
    `dd 3` is on for bit 0, and for bit 1 of `dd 1` it is off. So is one some
    bytes behind the name, wherever in a number its own bit falls.
    """
    answer = []
    # Which script a record's default came from, by its ID and that name: the
    # ID alone may stand on more than one script of a table.
    owners = {(script.record_id, name): index for index, script in reversed(list(enumerate(scripts))) for name in script.declares}
    for control, facts in zip(controls, records):
        if facts.bit is not None and (control.declared_default is not None or control.owner_script_id is not None):
            symbol, offset = facts.place or (None, 0)
            owner = owners.get((control.owner_script_id, symbol))
            control = replace(control, declared_default=None if owner is None else _declared_bit(
                scripts[owner].laid_out.get(symbol, []), offset * 8 + facts.bit))
        declared, kind = _one_digit(control.declared_default), (control.variable_type or "").casefold()
        if control.switch_on_value is not None and declared is not None and kind not in {"float", "double"}:
            for key in (control.switch_on_value, control.switch_off_value):
                if _one_digit(key) == declared:
                    control = replace(control, declared_default=key)
        answer.append(control)
    return answer


def _with_only_writes_that_fit(
    controls: list[TableControl], records: list[RecordFacts], scripts: list[ScriptFacts],
) -> list[TableControl]:
    """Take back the safety of a switch whose off key is not known to land on its flag alone.

    `flags_safe_to_switch_off` answers for a symbol, and what is written is a
    record: one of four bytes over a `db` flag writes the three bytes the
    script put after it as well. So the record has to fit in what the script
    declares there, and two records of one flag have to agree on which key is
    off, because holding the cheat off through one of them would switch it on
    through the other. Either way the whole flag is left alone, as the proof
    read from the hook itself leaves it. Where two scripts use one name, it is
    the smaller declaration that a record has to fit.
    """
    if not any(control.switch_off_is_safe and control.switch_off_value is not None for control in controls):
        return controls
    held = bytes_held(script.text for script in scripts)
    keys: dict[str, set[str]] = {}
    fits: dict[str, bool] = {}
    for control, facts in zip(controls, records):
        if control.switch_off_value is None or facts.symbol is None or not control.script_owned:
            continue
        keys.setdefault(facts.symbol, set()).add(_one_digit(control.switch_off_value) or control.switch_off_value)
        fits[facts.symbol] = (
            fits.get(facts.symbol, True) and facts.reaches is not None and facts.reaches <= held.get(facts.symbol, 0))
    return [
        replace(control, switch_off_is_safe=False)
        if control.switch_off_is_safe and control.switch_off_value is not None
        and not (facts.symbol in fits and fits[facts.symbol] and len(keys[facts.symbol]) == 1) else control
        for control, facts in zip(controls, records)
    ]


def _with_hooks_that_skip_the_cheat(
    controls: list[TableControl], records: list[RecordFacts], scripts: list[ScriptFacts], lua: list[str],
) -> list[TableControl]:
    """Mark the switches whose key for off was read to leave the game's own code running.

    After everything that settles what a record's off key is, because the
    answer is about that key. Only a flag one script allocates and no other
    code of the table names is asked about: a second reader of it is a hook
    this answer would not cover.
    """
    allocated: dict[str, list[int]] = {}
    for position, script in enumerate(scripts):
        for name in script.allocates:
            allocated.setdefault(name, []).append(position)
    asked: dict[int, str] = {}
    keys: dict[str, set[int | None]] = {}
    widths: dict[str, int] = {}
    for index, (control, facts) in enumerate(zip(controls, records)):
        kind = (control.variable_type or "").casefold()
        if (control.switch_on_value is None or control.switch_off_value is None or control.switch_off_is_safe
                or facts.symbol is None or not control.script_owned
                or kind not in _NUMBER_BYTES or kind in {"float", "double"} or len(allocated.get(facts.symbol, ())) != 1):
            continue
        # One digit is the same number whichever base the record is shown in.
        key = control.switch_off_value.strip()
        keys.setdefault(facts.symbol, set()).add(int(key) if key.isascii() and key.isdigit() and len(key) == 1 else None)
        widths[facts.symbol] = max(_NUMBER_BYTES[kind], widths.get(facts.symbol, 0))
        asked[index] = facts.symbol
    wanted: dict[int, dict[str, tuple[int, int]]] = {}
    for symbol, values in keys.items():
        if len(values) == 1 and (off := next(iter(values))) is not None:
            wanted.setdefault(allocated[symbol][0], {})[symbol] = (off, widths[symbol])
    if not wanted:
        return controls
    named_by: dict[str, set[int]] = {symbol: set() for symbol in keys}
    for position, text in enumerate([*(script.text for script in scripts), *lua]):
        for word in re.findall(r"[A-Za-z_]\w*", text):
            if (symbol := word.casefold()) in named_by:
                named_by[symbol].add(position)
    proven: set[str] = set()
    for position, symbols in wanted.items():
        alone = {symbol: key for symbol, key in symbols.items() if named_by[symbol] == {position}}
        proven |= flags_that_skip_to_the_games_code(scripts[position].text, alone)
    return [
        replace(control, switch_off_is_safe=True) if asked.get(index) in proven else control
        for index, control in enumerate(controls)
    ]


def _parse_dropdown(raw: str, sanitized: list[str] | None = None, dropped: list[str] | None = None) -> tuple[tuple[str, str], ...]:
    if utf8_len(raw, "CT dropdown") > MAX_DROPDOWN_BYTES:
        # This record's list is dropped, not the table. It was the last limit in
        # here that still refused a whole file for one record: a good table of
        # 323 entries was unreadable, and therefore unusable and unloadable,
        # because one of its item lists was 12 KiB over. Every other limit in
        # this parser already drops what it cannot carry and counts it, which is
        # what let the four tables refused for one label or one over-long value
        # be imported.
        if dropped is not None:
            dropped.append(DROPPED_VALUE_LIST)
        return ()
    values: list[tuple[str, str]] = []
    labels: set[str] = set()
    for line in raw.splitlines():
        # Values are executable table semantics; do not normalize their
        # whitespace.  Only labels are presentation text.
        if not line.strip():
            continue
        value, sep, label = line.partition(":")
        if not value.strip():
            continue
        if len(values) >= MAX_DROPDOWN_VALUES:
            # Counted once per value actually left out. A single marker raised
            # as soon as the limit was reached said that a list ending exactly
            # on the limit had lost something, and that a list which lost a
            # thousand values had lost one.
            if dropped is not None:
                dropped.append("CT dropdown value beyond the limit")
            continue
        if utf8_len(value, "CT dropdown value") > MAX_DROPDOWN_VALUE_BYTES:
            # The value is table semantics and is never trimmed, so a line this
            # cannot carry is dropped. One of 82 sampled tables was refused
            # outright for a single such line.
            if dropped is not None:
                dropped.append("CT dropdown value")
            continue
        display_label = label.strip() if sep else value
        display_label = _display_text(display_label, "CT dropdown label", MAX_DROPDOWN_LABEL_BYTES, sanitized)
        # A label that cleaned down to nothing renders as its own value, which
        # is what the picker already showed for a blank one.
        display_label = display_label or _display_text(value, "CT dropdown label", MAX_DROPDOWN_LABEL_BYTES)
        display_label = _unique_dropdown_label(display_label, value, labels)
        labels.add(display_label)
        values.append((value, display_label))
    return tuple(values)


def _process_candidates(text: str, field: str = "CT Address") -> tuple[str, ...]:
    if utf8_len(text, field) > MAX_ADDRESS_HINT_BYTES:
        raise ValueError(f".{field.removeprefix('CT ')} exceeds process-hint scan limit")
    out: list[str] = []
    seen: set[str] = set()
    for match in _PROCESS_RE.finditer(text.replace("\t", " ")):
        raw_name = Path(match.group(1)).name
        name = _display_text(raw_name, "CT process hint", 1024)
        # Unlike a label, this is offered as the executable to attach to. A name
        # that had a spoofing character removed must not be presented under the
        # cleaned spelling it was made to imitate, so it is dropped instead.
        if name != raw_name:
            continue
        key = name.casefold()
        if key.endswith(".exe") and key not in seen:
            seen.add(key)
            out.append(name)
            if len(out) > MAX_PROCESS_CANDIDATES:
                raise ValueError(".CT contains too many process hints")
    return tuple(out)


def _display_text(value: str, field: str, max_bytes: int, sanitized: list[str] | None = None) -> str:
    """Normalize untrusted CT text that is rendered in the Decky UI.

    Semantic values such as dropdown values are kept byte-for-byte separately;
    only display text is normalized. Invisible and bidirectional formatting
    characters are removed, so a table cannot visually spoof a filename, a
    process or a control label.

    Removing them rather than refusing the table is the whole point. Measured
    across a sample of 82 tables served by FearLess, three carried a control
    description with such a character and one carried an over-long dropdown
    value: refusing cost the user the entire table, which was otherwise
    perfectly good, for a decoration in one label. The project already holds
    that a validation failure drops the value, the row or the page it belongs
    to and never a table that is otherwise obtainable. What is dropped is
    counted rather than swallowed, because a label that had a spoofing
    character removed is exactly the thing worth being told about.
    """
    text = unicodedata.normalize("NFC", value)
    text = re.sub(r"[\t\r\n]+", " ", text).strip()
    cleaned = "".join(ch for ch in text if not is_unsafe_display_character(ch))
    if cleaned != text and sanitized is not None:
        sanitized.append(field)
    # The byte ceiling bounds what the panel has to render. Cutting the label to
    # it costs a long name its tail; raising cost the table.
    return _fit(cleaned, field, max_bytes)


def _fit(text: str, field: str, max_bytes: int) -> str:
    """The longest leading part of `text` that fits the field's byte ceiling."""
    return fit_utf8(text, field, max_bytes)


def _first_child(element: ET.Element, name: str) -> ET.Element | None:
    return next((child for child in element if local_tag(child.tag) == name), None)


def _child_text(element: ET.Element, name: str) -> str | None:
    child = _first_child(element, name)
    return child.text if child is not None else None


def _optional_text(value: str | None) -> str | None:
    if value is None:
        return None
    text = value.strip()
    return text or None


def _normalize_sha(value: object) -> str:
    if not isinstance(value, str):
        raise ValueError("inspection SHA-256 must be a string")
    digest = value.strip().lower()
    if not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("inspection SHA-256 must be a 64-character hexadecimal digest")
    return digest



def _reject_dtd_and_entities_bytes(data: bytes) -> None:
    probe = data.upper()
    if any(marker in probe for marker in _FORBIDDEN_XML_MARKERS):
        raise TableContentError(".CT XML DTD/entity declarations are not accepted")
