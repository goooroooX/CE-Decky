"""Adding a non-Steam shortcut through Steam's own API, checked before and after."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from ce_decky.shortcuts_vdf import INT32, OBJECT, STRING, Node, serialize_binary
from scripts import target_steam_shortcut as shortcut


def _shortcuts(root: Path, entries: list[dict[str, object]]) -> None:
    store = root / "userdata" / "1" / "config"
    store.mkdir(parents=True)
    rows = [
        Node(OBJECT, str(index), [
            Node(INT32, "appid", entry["appid"]),
            Node(STRING, "AppName", entry["name"]),
            Node(STRING, "Exe", entry["exe"]),
            Node(STRING, "StartDir", entry.get("start_dir", "")),
            Node(STRING, "LaunchOptions", entry.get("launch_options", "")),
        ])
        for index, entry in enumerate(entries)
    ]
    (store / "shortcuts.vdf").write_bytes(serialize_binary([Node(OBJECT, "shortcuts", rows)]))


def _config(root: Path, mapping: dict[int, str]) -> None:
    (root / "config").mkdir(parents=True, exist_ok=True)
    rows = "".join(f'"{app}" {{ "name" "{name}" "config" "" "priority" "250" }}' for app, name in mapping.items())
    (root / "config" / "config.vdf").write_text(
        f'"InstallConfigStore" {{ "Software" {{ "Valve" {{ "Steam" {{ "CompatToolMapping" {{ {rows} }} }} }} }} }}',
        encoding="utf-8",
    )


def _program(tmp_path: Path) -> Path:
    program = tmp_path / "games" / "game" / "game.exe"
    program.parent.mkdir(parents=True)
    program.write_bytes(b"MZ")
    return program


def test_text_keyvalues_nest_unescape_and_refuse_an_unbalanced_file():
    parsed = shortcut.parse_text_vdf('"a" { "b" "say \\"hi\\"" "c" { "d" "e" } }')
    assert parsed == {"a": {"b": 'say "hi"', "c": {"d": "e"}}}
    with pytest.raises(ValueError):
        shortcut.parse_text_vdf('"a" { "b" "c"')
    with pytest.raises(ValueError):
        shortcut.parse_text_vdf('"a" "b" }')


def test_a_tool_is_known_by_its_own_manifest_or_by_a_mapping_steam_already_made(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(shortcut, "SYSTEM_COMPAT_TOOL_ROOTS", ())
    tool = tmp_path / "compatibilitytools.d" / "Custom-Proton"
    tool.mkdir(parents=True)
    (tool / "compatibilitytool.vdf").write_text(
        '"compatibilitytools" { "compat_tools" { "Custom-Proton-x86_64" { "install_path" "." } } }', encoding="utf-8",
    )
    _config(tmp_path, {3000000001: "proton_11", 220: "proton_experimental"})
    known = shortcut.known_compat_tools([tmp_path])
    # The folder's name is not the tool's name; the manifest's key is.
    assert set(known) == {"Custom-Proton-x86_64", "proton_11", "proton_experimental"}
    assert shortcut.compat_tool_mapping([tmp_path]) == {3000000001: "proton_11", 220: "proton_experimental"}


def test_shortcut_appids_are_read_unsigned_with_their_program_and_directory(tmp_path: Path):
    _shortcuts(tmp_path, [{"appid": -937244792, "name": "A game", "exe": '"/g/a.exe"', "start_dir": "/g"}])
    assert shortcut.shortcut_entries([tmp_path]) == [
        {"app_id": 3357722504, "name": "A game", "exe": '"/g/a.exe"', "start_dir": "/g", "launch_options": ""},
    ]


def test_a_checked_request_defaults_its_directory_and_refuses_what_steam_would_take(tmp_path: Path):
    program = _program(tmp_path)
    known = {"proton_11": "config.vdf CompatToolMapping"}
    plan = shortcut.plan_add("A game", str(program), None, "", "proton_11", shortcuts=[], known_tools=known)
    assert plan == {
        "name": "A game", "exe": str(program), "start_dir": str(program.parent),
        "launch_options": "", "compat_tool": "proton_11",
    }
    refusals = [
        ("", str(program), None, "", None),
        ("A\ngame", str(program), None, "", None),
        ("A game", "game.exe", None, "", None),
        ("A game", str(program.parent / "missing.exe"), None, "", None),
        ("A game", str(program.parent), None, "", None),
        ("A game", str(program), str(program), "", None),
        ("A game", str(program), None, "", "GE-Proton11-12"),
    ]
    for name, exe, start_dir, options, tool in refusals:
        with pytest.raises(shortcut.Refused):
            shortcut.plan_add(name, exe, start_dir, options, tool, shortcuts=[], known_tools=known)


def test_a_program_some_shortcut_already_starts_is_refused_however_it_was_quoted(tmp_path: Path):
    program = _program(tmp_path)
    for stored in (f'"{program}"', f'""{program}""', str(program)):
        with pytest.raises(shortcut.Refused, match="already starts"):
            shortcut.plan_add("Again", str(program), None, "", None,
                              shortcuts=[{"app_id": 1, "name": "A game", "exe": stored}], known_tools={})


def test_every_value_reaches_the_page_as_a_json_literal():
    request = {
        "name": 'A "game"</script>', "exe": "/g/a.exe", "start_dir": "/g",
        "launch_options": "PROTON_LOG=1 %command%", "compat_tool": None,
    }
    expression = shortcut.add_expression(request)
    assert json.dumps(request["name"]) in expression
    assert 'AddShortcut("A \\"game\\"</script>","/g/a.exe","/g","PROTON_LOG=1 %command%")' in expression
    # Unquoted: AddShortcut quotes the program itself.
    assert '"\\"/g/a.exe\\""' not in expression
    assert "SpecifyCompatTool" not in expression
    assert 'SpecifyCompatTool(id,"proton_11")' in shortcut.add_expression({**request, "compat_tool": "proton_11"})
    assert shortcut.remove_expression(3357722504) == (
        "(async()=>{await SteamClient.Apps.RemoveShortcut(3357722504);return JSON.stringify({removed:3357722504});})()"
    )


class Clock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


def test_the_read_back_waits_for_what_steam_writes_and_names_what_never_arrived(tmp_path: Path, monkeypatch):
    program = _program(tmp_path)
    request = {"name": "A game", "exe": str(program), "start_dir": str(program.parent),
               "launch_options": "", "compat_tool": "proton_11"}
    _shortcuts(tmp_path, [{"appid": 7, "name": "A game", "exe": f'"{program}"', "start_dir": str(program.parent)}])
    monkeypatch.setattr(shortcut, "shortcut_program", lambda home, app_id: str(program) if app_id == 7 else None)
    clock = Clock()

    writes = iter([{}, {}, {7: "proton_11"}])
    real = shortcut.compat_tool_mapping
    monkeypatch.setattr(shortcut, "compat_tool_mapping", lambda roots: next(writes, {7: "proton_11"}))
    found = shortcut.read_back(7, request, user_home=tmp_path, steam_roots=[tmp_path],
                               deadline=10.0, clock=clock, sleep=clock.sleep)
    assert all(found[key] for key in shortcut.CHECKS)
    assert clock.now == 1.0

    monkeypatch.setattr(shortcut, "compat_tool_mapping", real)
    _config(tmp_path, {})
    clock.now = 0.0
    missing = shortcut.read_back(7, request, user_home=tmp_path, steam_roots=[tmp_path],
                                 deadline=3.0, clock=clock, sleep=clock.sleep)
    assert missing["compat_tool_ok"] is False and missing["program_ok"] is True
    assert clock.now >= 3.0


def test_a_shortcut_steam_created_but_would_not_finish_is_reported_by_its_appid(tmp_path: Path, monkeypatch, capsys):
    program = _program(tmp_path)
    monkeypatch.setattr(shortcut.host_platform, "require", lambda *args, **kwargs: None)
    monkeypatch.setattr(shortcut, "_user_home", lambda: tmp_path)
    monkeypatch.setattr(shortcut, "_steam_roots", lambda home: [tmp_path])
    asked: list[str] = []

    def steam(expression: str, timeout: float) -> dict[str, object]:
        asked.append(expression)
        return {"app_id": 3357722504, "error": "TypeError: no such setter"}

    monkeypatch.setattr(shortcut, "_evaluate", steam)
    assert shortcut.main(["add", "--name", "A game", "--exe", str(program)]) == shortcut.EXIT_FAILED
    assert "remove --appid 3357722504" in capsys.readouterr().err
    # The AppID is returned from the catch, after AddShortcut and before the setters' failure.
    assert asked[0].index("AddShortcut") < asked[0].index("try{") < asked[0].index("SetShortcutName")
    assert "catch(e){return JSON.stringify({app_id:id>>>0,error:String(e)});}" in asked[0]


def test_it_refuses_a_host_that_is_not_the_device(monkeypatch, capsys):
    def unsupported(*args, **kwargs):
        raise shortcut.host_platform.UnsupportedHost("not this machine")

    monkeypatch.setattr(shortcut.host_platform, "require", unsupported)
    assert shortcut.main(["list-tools"]) == shortcut.host_platform.EXIT_UNSUPPORTED_HOST
    assert "not this machine" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("stored", "failed"),
    [
        ({"name": "Another name"}, "name_ok"),
        ({"launch_options": "PROTON_LOG=1 %command%"}, "launch_options_ok"),
    ],
)
def test_a_setter_steam_answered_but_did_not_keep_is_named(tmp_path: Path, monkeypatch, stored: dict, failed: str):
    program = _program(tmp_path)
    request = {"name": "A game", "exe": str(program), "start_dir": str(program.parent),
               "launch_options": "", "compat_tool": None}
    _shortcuts(tmp_path, [{"appid": 7, "name": "A game", "exe": f'"{program}"', "start_dir": str(program.parent), **stored}])
    monkeypatch.setattr(shortcut, "shortcut_program", lambda home, app_id: str(program))
    clock = Clock()
    found = shortcut.read_back(7, request, user_home=tmp_path, steam_roots=[tmp_path], deadline=2.0,
                               clock=clock, sleep=clock.sleep)
    assert found[failed] is False
    assert all(found[key] for key in shortcut.CHECKS if key != failed)


def test_a_removal_is_reported_only_once_the_file_no_longer_holds_it(tmp_path: Path, monkeypatch, capsys):
    _shortcuts(tmp_path, [{"appid": 7, "name": "A game", "exe": '"/g/a.exe"'}])
    monkeypatch.setattr(shortcut.host_platform, "require", lambda *args, **kwargs: None)
    monkeypatch.setattr(shortcut, "_user_home", lambda: tmp_path)
    monkeypatch.setattr(shortcut, "_steam_roots", lambda home: [tmp_path])
    monkeypatch.setattr(shortcut, "READBACK_SECONDS", 0.0)
    monkeypatch.setattr(shortcut, "_evaluate", lambda expression, timeout: {"removed": 7})
    # Steam answered and kept the shortcut.
    assert shortcut.main(["remove", "--appid", "7"]) == shortcut.EXIT_FAILED
    assert "still holds 7" in capsys.readouterr().err

    def removes(expression, timeout):
        (tmp_path / "userdata" / "1" / "config" / "shortcuts.vdf").unlink()
        return {"removed": 7}

    _shortcuts_path = tmp_path / "userdata" / "1" / "config" / "shortcuts.vdf"
    assert _shortcuts_path.exists()
    monkeypatch.setattr(shortcut, "_evaluate", removes)
    assert shortcut.main(["remove", "--appid", "7"]) == 0
    assert "removed shortcut 7" in capsys.readouterr().out


def test_a_removal_that_waits_sees_a_late_write(tmp_path: Path):
    _shortcuts(tmp_path, [{"appid": 7, "name": "A game", "exe": '"/g/a.exe"'}])
    store = tmp_path / "userdata" / "1" / "config" / "shortcuts.vdf"
    clock = Clock()

    def sleep(seconds: float) -> None:
        clock.sleep(seconds)
        if clock.now >= 1.0 and store.exists():
            store.unlink()

    assert shortcut.wait_removed(7, steam_roots=[tmp_path], deadline=5.0, clock=clock, sleep=sleep) == "removed"
    assert 1.0 <= clock.now < 5.0


def test_a_store_caught_mid_write_is_not_read_as_the_shortcut_gone(tmp_path: Path):
    # Torn while Steam writes it, then written whole: the last shortcut gone,
    # which leaves an empty list rather than no file.
    _shortcuts(tmp_path / "after", [])
    emptied = (tmp_path / "after" / "userdata" / "1" / "config" / "shortcuts.vdf").read_bytes()
    _shortcuts(tmp_path, [{"appid": 7, "name": "A game", "exe": '"/g/a.exe"'}])
    store = tmp_path / "userdata" / "1" / "config" / "shortcuts.vdf"
    whole = store.read_bytes()
    store.write_bytes(whole[: len(whole) // 2])
    clock = Clock()

    def sleep(seconds: float) -> None:
        clock.sleep(seconds)
        if clock.now >= 1.0:
            store.write_bytes(emptied)

    assert shortcut.wait_removed(7, steam_roots=[tmp_path], deadline=5.0, clock=clock, sleep=sleep) == "removed"
    assert 1.0 <= clock.now < 5.0


def test_a_store_that_stays_unreadable_is_neither_removal_nor_presence(tmp_path: Path, monkeypatch, capsys):
    _shortcuts(tmp_path, [{"appid": 7, "name": "A game", "exe": '"/g/a.exe"'}])
    store = tmp_path / "userdata" / "1" / "config" / "shortcuts.vdf"
    whole = store.read_bytes()
    clock = Clock()

    def tear(seconds: float) -> None:
        clock.sleep(seconds)
        store.write_bytes(b"\x00shortcuts")

    tear(0)
    unreadable: list[str] = []
    assert shortcut.shortcut_entries([tmp_path], unreadable) == []
    assert unreadable == [str(store)]
    assert shortcut.wait_removed(7, steam_roots=[tmp_path], deadline=3.0, clock=clock, sleep=tear) == "unreadable"
    assert clock.now >= 3.0

    store.write_bytes(whole)
    monkeypatch.setattr(shortcut.host_platform, "require", lambda *args, **kwargs: None)
    monkeypatch.setattr(shortcut, "_user_home", lambda: tmp_path)
    monkeypatch.setattr(shortcut, "_steam_roots", lambda home: [tmp_path])
    monkeypatch.setattr(shortcut, "READBACK_SECONDS", 0.0)
    monkeypatch.setattr(shortcut, "_evaluate", lambda expression, timeout: store.write_bytes(b"\x00shortcuts"))
    assert shortcut.main(["remove", "--appid", "7"]) == shortcut.EXIT_FAILED
    assert "whether 7 was removed is unknown" in capsys.readouterr().err


def test_steam_not_answering_is_not_reported_as_a_change(tmp_path: Path, monkeypatch, capsys):
    _shortcuts(tmp_path, [{"appid": 7, "name": "A game", "exe": '"/g/a.exe"'}])
    monkeypatch.setattr(shortcut.host_platform, "require", lambda *args, **kwargs: None)
    monkeypatch.setattr(shortcut, "_user_home", lambda: tmp_path)
    monkeypatch.setattr(shortcut, "_steam_roots", lambda home: [tmp_path])

    def silent(expression, timeout):
        raise TimeoutError

    monkeypatch.setattr(shortcut, "_evaluate", silent)
    assert shortcut.main(["remove", "--appid", "7"]) == shortcut.EXIT_FAILED
    assert "whether the library changed is unknown" in capsys.readouterr().err
