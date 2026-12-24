#!/usr/bin/env python3
"""What a table scans for, whether a game's program holds it, and what it switches on by itself.

Three questions, one reader. Over a directory of `.CT` files it reports what the
production parser read out of them and what it refused, which is how the shapes
real tables carry are measured rather than guessed: the corpus this project
keeps writes the same byte pattern several different ways, comments scans out,
and calls Cheat Engine's Lua scanner with names that look like the Auto
Assembler directives and are not. Against one table and one executable it runs
the check the panel runs and prints what it found, with what it cost.

    python3 scripts/ct_scan_survey.py --tables build/corpus/store/sha256
    python3 scripts/ct_scan_survey.py --table <file.CT> --executable <game.exe>
    python3 scripts/ct_scan_survey.py --table <file.CT> --executable <game.exe> --repeat 3
    python3 scripts/ct_scan_survey.py --tables <dir> --json
    python3 scripts/ct_scan_survey.py --tables <dir> --repair-coverage
    python3 scripts/ct_scan_survey.py --table <file.CT> --flags
    python3 scripts/ct_scan_survey.py --table-sha <first 8+ hex of its SHA-256> --scripts
    python3 scripts/ct_scan_survey.py --tables <dir> --flags
    python3 scripts/ct_scan_survey.py --tables <dir> --parameters --include-installed --json
    python3 scripts/ct_scan_survey.py --tables <dir> --startup-plans --include-installed --json
    python3 scripts/ct_scan_survey.py --tables <dir> --startup-plans --baseline HEAD
    python3 scripts/ct_scan_survey.py --tables <dir> --dropdowns --include-installed
    python3 scripts/ct_scan_survey.py --tables <dir> --dropdowns --baseline HEAD
    python3 scripts/ct_scan_survey.py --tables <dir> --inspection --baseline HEAD

It reads and nothing else: no table is stored, no game is started, and the
executable is opened through the same bounded reader the product uses. The
number it prints for a check is this machine's, so report it with the machine
and the file's size beside it.
"""

from __future__ import annotations

import argparse
import collections
from dataclasses import asdict
from hashlib import sha256
import json
from pathlib import Path
import platform
import re
import sys
import time
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "py_modules"))

from ce_decky.ct_inspector import inspect_table  # noqa: E402
from ce_decky import ct_machinery as machinery  # noqa: E402
from ce_decky import __version__ as product_version  # noqa: E402
from ce_decky.profiles import ConfiguredValue, GameProfile, StartupPreference  # noqa: E402
from ce_decky.session_protocol import effective_startup_plan  # noqa: E402
from ce_decky.ct_scans import (  # noqa: E402
    ScanParseError,
    assert_only_scans_dropped,
    check_executable,
    compile_pattern,
    drop_unmatched_scans,
    executable_is_packed,
    read_scans,
)

# The reader's own line-by-line refusal, which is what the `--tables` mode is
# about: the reason alone is what the product wants from one, and a report
# wants the line that produced it.
from ce_decky.ct_scans import _scan_from_line  # noqa: E402

# What one table may hold before this stops reading it, which is the bound the
# production store works under rather than a choice made here.
MAX_TABLE_BYTES = 32 * 1024 * 1024

# How many of the flags a table leaves switched on this names. The count is the
# answer; the names are there to be recognised in the picker, and a table with
# dozens of them would otherwise print a page of them.
MAX_NAMED_FLAGS = 40

# What the store refuses outright, for the same reason it does: a table is
# untrusted XML, and an entity declaration is how one makes a reader expand
# itself to death. This helper is pointed at whatever a developer downloaded.
_FORBIDDEN_XML = (b"<!DOCTYPE", b"<!ENTITY")


def _scripts(path: Path) -> list[str]:
    """Every Auto Assembler script one table carries, in document order."""
    if path.stat().st_size > MAX_TABLE_BYTES:
        raise ValueError("that table is larger than one this reads")
    data = path.read_bytes()
    probe = data.upper()
    if any(marker in probe for marker in _FORBIDDEN_XML):
        raise ValueError("that table declares a DTD or an entity, which this does not expand")
    root = ET.fromstring(data)
    return [
        element.text for element in root.iter()
        if element.tag.rsplit("}", 1)[-1] == "AssemblerScript" and element.text
    ]


def _table_scans(path: Path) -> list:
    """The scans one whole table declares, with a name read once."""
    return _table_scans_and_repeats(path)[0]


def _table_scans_and_repeats(path: Path) -> tuple[list, list[str]]:
    """The same list, and the symbols the table uses for more than one pattern.

    The product reads a symbol once per table and answers for none that stands
    for different code in different scripts, so which tables carry that shape is
    a question a report has to be able to ask.
    """
    found = []
    first: dict[str, object] = {}
    repeated: set[str] = set()
    for script in _scripts(path):
        for scan in read_scans(script)[0]:
            key = scan.name.casefold()
            was = first.get(key)
            if was is None:
                first[key] = scan
                found.append(scan)
            elif (was.directive, was.module, was.pattern) != (scan.directive, scan.module, scan.pattern):
                repeated.add(scan.name)
    return found, sorted(repeated)


def _example(script: str, reason: str) -> str:
    """One line that produced this reason, so a refusal can be looked at.

    Found by reading the script again rather than carried out of the parser:
    what a report wants is the line, and what the product wants from a refusal
    is the reason alone.
    """
    for line in script.splitlines():
        try:
            _scan_from_line(line)
        except ScanParseError as exc:
            if str(exc) == reason:
                return line.strip()[:160]
    return ""


def survey_tables(root: Path) -> dict[str, object]:
    """What the parser read out of a directory of tables, and what it refused."""
    tables = scripts = scans = 0
    with_scans = 0
    no_fast_path = 0
    refusals: collections.Counter[str] = collections.Counter()
    examples: dict[str, str] = {}
    lengths: collections.Counter[int] = collections.Counter()
    per_script: collections.Counter[int] = collections.Counter()
    # Which of Cheat Engine's three scanners each pattern is looked for with.
    # Only one of them names a file, and that is the only one a file on disk can
    # answer for, so how much of a corpus it covers is a number worth having
    # rather than assuming.
    directives: collections.Counter[str] = collections.Counter()
    # Symbols one table uses for more than one pattern. The product answers for
    # none of them, so how common that shape is decides what that costs.
    repeated_symbols = repeated_tables = 0
    unreadable = 0
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.suffix.lower() != ".ct":
            continue
        tables += 1
        try:
            found_scripts = _scripts(path)
        except (OSError, ValueError, ET.ParseError):
            unreadable += 1
            continue
        table_scans = 0
        for script in found_scripts:
            scripts += 1
            found, refused = read_scans(script)
            per_script[len(found)] += 1
            table_scans += len(found)
            for scan in found:
                scans += 1
                directives[scan.directive] += 1
                lengths[len(scan.pattern.split())] += 1
                if compile_pattern(scan.pattern) is None:
                    no_fast_path += 1
            for reason in refused:
                refusals[reason] += 1
                examples.setdefault(reason, _example(script, reason))
        if table_scans:
            with_scans += 1
        try:
            repeats = _table_scans_and_repeats(path)[1]
        except (OSError, ValueError, ET.ParseError):
            repeats = []
        if repeats:
            repeated_tables += 1
            repeated_symbols += len(repeats)
    ordered = sorted(lengths.elements())
    return {
        "tables": tables,
        "unreadable": unreadable,
        "tables_with_scans": with_scans,
        "scripts": scripts,
        "scans": scans,
        "scans_with_no_fast_path": no_fast_path,
        "scans_by_directive": dict(sorted(directives.items())),
        "repeated_symbols": repeated_symbols,
        "tables_with_a_repeated_symbol": repeated_tables,
        "scans_per_script": dict(sorted(per_script.items())),
        "pattern_bytes": {
            "min": ordered[0] if ordered else 0,
            "median": ordered[len(ordered) // 2] if ordered else 0,
            "max": ordered[-1] if ordered else 0,
        },
        "refused": [
            {"reason": reason, "count": count, "example": examples[reason]}
            for reason, count in refusals.most_common()
        ],
    }


def check_one(table: Path, executable: Path, repeat: int) -> dict[str, object]:
    """The check the panel runs, on one table against one program."""
    scans, repeated = _table_scans_and_repeats(table)
    runs = []
    result = None
    for _ in range(max(1, repeat)):
        started = time.monotonic()
        result = check_executable(executable, scans)
        runs.append(round(time.monotonic() - started, 3))
    assert result is not None
    return {
        "host": f"{platform.system()} {platform.machine()}",
        "table": table.name,
        "executable": executable.name,
        "executable_bytes": executable.stat().st_size,
        "wrapper": executable_is_packed(executable),
        "scans": len(scans),
        # Symbols this table uses for more than one pattern. The product answers
        # for none of them, because which occurrence a cheat uses is not
        # something a name says.
        "repeated_symbols": repeated,
        "seconds": runs,
        **result.as_dict(),
    }


def repair_coverage(root: Path) -> dict[str, object]:
    """How much of a corpus the repair could produce a proven table for.

    One scan at a time, over every table: the transform runs, both proofs run,
    and the bytes are thrown away. A scan counts as repairable when a table with
    that one pattern missing is one this would store.

    Counted by directive as well as in total, because only one of the three says
    where it searches. `aobscan` and `aobscanregion` look in more of the running
    game than any file on disk holds, so the product never removes one on the
    strength of a file: what they contribute here is the difference between what
    the transform can do and what a user can actually be offered.
    """
    tables = unreadable = scans = repairable = 0
    tables_with_repair = tables_fully = 0
    tables_with_offer = tables_fully_offered = 0
    by_directive: collections.Counter[str] = collections.Counter()
    repairable_by_directive: collections.Counter[str] = collections.Counter()
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.suffix.lower() != ".ct":
            continue
        tables += 1
        try:
            found = _table_scans(path)
            blob = path.read_bytes()
        except (OSError, ValueError, ET.ParseError):
            unreadable += 1
            continue
        if not found:
            continue
        here = offered = 0
        for scan in found:
            scans += 1
            by_directive[scan.directive] += 1
            try:
                derived, _repair = drop_unmatched_scans(blob, [scan.name])
                assert_only_scans_dropped(blob, derived, [scan.name])
            except (ValueError, ET.ParseError):
                # A proof that refused, which is the ordinary answer and the
                # reason this counts rather than lists.
                continue
            repairable += 1
            repairable_by_directive[scan.directive] += 1
            here += 1
            if scan.directive == "aobscanmodule" and scan.module:
                offered += 1
        if here:
            tables_with_repair += 1
            if here == len(found):
                tables_fully += 1
        if offered:
            tables_with_offer += 1
            # Every scan this table makes, and every one of them looked for in a
            # file this could read: the only shape where the whole table is
            # something a user can be offered a working copy of.
            if offered == len(found):
                tables_fully_offered += 1
    return {
        "tables": tables,
        "unreadable": unreadable,
        "scans": scans,
        "repairable": repairable,
        "scans_by_directive": dict(sorted(by_directive.items())),
        "repairable_by_directive": dict(sorted(repairable_by_directive.items())),
        "tables_with_a_repairable_scan": tables_with_repair,
        "tables_fully_repairable": tables_fully,
        "tables_a_repair_can_be_offered_for": tables_with_offer,
        "tables_fully_offerable": tables_fully_offered,
    }


def repair_one(table: Path, scans: list[str]) -> dict[str, object]:
    """What dropping those scans from one table would take out, proved.

    Read only: the repaired bytes are produced, proved and thrown away. What
    comes back is what the repair costs - how many blocks and lines went, how
    many bytes, and which cheats lost the address they were reached by - which
    is what decides whether a repair is worth offering at all.
    """
    blob = table.read_bytes()
    derived, repair = drop_unmatched_scans(blob, scans)
    assert_only_scans_dropped(blob, derived, scans)
    return {"table": table.name, "proved": True, **repair.as_dict()}


def flags_one(table: Path) -> dict[str, object]:
    """Which of one table's own flags it switches on, and which may be written off.

    Read through the production inspector rather than out of the scripts here,
    because what the product acts on is the record's own answer: a flag is a
    record whose address its enclosing script allocates and whose declared
    default is that script's on key, and whether it may be written off is what
    `ct_hooks` established from the code that reads it.

    The list that matters is the refused one. Those are the cheats CE Decky
    leaves switched on when it starts a script for something else, and the
    reason a number in a field note is a number somebody can reproduce.
    """
    data = table.read_bytes()
    if len(data) > MAX_TABLE_BYTES:
        raise ValueError("that table is larger than one this reads")
    found = inspect_table(table, sha256(data).hexdigest())
    declared = [
        control for control in found.controls
        if control.declared_default is not None and control.declared_default == control.switch_on_value
    ]
    safe = [control for control in declared if control.switch_off_is_safe is True]
    refused = [control for control in declared if control.switch_off_is_safe is not True]
    return {
        "table": table.name,
        "sha256": found.sha256,
        "controls": len(found.controls),
        "switched_on_by_the_table": len(declared),
        "safe_to_switch_off": len(safe),
        "left_on": [" > ".join(control.path) for control in refused[:MAX_NAMED_FLAGS]],
        "left_on_count": len(refused),
    }


def flags_corpus(root: Path) -> dict[str, object]:
    """The same question over a directory, which is how a shape is measured.

    One row per table would be a report nobody reads; what a corpus answers is
    how common the shape is and how much of it this reader can follow.
    """
    tables = 0
    unreadable = 0
    with_flags = 0
    declared = 0
    safe = 0
    fully_readable = 0
    for path in sorted(root.rglob("*")):
        # The same walk the scan survey makes: a directory of tables holds the
        # store's own files beside them, and one that is not a table is not a
        # table this could not read.
        if not path.is_file() or path.suffix.lower() != ".ct":
            continue
        tables += 1
        try:
            answer = flags_one(path)
        except (OSError, ValueError, ET.ParseError):
            unreadable += 1
            continue
        declared += int(answer["switched_on_by_the_table"])
        safe += int(answer["safe_to_switch_off"])
        if int(answer["switched_on_by_the_table"]) > 0:
            with_flags += 1
            if int(answer["left_on_count"]) == 0:
                fully_readable += 1
    return {
        "tables": tables,
        "unreadable": unreadable,
        "tables_that_switch_something_on": with_flags,
        "tables_whose_flags_are_all_readable": fully_readable,
        "switched_on_by_the_table": declared,
        "safe_to_switch_off": safe,
    }


def _assembly_lines(source: str) -> list[str]:
    source = re.sub(r"\{[^{}]*\}", "", source)
    return [line for raw in source.splitlines() if (line := raw.split("//", 1)[0].strip().casefold())]


_PARAMETER_READ_RE = re.compile(
    r"^(?:mov|movsx|movsxd|movzx|imul|add|sub|and|or|xor|cmp|test|"
    r"v?mov(?:ss|sd|aps|ups|apd|upd)|v?(?:mul|add|sub|div|min|max|sqrt)(?:ss|sd|ps|pd))"
    r"\s+[a-z][a-z0-9]*,.*\[\s*([A-Za-z_]\w*)\s*\]", re.I)


def parameters_one(table: Path) -> dict[str, object]:
    """Report numeric candidates and actual startup plans, with no inference.

    A direct assembly read is evidence for review, not permission for a write.
    Synthetic plans exercise a candidate off/on with its enclosing scripts and
    declared numeric switches on. No table code or runtime command is executed.
    """
    if table.stat().st_size > MAX_TABLE_BYTES:
        raise ValueError("that table is larger than one this reads")
    data = table.read_bytes()
    found = inspect_table(table, sha256(data).hexdigest())
    root = ET.fromstring(data)  # The inspector already refused DTDs/entities.
    entries = {}
    for element in root.iter():
        if element.tag.rsplit("}", 1)[-1] != "CheatEntry":
            continue
        # Match the production inspector's first-child semantics for repeated fields.
        fields = {}
        for child in element:
            fields.setdefault(child.tag.rsplit("}", 1)[-1], child.text or "")
        try:
            entries[int(fields.get("ID", ""))] = (fields, element)
        except ValueError:
            continue
    candidates = []
    for control in found.controls:
        if (control.id is None or control.id in found.ambiguous_record_ids
                or control.kind not in {"value", "dropdown"} or control.switch_on_value is not None
                or (control.variable_type or "").casefold() not in {"byte", "2 bytes", "4 bytes", "8 bytes", "float", "double"}
                or control.owner_script_id is None):
            continue
        fields, element = entries[control.id]
        address = fields.get("Address", "").strip().casefold()
        owner_fields = entries.get(control.owner_script_id, ({}, None))[0]
        lines = _assembly_lines(owner_fields.get("AssemblerScript", ""))
        pointer = any(child.tag.rsplit("}", 1)[-1] == "Offsets" and len(child) for child in element)
        read_at = [] if pointer else [index for index, line in enumerate(lines)
                                     if (match := _PARAMETER_READ_RE.fullmatch(line)) and match[1] == address]
        row = {"record_id": control.id, "name": " > ".join(control.path), "address": address,
               "owner_script_id": control.owner_script_id, "pointer_offsets": pointer,
               "direct_reads": [lines[index] for index in read_at[:3]],
               "read_contexts": [lines[max(0, index - 6):index + 5] for index in read_at[:3]]}
        if read_at:
            parents = [candidate for candidate in found.controls if candidate.id is not None
                       and (candidate.kind == "script" or candidate.switch_on_value is not None)
                       and len(candidate.structure) < len(control.structure)
                       and control.structure[:len(candidate.structure)] == candidate.structure]
            row["startup"] = {}
            for active in (False, True):
                preferences = {candidate.id: StartupPreference(candidate.id, True, candidate.switch_on_value) for candidate in parents}
                preferences.setdefault(control.owner_script_id, StartupPreference(control.owner_script_id, True, None))
                preferences[control.id] = StartupPreference(control.id, active, None)
                sample = control.dropdown_values[0][0] if control.dropdown_read_only and control.dropdown_values else "8"
                profile = GameProfile(1, "Static corpus probe", False, table_sha256=found.sha256, autoload_enabled=True,
                                      remembered=list(preferences.values()), configured_values=[ConfiguredValue(control.id, sample)])
                try:
                    actions = effective_startup_plan(profile, found)
                    row["startup"]["record_on" if active else "record_off"] = {
                        "configured_value_applied": any(action.record_id == control.id and action.kind == "value" for action in actions),
                        "actions": [[action.record_id, action.kind, action.value] for action in actions if action.record_id in preferences],
                    }
                except ValueError as exc:
                    row["startup"]["record_on" if active else "record_off"] = {"error": str(exc)}
        candidates.append(row)
    return {"table": str(table), "sha256": found.sha256, "controls": len(found.controls), "candidates": candidates}


def _corpus(roots: list[Path], one, *, progress: bool = False) -> dict[str, object]:
    """Every distinct table under `roots` through `one`, with where it came from.

    Deduplicated by SHA-256, so a table both in a corpus and installed on the
    device is counted once, and stamped with what produced the answer: the
    product version, the host, the corpus and the planner sources it ran.
    """
    roots = list(dict.fromkeys(roots))
    seen = set()
    tables = []
    errors = []
    copies = 0
    by_root = {}
    for root in roots:
        if not root.is_dir():
            raise ValueError(f"table directory does not exist: {root}")
        counts = {"tables": 0, "duplicate_copies": 0, "unreadable": 0}
        by_root[str(root)] = counts
        for path in sorted(root.rglob("*")):
            if not path.is_file() or path.suffix.lower() != ".ct":
                continue
            started = time.monotonic()
            try:
                answer = one(path)
            except (OSError, ValueError, ET.ParseError) as exc:
                errors.append({"table": str(path), "error": str(exc)})
                counts["unreadable"] += 1
                continue
            if progress:
                # On stderr, so `--json` stays one document. A corpus holds a
                # few tables of several thousand records each that take most of
                # a run, and a run that says nothing looks the same as a hung one.
                print(f"ct scan survey: {len(seen) + copies + 1} read, {answer['sha256'][:8]} "
                      f"{answer['controls']} controls in {time.monotonic() - started:.1f}s", file=sys.stderr, flush=True)
            if answer["sha256"] in seen:
                copies += 1
                counts["duplicate_copies"] += 1
                continue
            seen.add(answer["sha256"])
            tables.append(answer)
            counts["tables"] += 1
    return {"roots": [str(root) for root in roots], "by_root": by_root, "tables": len(tables),
            "duplicate_copies": copies, "unreadable": errors,
            "controls": sum(table["controls"] for table in tables),
            "method": "static_inspection_and_synthetic_startup_no_execution", "product_version": product_version,
            "host": platform.platform(), "utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "corpus_sha256": sha256("\n".join(sorted(seen)).encode()).hexdigest(),
            "source_sha256": {name: sha256((ROOT / "py_modules" / "ce_decky" / name).read_bytes()).hexdigest()
                              for name in ("ct_inspector.py", "ct_flags.py", "ct_gates.py", "ct_encode.py", "ct_hooks.py",
                                           "profiles.py", "session_protocol.py")
                              # A baseline from before a file existed has none to name.
                              if (ROOT / "py_modules" / "ce_decky" / name).is_file()}, "results": tables}


def dropdowns_one(table: Path) -> dict[str, object]:
    """What one table's value records are drawn as: switches, lists and bare fields.

    Through the production inspector, so the counts are what Configure cheats
    draws: a switch is a toggle and nothing else, a read-only list offers its
    entries and no field, and every other list can also be typed into. Lists
    are counted on every record that has one, its own or borrowed from another.
    `switches_by` says what made each record a switch, and how many of those a
    running cheat may be written off for is `switches_safe_to_write_off`.
    """
    data = table.read_bytes()
    if len(data) > MAX_TABLE_BYTES:
        raise ValueError("that table is larger than one this reads")
    found = inspect_table(table, sha256(data).hexdigest())
    lists = [control for control in found.controls if control.kind == "dropdown"]
    switches = [control for control in found.controls if control.switch_on_value]
    values = [control for control in found.controls if control.kind == "value"]
    return {
        "table": table.name,
        "sha256": found.sha256,
        "controls": len(found.controls),
        "lists": len(lists),
        "read_only": sum(control.dropdown_read_only for control in lists),
        "switches": len(switches),
        # A revision from before a record could be a switch without a list of
        # its own names no source, and every switch it has is that one.
        "switches_by": dict(sorted(collections.Counter(
            getattr(control, "switch_source", None) or "list" for control in switches).items())),
        "switches_safe_to_write_off": sum(control.switch_off_is_safe is True for control in switches if control.script_owned),
        "switches_a_script_allocates": sum(control.script_owned for control in switches),
        "read_only_switches": sum(control.dropdown_read_only for control in switches),
        "read_only_single_entry": sum(
            control.dropdown_read_only and len(control.dropdown_values) == 1 and not control.switch_on_value for control in lists),
        "accept_a_typed_value": sum(not control.dropdown_read_only and not control.switch_on_value for control in lists),
        "bare_fields": sum(not control.switch_on_value for control in values),
        "linked_lists": getattr(found, "linked_lists", 0),
        "unresolved_links": getattr(found, "unresolved_links", 0),
    }


def dropdowns_corpus(roots: list[Path]) -> dict[str, object]:
    answer = _corpus(roots, dropdowns_one)
    answer["method"] = "static_inspection_no_execution"
    tables = answer["results"]
    for key in ("lists", "read_only", "switches", "switches_safe_to_write_off", "switches_a_script_allocates",
                "read_only_switches", "read_only_single_entry", "accept_a_typed_value", "bare_fields",
                "linked_lists", "unresolved_links"):
        answer[key] = sum(int(table[key]) for table in tables)
    sources = sorted({source for table in tables for source in table["switches_by"]})
    answer["switches_by"] = {source: {
        "records": sum(table["switches_by"].get(source, 0) for table in tables),
        "tables": sum(source in table["switches_by"] for table in tables),
    } for source in sources}
    answer["tables_with_a_read_only_list"] = sum(bool(table["read_only"]) for table in tables)
    return answer


def inspection_one(table: Path) -> dict[str, object]:
    """Everything the production inspector says about one table, as a digest per field.

    The other modes each read one side of an inspection, so a change to the
    parser that moved something none of them counts passed them all. Here every
    field is in the answer, a record's own as `control.<field>`, and a digest is
    enough because the question is whether it moved, not what it says.
    """
    data = table.read_bytes()
    if len(data) > MAX_TABLE_BYTES:
        raise ValueError("that table is larger than one this reads")
    found = asdict(inspect_table(table, sha256(data).hexdigest()))

    def digest(value: object) -> str:
        # A set has no order of its own, and two processes print one differently.
        text = json.dumps(value, sort_keys=True, default=lambda item: sorted(map(repr, item)) if isinstance(
            item, (set, frozenset)) else repr(item))
        return sha256(text.encode()).hexdigest()[:16]

    controls = found.pop("controls")
    row: dict[str, object] = {"table": table.name, "sha256": found.pop("sha256"), "controls": len(controls)}
    row.update({field: digest(value) for field, value in found.items()})
    for field in sorted({field for control in controls for field in control}):
        row[f"control.{field}"] = digest([control.get(field) for control in controls])
    return row


def inspection_corpus(roots: list[Path]) -> dict[str, object]:
    answer = _corpus(roots, inspection_one)
    answer["method"] = "static_inspection_no_execution"
    return answer


def parameters_corpus(roots: list[Path]) -> dict[str, object]:
    answer = _corpus(roots, parameters_one)
    tables = answer["results"]
    answer["script_owned_numeric_candidates"] = sum(len(table["candidates"]) for table in tables)
    answer["with_direct_reads"] = sum(bool(row["direct_reads"]) for table in tables for row in table["candidates"])
    return answer


# The profiles `--startup-plans` asks the production planner about. Each is a
# shape real profiles take, filled in for every record of the table at once,
# so a change to the planner shows up as a difference in one of them and the
# shapes it should not touch can be seen not to move.
STARTUP_SHAPES = (
    # Every cheat switched on, with a value where it takes one.
    "all_on",
    # Scripts on, every other record holding only what was read back there,
    # with no switch state of its own: a value edited and never switched.
    "read_back",
    # Scripts on, every other record remembered off beside what it last held.
    "remembered_off",
    # The two above with a value typed in Configure cheats for each.
    "read_back_typed",
    "remembered_off_typed",
)


def startup_plans_one(table: Path) -> dict[str, object]:
    """The production startup plan of one table for each of `STARTUP_SHAPES`.

    Nothing is executed and nothing is stored: the table is read through the
    production inspector, and each profile exists only for the planner's call.
    A shape the planner refuses, such as one past the per-session action limit,
    is reported with the refusal, which is an answer to compare like any other.
    """
    if table.stat().st_size > MAX_TABLE_BYTES:
        raise ValueError("that table is larger than one this reads")
    data = table.read_bytes()
    found = inspect_table(table, sha256(data).hexdigest())
    ambiguous = set(found.ambiguous_record_ids)
    usable = [control for control in found.controls
              if control.id is not None and control.id not in ambiguous
              and control.kind != "group" and not control.group_header]
    scripts = [control for control in usable if control.kind == "script"]
    cheats = [control for control in usable if control.kind in {"value", "dropdown"}]

    def on_value(control) -> str:
        if control.switch_on_value is not None:
            return control.switch_on_value
        if control.kind == "dropdown" and control.dropdown_values:
            return control.dropdown_values[0][0]
        return "1"

    plans: dict[str, object] = {}
    for shape in STARTUP_SHAPES:
        remembered = [StartupPreference(control.id, True, None) for control in scripts] if shape != "all_on" else []
        configured = []
        for control in cheats:
            if shape == "all_on":
                remembered.append(StartupPreference(control.id, True, on_value(control)))
                continue
            active = None if shape.startswith("read_back") else False
            remembered.append(StartupPreference(control.id, active, on_value(control)))
            # A typed value unlike the read-back beside it, so which of the two
            # a plan writes can be read off the plan.
            if shape.endswith("_typed") and control.switch_on_value is None:
                typed = "2" if control.kind == "value" or not control.dropdown_values else control.dropdown_values[-1][0]
                configured.append(ConfiguredValue(control.id, typed))
        try:
            profile = GameProfile(1, "Static corpus probe", False, table_sha256=found.sha256, autoload_enabled=True,
                                  remembered=remembered, configured_values=configured)
            actions = effective_startup_plan(profile, found)
            plans[shape] = sorted([action.record_id, action.kind, action.value] for action in actions)
        except ValueError as exc:
            plans[shape] = {"error": str(exc)}
    return {"table": str(table), "sha256": found.sha256, "controls": len(found.controls),
            "scripts": len(scripts), "cheats": len(cheats), "plans": plans}


def startup_plans_corpus(roots: list[Path], *, progress: bool = False) -> dict[str, object]:
    answer = _corpus(roots, startup_plans_one, progress=progress)
    tables = answer["results"]
    totals = {}
    for shape in STARTUP_SHAPES:
        plans = [table["plans"][shape] for table in tables]
        totals[shape] = {
            "refused": sum(isinstance(plan, dict) for plan in plans),
            "actions": sum(len(plan) for plan in plans if isinstance(plan, list)),
            "value_actions": sum(1 for plan in plans if isinstance(plan, list) for action in plan if action[1] == "value"),
        }
    answer["shapes"] = totals
    return answer


def compare_startup_plans(baseline: dict[str, object], candidate: dict[str, object]) -> dict[str, object]:
    """How the plans of one corpus moved between two revisions, shape by shape.

    Per shape: how many tables planned the same, how many moved, the actions
    each side has that the other does not, by kind, and how many refusals each
    side made. A table one side read and the other did not is named apart,
    because a changed inspector moves which tables there are before any plan.
    """
    before = {table["sha256"]: table for table in baseline["results"]}
    after = {table["sha256"]: table for table in candidate["results"]}
    shapes: dict[str, object] = {}
    for shape in STARTUP_SHAPES:
        row = {"same": 0, "moved": 0, "removed": collections.Counter(), "added": collections.Counter(),
               "refused": [0, 0], "examples": []}
        for digest in sorted(before.keys() & after.keys()):
            old, new = before[digest]["plans"][shape], after[digest]["plans"][shape]
            row["refused"][0] += isinstance(old, dict)
            row["refused"][1] += isinstance(new, dict)
            if old == new:
                row["same"] += 1
                continue
            row["moved"] += 1
            if isinstance(old, list) and isinstance(new, list):
                gone = {tuple(action) for action in old} - {tuple(action) for action in new}
                came = {tuple(action) for action in new} - {tuple(action) for action in old}
                row["removed"].update(action[1] for action in gone)
                row["added"].update(action[1] for action in came)
            if len(row["examples"]) < 3:
                row["examples"].append(digest[:8])
        row["removed"] = dict(row["removed"])
        row["added"] = dict(row["added"])
        shapes[shape] = row
    return {
        "tables": len(before.keys() & after.keys()),
        "only_baseline": sorted(digest[:8] for digest in before.keys() - after.keys()),
        "only_candidate": sorted(digest[:8] for digest in after.keys() - before.keys()),
        "shapes": shapes,
    }


def _at_revision(
    rev: str, flags: list[str], key: str, run_here, *, tables: Path | None, include_installed: bool,
) -> tuple[str, dict[str, object], dict[str, object]]:
    """One corpus question asked of `rev` and of this tree at once.

    `rev` is checked out into a temporary worktree and asked by this same
    script, copied in, so a revision from before the question existed is asked
    it the same way; only its inspector and planner are its own. It runs beside
    this tree's own pass (`run_here`), and the worktree is removed whatever
    happens. Read only, like every other mode here. Returns the revision as Git
    resolves it, its answer under `key`, and this tree's.
    """
    import shutil
    import subprocess
    import tempfile

    scratch = Path(tempfile.mkdtemp(prefix="ct-scan-baseline-"))
    tree = scratch / "tree"
    added = subprocess.run(["git", "worktree", "add", "--detach", "--quiet", str(tree), rev], cwd=ROOT,
                           capture_output=True, text=True, check=False)
    if added.returncode != 0:
        shutil.rmtree(scratch, ignore_errors=True)
        raise RuntimeError(f"cannot check out {rev}: {added.stderr.strip() or 'git worktree add failed'}")
    child = None
    try:
        shutil.copy2(Path(__file__).resolve(), tree / "scripts" / "ct_scan_survey.py")
        # The same corpus by the same flags, so both sides resolve the
        # installed store through the same authority.
        command = [sys.executable, str(tree / "scripts" / "ct_scan_survey.py"), *flags, "--json"]
        if tables is not None:
            command += ["--tables", str(tables.resolve())]
        if include_installed:
            command.append("--include-installed")
        # Its own progress is not printed beside this tree's, which would
        # interleave; it is kept, and its end is what a failure reports.
        with (scratch / "baseline.json").open("w", encoding="utf-8") as output, \
                (scratch / "baseline.err").open("w", encoding="utf-8") as errors:
            child = subprocess.Popen(command, cwd=tree, stdout=output, stderr=errors)
            candidate = run_here()
            if child.wait() != 0:
                tail = (scratch / "baseline.err").read_text(encoding="utf-8").strip().splitlines()[-3:]
                raise RuntimeError(f"the survey at {rev} failed with exit code {child.returncode}: {' / '.join(tail)}")
        baseline = json.loads((scratch / "baseline.json").read_text(encoding="utf-8"))[key]
    finally:
        # A pass on this side that failed leaves the other one running.
        if child is not None and child.poll() is None:
            child.kill()
            child.wait()
        subprocess.run(["git", "worktree", "remove", "--force", str(tree)], cwd=ROOT, check=False,
                       capture_output=True)
        shutil.rmtree(scratch, ignore_errors=True)
    resolved = subprocess.run(["git", "rev-parse", rev], cwd=ROOT, capture_output=True, text=True, check=False)
    return resolved.stdout.strip() or rev, baseline, candidate


def startup_plans_against(rev: str, roots: list[Path], *, tables: Path | None, include_installed: bool) -> dict[str, object]:
    """This tree's startup plans of a corpus, compared with those of `rev`, shape by shape."""
    roots = [root.resolve() for root in roots]
    resolved, baseline, candidate = _at_revision(
        rev, ["--startup-plans"], "startup_plans_corpus", lambda: startup_plans_corpus(roots, progress=True),
        tables=tables, include_installed=include_installed,
    )
    return {"baseline": resolved, "candidate_corpus_sha256": candidate["corpus_sha256"],
            "baseline_corpus_sha256": baseline["corpus_sha256"], **compare_startup_plans(baseline, candidate)}


# What an answer carries about the run rather than about the corpus: when and
# where it ran, which sources it read, and the paths it was given. Two
# revisions differ in all of these by construction, so none is a finding.
_RUN_FIELDS = frozenset({"utc", "host", "source_sha256", "roots", "by_root", "results", "method", "product_version"})


def compare_answers(baseline: dict[str, object], candidate: dict[str, object]) -> dict[str, object]:
    """What moved between two revisions' answers to one corpus question.

    Every field the two answers both carry about the corpus, where it differs,
    and for a question answered with a row per table, how many tables' rows
    moved, which, and which tables only one side read. `same` is the one-word
    answer: nothing a reader would compare moved.
    """
    changed = {
        key: {"baseline": baseline[key], "candidate": candidate[key]}
        for key in sorted(baseline.keys() & candidate.keys())
        if key not in _RUN_FIELDS and baseline[key] != candidate[key]
    }
    answer: dict[str, object] = {"same": not changed, "changed": changed}
    if isinstance(baseline.get("results"), list) and isinstance(candidate.get("results"), list):
        # A row's own file name is where it was found, not what it says.
        def rows(results: list) -> dict[str, dict]:
            return {row["sha256"]: {key: value for key, value in row.items() if key != "table"} for row in results}
        before, after = rows(baseline["results"]), rows(candidate["results"])
        both = sorted(before.keys() & after.keys())
        moved = [digest for digest in both if before[digest] != after[digest]]
        # Which fields moved and in how many tables, which is where to look.
        fields = collections.Counter(
            field for digest in moved for field in before[digest].keys() | after[digest].keys()
            if before[digest].get(field) != after[digest].get(field))
        only_baseline = sorted(digest[:8] for digest in before.keys() - after.keys())
        only_candidate = sorted(digest[:8] for digest in after.keys() - before.keys())
        answer["tables"] = {"same": len(both) - len(moved), "moved": len(moved),
                            "fields": dict(sorted(fields.items())), "examples": [digest[:8] for digest in moved[:3]],
                            "only_baseline": only_baseline, "only_candidate": only_candidate}
        answer["same"] = bool(answer["same"]) and not moved and not only_baseline and not only_candidate
    return answer


def _corpus_question(args, roots: list[Path]) -> tuple[list[str], str, object]:
    """The corpus mode these arguments name: its flag, its answer's key, and how to ask it here."""
    if args.dropdowns:
        return ["--dropdowns"], "dropdowns_corpus", lambda: dropdowns_corpus(roots)
    if args.inspection:
        return ["--inspection"], "inspection_corpus", lambda: inspection_corpus(roots)
    if args.parameters:
        return ["--parameters"], "parameters_corpus", lambda: parameters_corpus(roots)
    if args.flags:
        return ["--flags"], "flags_corpus", lambda: flags_corpus(args.tables)
    if args.scripts:
        return ["--scripts"], "scripts_corpus", lambda: scripts_corpus(args.tables)
    if args.repair_coverage:
        return ["--repair-coverage"], "repair_coverage", lambda: repair_coverage(args.tables)
    return [], "survey", lambda: survey_tables(args.tables)


# How many examples of each shape `--scripts` names. They are there to be
# recognised, so a handful per shape is the answer and a page of them is not.
MAX_SHAPE_EXAMPLES = 6

# The four shapes an enclosing record takes, by where it sits and what it holds.
_SHAPES = ("outermost_values_only", "outermost_holds_scripts", "nested_values_only", "nested_holds_scripts")


# What a script Configure cheats lists as a cheat is by itself, by the
# production reader (`ct_machinery`): `pointer_capture` changes nothing whatever
# its own memory holds, `idle_at_start` changes nothing until a record inside
# it writes that memory, which is what `inert_alone` and the panel's **Scripts**
# go by, and `cheat` is everything else, counted by the first reason the reader
# gave so a corpus says what it is missing.
MAX_ROLE_EXAMPLES = 12
_ROLES = ("pointer_capture", "idle_at_start", "cheat")


def _scripts_by_id(path: Path) -> dict[int, str]:
    """Each script record's Auto Assembler text, by the record's ID."""
    data = path.read_bytes()
    if any(marker in data.upper() for marker in _FORBIDDEN_XML):
        raise ValueError("that table declares a DTD or an entity, which this does not expand")
    found: dict[int, str] = {}
    for entry in ET.fromstring(data).iter():
        if entry.tag.rsplit("}", 1)[-1] != "CheatEntry":
            continue
        record_id = script = None
        for child in entry:
            name = child.tag.rsplit("}", 1)[-1]
            if name == "ID" and record_id is None:
                try:
                    record_id = int((child.text or "").strip())
                except ValueError:
                    record_id = None
            elif name == "AssemblerScript" and script is None:
                script = child.text or ""
        if record_id is not None and script is not None:
            found.setdefault(record_id, script)
    return found


def script_role(script: str | None) -> tuple[str, str | None]:
    """One of `_ROLES`, and for a cheat the reader's first reason, or None when it has no script."""
    if not script:
        return "cheat", None
    if machinery.verdict(script) is None:
        return "pointer_capture", None
    reason = machinery.verdict(script, at_start=True)
    return ("idle_at_start", None) if reason is None else ("cheat", reason)


def _listed_controls(found) -> list:
    """The controls Configure cheats lists, by most of `safeActionableControls`.

    Group headers and records whose ID the table repeats are never listed, so
    they are neither scripts nor cheats to that screen and are left out here.
    Its other exclusion, a record under a script whose ID the table repeats, is
    not repeated, so a table holding one counts a few records the screen omits.
    """
    ambiguous = set(found.ambiguous_record_ids)
    return [
        control for control in found.controls
        if control.id is not None and control.kind != "group" and not control.group_header
        and control.id not in ambiguous
    ]


def scripts_one(table: Path) -> dict[str, object]:
    """Every record that encloses others in one table, sorted into four shapes.

    Configure cheats lists a record as a script, behind **Scripts**, when other
    records sit inside it, which is `enclosingControlIds` in `src/uiModel.ts`
    and is repeated here. That puts a cheat with its settings under it beside
    the machinery that installs a table's hooks, and a table does not say which
    is which. What can be read is where a record sits - whether another
    enclosing record is above it - and what it holds - a script somewhere
    inside it, or none - and those are the four shapes counted here.
    """
    data = table.read_bytes()
    if len(data) > MAX_TABLE_BYTES:
        raise ValueError("that table is larger than one this reads")
    found = inspect_table(table, sha256(data).hexdigest())
    texts = _scripts_by_id(table)
    listed = _listed_controls(found)
    prefixes = {
        tuple(control.structure[:depth])
        for control in listed for depth in range(1, len(control.structure))
    }
    enclosing = [control for control in listed if tuple(control.structure) in prefixes]

    def inside(outer, inner) -> bool:
        return len(outer.structure) < len(inner.structure) and tuple(inner.structure[:len(outer.structure)]) == tuple(outer.structure)

    shapes: dict[str, list[dict[str, object]]] = {shape: [] for shape in _SHAPES}
    for control in enclosing:
        outermost = not any(inside(other, control) for other in enclosing if other is not control)
        # A script anywhere inside it, leaf or not, which is the test
        # `scriptListedControlIds` makes: a record holding values that hold
        # values is not a script holding scripts.
        holds_scripts = any(other.kind == "script" and inside(control, other) for other in listed if other is not control)
        held = sum(1 for other in listed if inside(control, other))
        shape = ("outermost" if outermost else "nested") + ("_holds_scripts" if holds_scripts else "_values_only")
        row: dict[str, object] = {"name": " > ".join(control.path), "holds": held, "kind": control.kind}
        if control.kind == "script" and not holds_scripts:
            # What Configure cheats shows as a cheat today, and what it is.
            row["role"], reason = script_role(texts.get(control.id))
            if reason is not None:
                row["reason"] = reason
        shapes[shape].append(row)
    return {
        "table": table.name,
        "sha256": found.sha256,
        "listed": len(listed),
        "enclosing": len(enclosing),
        "shapes": shapes,
    }


def scripts_corpus(root: Path) -> dict[str, object]:
    """The same shapes over a directory, and what three hiding rules would do.

    `everything` hides every enclosing record, which is what Configure cheats
    did before 0.9.31. `outermost` hides only those with no enclosing record
    above them. `scripts_holding_scripts` is what `scriptListedControlIds`
    hides now: an Auto Assembler script with another script anywhere inside
    it. For each, how many records are hidden and how many enclosing records
    are shown.
    """
    tables = 0
    unreadable = 0
    listed = 0
    counts = {shape: 0 for shape in _SHAPES}
    tables_with = {shape: 0 for shape in _SHAPES}
    kinds: dict[str, dict[str, int]] = {shape: {} for shape in _SHAPES}
    script_holders = 0
    examples: dict[str, list[str]] = {shape: [] for shape in _SHAPES}
    roles = {role: 0 for role in _ROLES}
    tables_with_role = {role: 0 for role in _ROLES}
    role_examples: dict[str, list[str]] = {role: [] for role in _ROLES}
    reasons: dict[str, int] = {}
    reason_examples: dict[str, list[str]] = {}
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.suffix.lower() != ".ct":
            continue
        tables += 1
        try:
            answer = scripts_one(path)
        except (OSError, ValueError, ET.ParseError):
            unreadable += 1
            continue
        listed += int(answer["listed"])
        seen_roles: set[str] = set()
        for rows in answer["shapes"].values():
            for row in rows:
                role = row.get("role")
                if role is None:
                    continue
                roles[role] += 1
                seen_roles.add(role)
                example = f"{row['name']} (holds {row['holds']}) in {answer['sha256'][:8]}"
                if len(role_examples[role]) < MAX_ROLE_EXAMPLES:
                    role_examples[role].append(example)
                reason = str(row.get("reason") or "no_script")
                if role == "cheat":
                    reasons[reason] = reasons.get(reason, 0) + 1
                    if len(reason_examples.setdefault(reason, [])) < MAX_ROLE_EXAMPLES:
                        reason_examples[reason].append(example)
        for role in seen_roles:
            tables_with_role[role] += 1
        for shape, rows in answer["shapes"].items():
            counts[shape] += len(rows)
            if rows:
                tables_with[shape] += 1
            for row in rows:
                kinds[shape][str(row["kind"])] = kinds[shape].get(str(row["kind"]), 0) + 1
                if shape.endswith("_holds_scripts") and row["kind"] == "script":
                    script_holders += 1
                if len(examples[shape]) < MAX_SHAPE_EXAMPLES:
                    examples[shape].append(f"{row['name']} ({row['kind']}, holds {row['holds']}) in {path.name[:12]}")
    hidden_by = {
        "everything": sum(counts.values()),
        "outermost": counts["outermost_values_only"] + counts["outermost_holds_scripts"],
        "scripts_holding_scripts": script_holders,
    }
    return {
        "tables": tables,
        "unreadable": unreadable,
        "listed": listed,
        "shapes": counts,
        "tables_with_shape": tables_with,
        "kinds": kinds,
        "examples": examples,
        "hidden_by_rule": hidden_by,
        "values_only_scripts_by_role": roles,
        "tables_with_role": tables_with_role,
        "role_examples": role_examples,
        "cheat_reasons": dict(sorted(reasons.items(), key=lambda item: -item[1])),
        "cheat_reason_examples": reason_examples,
        "enclosing_shown_by_rule": {rule: sum(counts.values()) - hidden for rule, hidden in hidden_by.items()},
    }


def table_by_sha(prefix: str, store: Path | None) -> Path:
    """The stored table whose SHA-256 begins with this, verified in full.

    A table on the device is named by its digest everywhere this project talks
    about it, and finding its file meant listing the store by hand. This reads
    the same content-addressed layout the plugin writes, refuses a prefix that
    names no table or more than one, and hands back the path only after
    `TableStore.verified_blob` has checked every byte against the digest.
    """
    wanted = prefix.strip().lower()
    if len(wanted) < 8 or any(ch not in "0123456789abcdef" for ch in wanted):
        raise ValueError("--table-sha takes at least eight hexadecimal characters of a table's SHA-256")
    if store is None:
        # The store is under the Steam user's home, which only the live plugin
        # or its verified install record can say: never a guessed home.
        sys.path.insert(0, str(ROOT / "scripts"))
        from target_plugin_install import resolve_install_authority  # noqa: PLC0415
        home = resolve_install_authority().get("user_home")
        if not home:
            raise ValueError("the install authority reports no user_home; pass --store")
        store = Path(str(home)) / ".cheat-engine-decky" / "tables"
    shard = store / "sha256" / wanted[:2]
    matches = sorted(item.name for item in shard.glob(f"{wanted}*")) if shard.is_dir() else []
    if not matches:
        raise ValueError(f"no stored table's SHA-256 begins with {wanted} in {store}")
    if len(matches) > 1:
        raise ValueError(f"{wanted} begins {len(matches)} stored tables: {', '.join(item[:16] for item in matches)}")
    from ce_decky.table_store import TableStore  # noqa: PLC0415
    return TableStore(store).verified_blob(matches[0])


def _roots(args) -> list[Path]:
    """The directories a corpus mode reads: `--tables`, and the installed store with `--include-installed`."""
    roots = [args.tables] if args.tables is not None else []
    if args.include_installed:
        from target_plugin_install import resolve_install_authority
        authority = resolve_install_authority()
        home = authority.get("user_home")
        if not home:
            raise ValueError("the install authority reports no user_home")
        roots.append(Path(str(home)) / ".cheat-engine-decky" / "tables" / "sha256")
    return roots


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--tables", type=Path, help="a directory of .CT files to read patterns out of")
    parser.add_argument("--table", type=Path, help="one table to check")
    parser.add_argument(
        "--table-sha", metavar="PREFIX",
        help="one table from the plugin's own store, by the start of its SHA-256, in place of --table",
    )
    parser.add_argument(
        "--store", type=Path,
        help="the table store --table-sha reads; omitted, the one under user_home from the install authority",
    )
    parser.add_argument("--executable", type=Path, help="the game program to look for its patterns in")
    parser.add_argument("--repeat", type=int, default=1, help="run the check this many times and report each")
    parser.add_argument(
        "--repair", metavar="SCAN", action="append", default=[],
        help="drop this scan from --table and report what it costs; repeat for several",
    )
    parser.add_argument(
        "--repair-coverage", action="store_true",
        help="with --tables: how many of the corpus's scans the repair can produce a proven table for",
    )
    parser.add_argument(
        "--flags", action="store_true",
        help="which flags the table switches on by itself, and which of them may be switched off",
    )
    parser.add_argument(
        "--scripts", action="store_true",
        help="the records Configure cheats lists as scripts, by where they sit and what they hold",
    )
    parser.add_argument(
        "--parameters", action="store_true",
        help="script-owned numeric candidates, direct reads and synthetic startup plans; no inference or execution",
    )
    parser.add_argument(
        "--startup-plans", action="store_true",
        help="the production startup plan of every table for each synthetic profile shape; no execution",
    )
    parser.add_argument(
        "--dropdowns", action="store_true",
        help="how many records are drawn as switches and what says so, how many lists are read-only, "
             "borrowed, or also take a typed value, and how many records are left a bare field",
    )
    parser.add_argument(
        "--inspection", action="store_true",
        help="everything the inspector says about each table, as a digest per field; with --baseline, "
             "whether a parser change moved anything at all, and which fields in how many tables",
    )
    parser.add_argument(
        "--baseline", metavar="REV",
        help="compare this tree's answer to a corpus mode with that of REV, from a temporary worktree; "
             "--startup-plans is compared shape by shape",
    )
    parser.add_argument(
        "--include-installed", action="store_true",
        help="with --parameters, --startup-plans, --dropdowns or --inspection: also read tables under user_home from the install authority, deduplicated by SHA",
    )
    parser.add_argument("--json", action="store_true", help="the same answer, for a report")
    args = parser.parse_args()

    if args.table is not None and args.table_sha is not None:
        parser.error("name one table: --table <file.CT> or --table-sha <prefix>")
    if args.table_sha is not None:
        try:
            args.table = table_by_sha(args.table_sha, args.store)
        except (OSError, RuntimeError, ValueError) as exc:
            print(f"ct scan survey: {exc}", file=sys.stderr)
            return 1
    if args.include_installed and not (args.parameters or args.startup_plans or args.dropdowns or args.inspection):
        parser.error("--include-installed needs --parameters, --startup-plans, --dropdowns or --inspection")
    if args.inspection and (args.dropdowns or args.parameters or args.startup_plans or args.scripts or args.flags
                            or args.repair or args.repair_coverage or args.executable or args.table is not None):
        parser.error("--inspection is a corpus mode of its own")
    if args.dropdowns and (args.parameters or args.startup_plans or args.scripts or args.flags
                           or args.repair or args.repair_coverage or args.executable):
        parser.error("--dropdowns is a separate read-only survey mode")
    if (args.parameters or args.startup_plans) and (args.scripts or args.flags or args.repair or args.repair_coverage or args.executable):
        parser.error("--parameters and --startup-plans are separate read-only survey modes")
    if args.parameters and args.startup_plans:
        parser.error("name one of --parameters and --startup-plans")
    if args.baseline and (args.table is not None or args.repair or args.executable
                          or (args.tables is None and not args.include_installed)):
        parser.error("--baseline compares a corpus: name --tables <dir> or --include-installed, and no single table")
    if args.baseline and args.tables is not None:
        # Both sides are given the same absolute path, so the paths an answer
        # names, such as an unreadable table's, are the same on both.
        args.tables = args.tables.resolve()
    if args.tables is None and args.table is None and not args.include_installed:
        parser.error("name --tables <dir>, or --table <file.CT> with --executable <game.exe>")
    answer: dict[str, object] = {}
    try:
        if args.baseline and not args.startup_plans:
            flags, key, run_here = _corpus_question(args, _roots(args))
            resolved, baseline, candidate = _at_revision(
                args.baseline, flags, key, run_here, tables=args.tables, include_installed=args.include_installed,
            )
            answer["baseline_diff"] = {"baseline": resolved, "question": key, **compare_answers(baseline, candidate)}
        elif (args.parameters or args.startup_plans or args.dropdowns or args.inspection) and (args.tables is not None or args.include_installed):
            roots = _roots(args)
            if args.dropdowns:
                answer["dropdowns_corpus"] = dropdowns_corpus(roots)
            elif args.inspection:
                answer["inspection_corpus"] = inspection_corpus(roots)
            elif args.startup_plans and args.baseline:
                answer["startup_plans_diff"] = startup_plans_against(
                    args.baseline, roots, tables=args.tables, include_installed=args.include_installed,
                )
            elif args.startup_plans:
                answer["startup_plans_corpus"] = startup_plans_corpus(roots, progress=True)
            else:
                answer["parameters_corpus"] = parameters_corpus(roots)
        elif args.tables is not None and args.scripts:
            answer["scripts_corpus"] = scripts_corpus(args.tables)
        elif args.tables is not None and args.flags:
            answer["flags_corpus"] = flags_corpus(args.tables)
        elif args.tables is not None and args.repair_coverage:
            answer["repair_coverage"] = repair_coverage(args.tables)
        elif args.tables is not None:
            answer["survey"] = survey_tables(args.tables)
        if args.table is not None and args.scripts:
            answer["scripts"] = scripts_one(args.table)
        if args.table is not None and args.parameters:
            answer["parameters"] = parameters_one(args.table)
        if args.table is not None and args.startup_plans:
            answer["startup_plans"] = startup_plans_one(args.table)
        if args.table is not None and args.flags:
            answer["flags"] = flags_one(args.table)
        if args.table is not None and args.dropdowns:
            answer["dropdowns"] = dropdowns_one(args.table)
        if args.table is not None and args.repair:
            answer["repair"] = repair_one(args.table, list(args.repair))
        if args.table is not None and not args.repair and not args.flags and not args.scripts and not args.parameters and not args.startup_plans and not args.dropdowns:
            if args.executable is None:
                parser.error("--table needs --executable, which is the program to look in")
            answer["check"] = check_one(args.table, args.executable, args.repeat)
    except (OSError, RuntimeError, ValueError, ET.ParseError) as exc:
        print(f"ct scan survey: {exc}", file=sys.stderr)
        return 1

    if args.json:
        print(json.dumps(answer, indent=2, sort_keys=True))
        return 0
    if isinstance(answer.get("startup_plans_diff"), dict):
        print(json.dumps(answer["startup_plans_diff"], indent=2, sort_keys=True))
    if isinstance(answer.get("baseline_diff"), dict):
        print(json.dumps(answer["baseline_diff"], indent=2, sort_keys=True))
    parameters = (answer.get("parameters_corpus") or answer.get("parameters") or answer.get("startup_plans_corpus")
                  or answer.get("inspection_corpus") or answer.get("dropdowns_corpus") or answer.get("dropdowns"))
    if isinstance(parameters, dict):
        print(json.dumps({key: value for key, value in parameters.items() if key not in {"results", "unlinked"}}, indent=2, sort_keys=True))
    coverage = answer.get("repair_coverage")
    if isinstance(coverage, dict):
        print(f"tables {coverage['tables']} ({coverage['unreadable']} unreadable), scans {coverage['scans']}")
        print(f"  repairable {coverage['repairable']}  by directive {coverage['repairable_by_directive']}")
        print(f"  of {coverage['scans_by_directive']}")
        print(f"  tables with one {coverage['tables_with_a_repairable_scan']}, "
              f"fully {coverage['tables_fully_repairable']}")
        print(f"  offerable: tables {coverage['tables_a_repair_can_be_offered_for']}, "
              f"fully {coverage['tables_fully_offerable']}")
    survey = answer.get("survey")
    if isinstance(survey, dict):
        print(f"tables {survey['tables']} ({survey['unreadable']} unreadable), "
              f"with scans {survey['tables_with_scans']}, scripts {survey['scripts']}, scans {survey['scans']}")
        print(f"  no fast path: {survey['scans_with_no_fast_path']}   pattern bytes: {survey['pattern_bytes']}")
        print(f"  by directive: {survey['scans_by_directive']}")
        print(f"  symbols used for more than one pattern: {survey['repeated_symbols']} "
              f"in {survey['tables_with_a_repeated_symbol']} tables")
        for row in survey["refused"]:
            print(f"  refused {row['count']:4}  {row['reason']}")
            print(f"           {row['example']}")
    repaired = answer.get("repair")
    if isinstance(repaired, dict):
        print(f"{repaired['table']}: dropping {', '.join(repaired['scans'])} removes "
              f"{repaired['blocks']} blocks, {repaired['lines']} lines, {repaired['bytes_removed']} bytes")
        print(f"  cheats that lose their address: {repaired['orphaned'] or 'none'}")
    flags = answer.get("flags")
    if isinstance(flags, dict):
        print(f"{flags['table']} ({flags['sha256'][:12]}): {flags['controls']} controls, "
              f"{flags['switched_on_by_the_table']} switched on by the table")
        print(f"  safe to switch off {flags['safe_to_switch_off']}  left on {flags['left_on_count']}")
        for name in flags["left_on"]:
            print(f"    left on: {name}")
        if int(flags["left_on_count"]) > len(flags["left_on"]):
            print(f"    and {int(flags['left_on_count']) - len(flags['left_on'])} more")
    corpus = answer.get("flags_corpus")
    if isinstance(corpus, dict):
        print(f"tables {corpus['tables']} ({corpus['unreadable']} unreadable), "
              f"switching something on {corpus['tables_that_switch_something_on']}, "
              f"all flags readable {corpus['tables_whose_flags_are_all_readable']}")
        print(f"  switched on by the table {corpus['switched_on_by_the_table']}, "
              f"safe to switch off {corpus['safe_to_switch_off']}")
    one = answer.get("scripts")
    if isinstance(one, dict):
        print(f"{one['table']} ({one['sha256'][:12]}): {one['listed']} listed, {one['enclosing']} enclose others")
        for shape, rows in one["shapes"].items():
            print(f"  {shape}: {len(rows)}")
            for row in rows[:MAX_SHAPE_EXAMPLES]:
                role = f", {row['role']}" if "role" in row else ""
                role += f" ({row['reason']})" if "reason" in row else ""
                print(f"    {row['name']} ({row['kind']}, holds {row['holds']}{role})")
    scripts = answer.get("scripts_corpus")
    if isinstance(scripts, dict):
        print(f"tables {scripts['tables']} ({scripts['unreadable']} unreadable), listed {scripts['listed']}")
        for shape in _SHAPES:
            kinds = ", ".join(f"{kind} {count}" for kind, count in sorted(scripts["kinds"][shape].items()))
            print(f"  {shape}: {scripts['shapes'][shape]} in {scripts['tables_with_shape'][shape]} tables ({kinds})")
            for example in scripts["examples"][shape]:
                print(f"    {example}")
        for rule, hidden in scripts["hidden_by_rule"].items():
            print(f"  rule {rule}: hides {hidden}, shows {scripts['enclosing_shown_by_rule'][rule]} enclosing records")
        for role in _ROLES:
            print(f"  {role}: {scripts['values_only_scripts_by_role'][role]} scripts "
                  f"in {scripts['tables_with_role'][role]} tables")
            for example in scripts["role_examples"][role]:
                print(f"    {example}")
        for reason, count in scripts["cheat_reasons"].items():
            print(f"  cheat because {reason}: {count}")
            for example in scripts["cheat_reason_examples"][reason]:
                print(f"    {example}")
    check = answer.get("check")
    if isinstance(check, dict):
        megabytes = int(check["executable_bytes"]) // (1024 * 1024)
        print(f"{check['table']} against {check['executable']} ({megabytes} MiB), "
              f"{check['scans']} scans, wrapper {check['wrapper']}, on {check['host']}")
        print(f"  seconds {check['seconds']}")
        print(f"  present {len(check['present'])}  missing {check['missing']}")
        print(f"  repeated symbols: {check['repeated_symbols'] or 'none'}")
        for row in check["not_checked"]:
            print(f"  not checked: {row['name']} - {row['reason']}")
        if check["reason"]:
            print(f"  not run: {check['reason']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
