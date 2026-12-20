"""What the plugin log has to say for a support bundle to be worth reading.

Each case names one question a bug report actually arrives with, and asserts
that the log answers it. The failure mode being guarded against is not a crash:
it is a log that records that something happened without recording what.
"""

from __future__ import annotations

from pathlib import Path
import logging
import struct

from ce_decky.paths import PluginPaths
from ce_decky.service import PluginService


def _write_fake_pe(path: Path) -> None:
    data = bytearray(300_000)
    data[:2] = b"MZ"
    struct.pack_into("<I", data, 0x3C, 0x80)
    data[0x80:0x84] = b"PE\x00\x00"
    path.write_bytes(data)


def _service(tmp_path: Path) -> PluginService:
    paths = PluginPaths.for_tests(tmp_path)
    service = PluginService(paths, logging.getLogger("support-logging"))
    service.initialize()
    return service


def _import_table(service: PluginService, tmp_path: Path) -> dict[str, object]:
    source = tmp_path / "source.CT"
    source.write_text(
        """<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="45">
  <CheatEntries>
    <CheatEntry><ID>1</ID><Description>Health</Description>
      <VariableType>4 Bytes</VariableType><Address>game.exe+1234</Address></CheatEntry>
  </CheatEntries>
</CheatTable>
""",
        encoding="utf-8",
    )
    return service.import_table(str(source))


def _messages(caplog) -> list[str]:
    return [record.getMessage() for record in caplog.records]


def test_the_log_says_what_a_table_parsed_as_not_only_that_it_was_inspected(tmp_path: Path, caplog):
    """A report that a table shows no cheats needs the parse result, not the digest."""
    service = _service(tmp_path)
    table = _import_table(service, tmp_path)

    with caplog.at_level(logging.INFO, logger="support-logging"):
        service.inspect_table_sha(str(table["sha256"]))
        # The panel re-inspects on every context refresh. One line per table.
        service.inspect_table_sha(str(table["sha256"]))

    inspected = [line for line in _messages(caplog) if "event=table.inspected" in line]
    assert len(inspected) == 1
    assert "entries=1" in inspected[0]
    assert "controls=1" in inspected[0]
    assert "actionable=1" in inspected[0]
    assert "process_hints=game.exe" in inspected[0]
    assert "table_format=45" in inspected[0]


def test_the_log_counts_the_switches_and_names_a_pair_it_could_not_place(tmp_path: Path, caplog):
    """A cheat drawn wrongly is reported as a cheat that does nothing.

    The counts say how this table's controls were read, and the pair the
    vocabulary could not place is named so the next list is chosen from what
    users met rather than from a guess. Nothing behaves differently for it: the
    record keeps its dropdown.
    """
    service = _service(tmp_path)
    source = tmp_path / "pairs.CT"
    source.write_text(
        """<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="45">
  <CheatEntries>
    <CheatEntry><ID>1</ID><Description>God mode</Description>
      <VariableType>4 Bytes</VariableType><Address>game.exe+10</Address>
      <DropDownList>0:Disabled
1:Enabled</DropDownList></CheatEntry>
    <CheatEntry><ID>2</ID><Description>Body</Description>
      <VariableType>4 Bytes</VariableType><Address>game.exe+14</Address>
      <DropDownList>0:Male
1:Female</DropDownList></CheatEntry>
    <CheatEntry><ID>3</ID><Description>Ammo</Description><DropDownListLink>God mode</DropDownListLink>
      <VariableType>4 Bytes</VariableType><Address>game.exe+18</Address></CheatEntry>
    <CheatEntry><ID>4</ID><Description>Lost</Description><DropDownListLink>Nobody</DropDownListLink>
      <VariableType>4 Bytes</VariableType><Address>game.exe+1c</Address></CheatEntry>
    <CheatEntry><ID>5</ID><Description>Allocate</Description><VariableType>Auto Assembler Script</VariableType>
      <AssemblerScript>[ENABLE]
alloc(bFlag,4)
registersymbol(bFlag)
bFlag:
  dd 1
[DISABLE]
dealloc(bFlag)</AssemblerScript></CheatEntry>
    <CheatEntry><ID>6</ID><Description>Flag</Description><VariableType>4 Bytes</VariableType><Address>bFlag</Address></CheatEntry>
    <CheatEntry><ID>7</ID><Description>Flag again</Description><VariableType>Byte</VariableType><Address>"bFlag"</Address></CheatEntry>
  </CheatEntries>
</CheatTable>
""",
        encoding="utf-8",
    )
    table = service.import_table(str(source))

    with caplog.at_level(logging.INFO, logger="support-logging"):
        service.inspect_table_sha(str(table["sha256"]))
        service.inspect_table_sha(str(table["sha256"]))

    inspected = [line for line in _messages(caplog) if "event=table.inspected" in line]
    pairs = [line for line in _messages(caplog) if "event=table_inspect.unrecognised_pair" in line]
    assert len(inspected) == 1 and len(pairs) == 1
    assert "switches=2" in inspected[0]
    assert "dropdowns=3" in inspected[0]
    # And what said a record is a switch, and which borrowed lists were found.
    assert "switches_by=link:1,list:1" in inspected[0]
    assert "linked_lists=1" in inspected[0] and "unresolved_links=1" in inspected[0]
    # Two records of one flag, both filed beside the script that allocates it.
    assert "shared_storage=2" in inspected[0] and "outside_their_script=2" in inspected[0]
    assert "off=Male" in pairs[0] and "on=Female" in pairs[0]


def test_the_log_names_a_signed_table_and_what_its_signature_carried(tmp_path: Path, caplog):
    """Cheat Engine refuses a signed table with no dialog and nothing in its log.

    Which of its three refusals runs is not established, and one of them is a
    Windows call under Wine rather than anything about the table, so a later
    report needs the parts rather than a verdict.
    """
    service = _service(tmp_path)
    source = tmp_path / "signed.CT"
    source.write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<CheatTable CheatEngineTableVersion="45"><CheatEntries>'
        '<CheatEntry><ID>1</ID><Description>Health</Description>'
        '<VariableType>4 Bytes</VariableType><Address>game.exe+10</Address></CheatEntry>'
        '</CheatEntries><Signature><SignedHash>' + "h" * 165 + '</SignedHash>'
        '<PublicKey>' + "k" * 3774 + '</PublicKey></Signature></CheatTable>\n',
        encoding="utf-8",
    )
    table = service.import_table(str(source))

    with caplog.at_level(logging.INFO, logger="support-logging"):
        service.inspect_table_sha(str(table["sha256"]))
        service.inspect_table_sha(str(table["sha256"]))

    signed = [line for line in _messages(caplog) if "event=table.signature_detected" in line]
    inspected = [line for line in _messages(caplog) if "event=table.inspected" in line]
    assert len(signed) == 1 and len(inspected) == 1
    assert "has_signed_hash=true" in signed[0] and "has_public_key=true" in signed[0]
    assert "public_key_bytes=3774" in signed[0]
    assert "signed=true" in inspected[0]


def test_the_log_says_what_was_saved_for_a_game_not_only_that_a_profile_was_saved(tmp_path: Path, caplog):
    service = _service(tmp_path)
    table = _import_table(service, tmp_path)
    digest = str(table["sha256"])

    with caplog.at_level(logging.INFO, logger="support-logging"):
        service.save_profile(10, "Game", False, digest, "game.exe")
        service.set_execution_consent(10, digest, True)
        service.set_autoload(10, digest, True)

    messages = _messages(caplog)
    saved = next(line for line in messages if "event=profile.saved" in line)
    assert "app_id=10" in saved
    assert f"table_sha={digest[:12]}" in saved
    assert "target=game.exe" in saved
    assert "changed_table=true" in saved
    consent = next(line for line in messages if "event=profile.consent_set" in line)
    assert "consent=true" in consent
    autoload = next(line for line in messages if "event=profile.autoload_set" in line)
    assert "enabled=true" in autoload


def test_runtime_state_is_logged_when_it_changes_and_stays_quiet_when_it_does_not(tmp_path: Path, caplog):
    """The panel polls this constantly; the log must carry the transitions only."""
    service = _service(tmp_path)

    with caplog.at_level(logging.INFO, logger="support-logging"):
        # No session at all is a state worth recording once: it is what a game
        # that will not start Cheat Engine looks like from here.
        service.get_runtime_status(10)
        service.get_runtime_status(10)

    changes = [line for line in _messages(caplog) if "event=runtime.state_changed" in line]
    assert len(changes) == 1
    assert "app_id=10" in changes[0]
    assert "connected=false" in changes[0]
    assert "stale_reason=no prepared session exists for AppID" in changes[0]


def test_a_deleted_profile_stops_suppressing_the_next_runtime_line_for_its_appid(tmp_path: Path, caplog):
    service = _service(tmp_path)
    service.save_profile(10, "Game", False, None, None)

    with caplog.at_level(logging.INFO, logger="support-logging"):
        service.get_runtime_status(10)
        service.delete_profile(10)
        service.get_runtime_status(10)

    changes = [line for line in _messages(caplog) if "event=runtime.state_changed" in line]
    assert len(changes) == 2
    assert "event=profile.deleted" in " ".join(_messages(caplog))


def test_focus_outcomes_are_logged_once_with_attempts_and_candidates(tmp_path, caplog, monkeypatch):
    service = _service(tmp_path)
    envelope = {"connected": True, "session_current": True, "prepared": {"session_id": "session"},
                "status": {"focus_candidates": 1, "focus_attempts": 6, "focus_successes": 0, "focus_reason": "refused"}}
    monkeypatch.setattr(service, "_read_runtime_status", lambda app_id: envelope)
    with caplog.at_level(logging.INFO, logger="support-logging"):
        service.get_runtime_status(10)
        service.get_runtime_status(10)
    changes = [line for line in _messages(caplog) if "event=runtime.state_changed" in line]
    assert len(changes) == 1
    assert all(value in changes[0] for value in ["focus_candidates=1", "focus_attempts=6", "focus_successes=0", "focus_reason=refused"])


def test_a_32_bit_games_module_fill_is_logged_when_it_changes(tmp_path, caplog, monkeypatch):
    """Whether a 32-bit game's modules had to be filled in, and why a fill stopped."""
    service = _service(tmp_path)
    status = {"target_bits": 32, "modules_from_ce": 0, "modules_filled": 46, "modules_differing": 1, "module_fill_error": None}
    envelope = {"connected": True, "session_current": True, "prepared": {"session_id": "session"}, "status": status}
    monkeypatch.setattr(service, "_read_runtime_status", lambda app_id: envelope)
    with caplog.at_level(logging.INFO, logger="support-logging"):
        service.get_runtime_status(10)
        service.get_runtime_status(10)
        status["module_fill_error"] = "EnumProcessModulesEx refused"
        service.get_runtime_status(10)
    changes = [line for line in _messages(caplog) if "event=runtime.state_changed" in line]
    assert len(changes) == 2
    assert all(value in changes[0] for value in ["target_bits=32", "modules_from_ce=0", "modules_filled=46", "modules_differing=1"])
    assert "module_fill_error=EnumProcessModulesEx refused" in changes[1]


def test_a_tables_reopens_are_logged_when_they_start_and_not_on_every_count(tmp_path, caplog, monkeypatch):
    """A table that reopens its game every few seconds is one line, not one a poll."""
    service = _service(tmp_path)
    status = {"window_suppressions": 0}
    envelope = {"connected": True, "session_current": True, "prepared": {"session_id": "session"}, "status": status}
    monkeypatch.setattr(service, "_read_runtime_status", lambda app_id: envelope)
    with caplog.at_level(logging.INFO, logger="support-logging"):
        service.get_runtime_status(10)
        status.update(table_reopens_skipped=1, table_reopens_passed=0)
        service.get_runtime_status(10)
        status.update(table_reopens_skipped=40)
        service.get_runtime_status(10)
        status.update(table_reopens_skipped=41, table_reopens_passed=1)
        service.get_runtime_status(10)
    changes = [line for line in _messages(caplog) if "event=runtime.state_changed" in line]
    assert len(changes) == 3
    assert "table_reopens_skipped=1 " in changes[1] + " "
    assert "table_reopens_passed=1" in changes[2] and "table_reopens_skipped=41" in changes[2]


def test_a_memory_warning_reaches_the_frontend_with_whether_auto_load_is_on(tmp_path):
    """What a restart gives back depends on Auto-load, and the dialog says which."""
    import asyncio

    service = _service(tmp_path)
    sent: list[tuple[str, dict[str, object]]] = []

    async def sink(event, payload):
        sent.append((event, payload))

    # Nothing is sent before the plugin has connected the channel.
    assert asyncio.run(service._send_memory_warning({"app_id": 10, "level": "warning"})) is False
    assert sent == []
    service.event_sink = sink
    assert asyncio.run(service._send_memory_warning({"app_id": 10, "level": "warning"})) is True
    assert sent == [("ce_memory_warning", {"app_id": 10, "level": "warning", "autoload_enabled": None})]
    # The supervisor hands its warnings to the service.
    assert service.ce_launch.memory_warning_sink == service._send_memory_warning


def test_the_log_names_the_cheats_a_startup_left_on(tmp_path: Path, caplog):
    """A report that cheats nobody chose were running needs which ones, and from which table."""
    from test_session_protocol import SCRIPT_SWITCH_CT

    service = _service(tmp_path)
    source = tmp_path / "defaults.CT"
    source.write_bytes(SCRIPT_SWITCH_CT)
    table = service.import_table(str(source))
    digest = str(table["sha256"])
    assert service.startup_left_on(42) == {"table_sha256": None, "record_ids": []}
    service.profile_store.upsert(app_id=42, name="Game", is_shortcut=False, table_sha256=digest, target_process="game.exe")
    service.profile_store.set_startup(app_id=42, table_sha256=digest, record_id=1, active=True, value=None)

    with caplog.at_level(logging.INFO, logger="support-logging"):
        assert service.startup_left_on(42) == {"table_sha256": digest, "record_ids": [3]}

    left = [line for line in _messages(caplog) if "event=startup.left_on" in line]
    assert len(left) == 1
    assert f"table_sha={digest[:12]}" in left[0]
    assert "record_ids=3" in left[0]
