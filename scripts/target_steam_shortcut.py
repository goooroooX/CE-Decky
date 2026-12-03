#!/usr/bin/env python3
"""Add a non-Steam game to this device's library through Steam's own API, or remove one.

A device check on a game that is not a Steam app needs it in the library as a
shortcut: CE Decky finds a game by what Steam says is running, and Steam only
says that about something it started. Adding one by hand meant Desktop Mode, or
editing `shortcuts.vdf`, which the running client overwrites from its own copy.

`add` asks the running client in its `SharedJSContext` page, through the same
DevTools client the other CEF probes use: `SteamClient.Apps.AddShortcut`, then
the name, the start directory, the launch options and, with `--compat-tool`,
`SpecifyCompatTool`. Paths are handed over unquoted, because `AddShortcut`
quotes the program itself and a quoted path comes back quoted twice. Every
value reaches the page as a JSON literal, never as text spliced into code.

It refuses before writing anything: a program that is not an absolute regular
file, a start directory that is not a directory, a program some shortcut
already starts, and a compatibility tool Steam does not know by that name. A
tool name is Steam's internal one (`proton_11`, `GE-Proton11-12-x86_64`), not
the folder the panel shows, and the names accepted are the ones this device
declares: each `compat_tools` key in a `compatibilitytool.vdf`, and each name
Steam has already mapped to an app in `config/config.vdf`. `list-tools` prints
them. A Valve Proton never mapped to anything here is unknown by that test and
is refused rather than guessed at; choosing it once in Steam's own Properties
makes it known. The converse does not hold: a name known only from that
mapping may belong to a tool since removed, which Steam then fails to start.

Steam's answer is not the proof. After the calls it reads back what Steam wrote
to disk, bounded: the name, the program through the plugin's own
`shortcut_program`, the start directory and the launch options from
`shortcuts.vdf`, and the tool from `CompatToolMapping`, and it says which of
them did not arrive. A call Steam did not answer in time is reported as that,
never as a change that was made or refused.

`remove --appid` removes one shortcut by `SteamClient.Apps.RemoveShortcut`, and
only an AppID this device's `shortcuts.vdf` holds as a shortcut; it is reported
removed only once that file no longer holds it. The game's
files and its `compatdata` prefix are left where they are.

This is maintainer tooling for a device session. CE Decky itself never writes
Steam state, and nothing under `src/` or `py_modules/` calls this.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Any, Callable

if __package__:
    from . import host_platform
else:
    import host_platform

ROOT = Path(__file__).resolve().parents[1]
MODULE_ROOT = ROOT / "py_modules"
if str(MODULE_ROOT) not in sys.path:
    sys.path.insert(0, str(MODULE_ROOT))

from ce_decky.atomic import read_regular_bytes  # noqa: E402
from ce_decky.managed_ce import SYSTEM_COMPAT_TOOL_ROOTS, discover_steam_library_roots  # noqa: E402
from ce_decky.shortcuts_vdf import parse_binary  # noqa: E402
from ce_decky.steam_library import shortcut_program  # noqa: E402

EXIT_FAILED = 1
EXIT_REFUSED = 2

MAX_TEXT_VDF_BYTES = 16 * 1024 * 1024
MAX_SHORTCUTS_BYTES = 16 * 1024 * 1024
MAX_NAME_CHARS = 256
MAX_LAUNCH_OPTIONS_CHARS = 4096
# How long Steam is given to write what it was asked to. Generous on purpose:
# the bound only matters when something did not arrive.
READBACK_SECONDS = 20.0

# What the read-back has to find on disk before the shortcut is called added.
CHECKS = ("name_ok", "program_ok", "exe_quoted_once", "start_dir_ok", "launch_options_ok", "compat_tool_ok")

_TOKEN = re.compile(r'"((?:[^"\\]|\\.)*)"|([{}])')
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


class Refused(Exception):
    """A request this helper declines before writing anything."""


def parse_text_vdf(text: str) -> dict[str, Any]:
    """Steam's text KeyValues as nested dicts; a later duplicate key wins.

    Comments and conditionals do not occur in the two files this reads, and an
    unbalanced file is refused rather than half-read.
    """
    root: dict[str, Any] = {}
    stack = [root]
    pending: str | None = None
    for match in _TOKEN.finditer(text):
        string, brace = match.groups()
        if brace == "{":
            if pending is None:
                raise ValueError("an object with no key")
            child: dict[str, Any] = {}
            stack[-1][pending] = child
            stack.append(child)
            pending = None
        elif brace == "}":
            if pending is not None or len(stack) == 1:
                raise ValueError("an unbalanced closing brace")
            stack.pop()
        elif pending is None:
            pending = string.replace('\\"', '"').replace("\\\\", "\\")
        else:
            stack[-1][pending] = string.replace('\\"', '"').replace("\\\\", "\\")
            pending = None
    if len(stack) != 1 or pending is not None:
        raise ValueError("an unterminated object")
    return root


def _read_text_vdf(path: Path) -> dict[str, Any] | None:
    try:
        data = read_regular_bytes(path, max_bytes=MAX_TEXT_VDF_BYTES, allow_missing=True)
    except (OSError, ValueError):
        return None
    if data is None:
        return None
    try:
        return parse_text_vdf(data.decode("utf-8", errors="replace"))
    except ValueError:
        return None


def _child(node: Any, key: str) -> Any:
    """One key of a KeyValues object, compared as Steam does: without case."""
    if not isinstance(node, dict):
        return None
    for name, value in node.items():
        if name.casefold() == key.casefold():
            return value
    return None


def compat_tool_mapping(steam_roots: list[Path]) -> dict[int, str]:
    """AppID to the tool name Steam has mapped to it, from each root's `config.vdf`."""
    mapping: dict[int, str] = {}
    for root in steam_roots:
        tree = _read_text_vdf(root / "config" / "config.vdf")
        node = tree
        for key in ("InstallConfigStore", "Software", "Valve", "Steam", "CompatToolMapping"):
            node = _child(node, key)
        if not isinstance(node, dict):
            continue
        for app, entry in node.items():
            name = _child(entry, "name")
            if app.isdigit() and isinstance(name, str) and name:
                mapping[int(app)] = name
    return mapping


def known_compat_tools(steam_roots: list[Path]) -> dict[str, str]:
    """Every tool name this device declares, with where it was declared."""
    known: dict[str, str] = {}
    tool_roots = [root / "compatibilitytools.d" for root in steam_roots] + list(SYSTEM_COMPAT_TOOL_ROOTS)
    for tool_root in tool_roots:
        try:
            entries = sorted(os.listdir(tool_root))
        except OSError:
            continue
        for entry in entries:
            manifest = tool_root / entry / "compatibilitytool.vdf"
            tools = _child(_child(_read_text_vdf(manifest), "compatibilitytools"), "compat_tools")
            if isinstance(tools, dict):
                for name in tools:
                    known.setdefault(name, str(manifest))
    for name in sorted(set(compat_tool_mapping(steam_roots).values())):
        known.setdefault(name, "config.vdf CompatToolMapping")
    return known


def shortcut_entries(steam_roots: list[Path], unreadable: list[str] | None = None) -> list[dict[str, Any]]:
    """Every shortcut in every Steam user's `shortcuts.vdf`: AppID, name, program text.

    A store that is there but cannot be read or parsed, which is what a read
    in the middle of Steam's own write can meet, is skipped here and its path
    added to `unreadable` where one is given: what it holds is unknown, which
    is not the same as holding nothing. A store that is not there holds nothing.
    """
    found: list[dict[str, Any]] = []
    for root in steam_roots:
        userdata = root / "userdata"
        try:
            users = sorted(os.listdir(userdata))
        except OSError:
            continue
        for user in users:
            store = userdata / user / "config/shortcuts.vdf"
            try:
                data = read_regular_bytes(store, max_bytes=MAX_SHORTCUTS_BYTES, allow_missing=True)
            except (OSError, ValueError):
                if unreadable is not None:
                    unreadable.append(str(store))
                continue
            if data is None:
                continue
            try:
                nodes = parse_binary(data)
            except (ValueError, RuntimeError):
                if unreadable is not None:
                    unreadable.append(str(store))
                continue
            for top in nodes:
                if top.key.casefold() != "shortcuts" or not isinstance(top.value, list):
                    continue
                for entry in top.value:
                    if not isinstance(entry.value, list):
                        continue
                    fields = {node.key.casefold(): node.value for node in entry.value}
                    app_id = fields.get("appid")
                    if not isinstance(app_id, int) or isinstance(app_id, bool):
                        continue
                    found.append({
                        "app_id": app_id & 0xFFFFFFFF,
                        "name": fields.get("appname"),
                        "exe": fields.get("exe"),
                        "start_dir": fields.get("startdir"),
                        "launch_options": fields.get("launchoptions"),
                    })
    return found


def _program_of(exe: object) -> str | None:
    """The program a shortcut's command line names, with its quotes taken off."""
    if not isinstance(exe, str):
        return None
    text = exe.strip()
    while text.startswith('"') and text.endswith('"') and len(text) >= 2:
        text = text[1:-1].strip()
    return text or None


def plan_add(
    name: str,
    exe: str,
    start_dir: str | None,
    launch_options: str,
    compat_tool: str | None,
    *,
    shortcuts: list[dict[str, Any]],
    known_tools: dict[str, str],
) -> dict[str, Any]:
    """The checked request, or `Refused` saying what is wrong with it."""
    name = name.strip()
    if not name or len(name) > MAX_NAME_CHARS or _CONTROL.search(name):
        raise Refused("the name must be 1 to 256 printable characters")
    program = Path(exe)
    if not program.is_absolute():
        raise Refused(f"the program must be an absolute path: {exe}")
    try:
        program = program.resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise Refused(f"the program is not there: {exe} ({exc})") from exc
    if not program.is_file():
        raise Refused(f"the program is not a regular file: {program}")
    directory = Path(start_dir) if start_dir else program.parent
    if not directory.is_absolute() or not directory.is_dir():
        raise Refused(f"the start directory is not an absolute directory: {directory}")
    if len(launch_options) > MAX_LAUNCH_OPTIONS_CHARS or _CONTROL.search(launch_options):
        raise Refused("the launch options must be printable and at most 4096 characters")
    for entry in shortcuts:
        if _program_of(entry.get("exe")) == str(program):
            raise Refused(f"shortcut {entry['app_id']} ({entry.get('name')!r}) already starts {program}")
    if compat_tool is not None and compat_tool not in known_tools:
        raise Refused(
            f"Steam does not know a compatibility tool named {compat_tool!r} on this device; "
            "list-tools prints the names it does"
        )
    return {
        "name": name,
        "exe": str(program),
        "start_dir": str(directory),
        "launch_options": launch_options,
        "compat_tool": compat_tool,
    }


def add_expression(request: dict[str, Any]) -> str:
    """The JavaScript that asks Steam for the shortcut, every value a JSON literal."""
    literal = json.dumps
    return (
        "(async()=>{"
        f"const id=await SteamClient.Apps.AddShortcut({literal(request['name'])},{literal(request['exe'])},"
        f"{literal(request['start_dir'])},{literal(request['launch_options'])});"
        "if(typeof id!=='number'||id<=0)throw new Error('AddShortcut returned no AppID');"
        # Once the shortcut exists its AppID is the one thing the caller needs to
        # undo it, so a setter that fails after this point still returns it.
        "try{"
        f"await SteamClient.Apps.SetShortcutName(id,{literal(request['name'])});"
        f"await SteamClient.Apps.SetShortcutStartDir(id,{literal(request['start_dir'])});"
        f"await SteamClient.Apps.SetShortcutLaunchOptions(id,{literal(request['launch_options'])});"
        + (f"await SteamClient.Apps.SpecifyCompatTool(id,{literal(request['compat_tool'])});" if request["compat_tool"] else "")
        + "}catch(e){return JSON.stringify({app_id:id>>>0,error:String(e)});}"
        "return JSON.stringify({app_id:id>>>0});})()"
    )


def wait_removed(
    app_id: int,
    *,
    steam_roots: list[Path],
    deadline: float,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> str:
    """What `shortcuts.vdf` said about the AppID by the deadline.

    `removed` only from a reading in which every store was read and none holds
    it, so the last shortcut going still counts. Otherwise the reading at the
    deadline: `present` where a store still holds it, `unreadable` where none
    that could be read does but one could not be read at all.
    """
    while True:
        unreadable: list[str] = []
        entries = shortcut_entries(steam_roots, unreadable)
        if any(entry["app_id"] == app_id for entry in entries):
            outcome = "present"
        elif unreadable:
            outcome = "unreadable"
        else:
            return "removed"
        if clock() >= deadline:
            return outcome
        sleep(0.5)


def remove_expression(app_id: int) -> str:
    return f"(async()=>{{await SteamClient.Apps.RemoveShortcut({int(app_id)});return JSON.stringify({{removed:{int(app_id)}}});}})()"


def read_back(
    app_id: int,
    request: dict[str, Any],
    *,
    user_home: Path,
    steam_roots: list[Path],
    deadline: float,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    """What Steam wrote to disk for the new shortcut, waited on until the deadline."""
    while True:
        program = shortcut_program(user_home, app_id)
        entry = next((item for item in shortcut_entries(steam_roots) if item["app_id"] == app_id), None)
        tool = compat_tool_mapping(steam_roots).get(app_id)
        result = {
            "name": entry.get("name") if entry else None,
            "name_ok": bool(entry) and entry.get("name") == request["name"],
            "launch_options": entry.get("launch_options") if entry else None,
            "launch_options_ok": bool(entry) and (entry.get("launch_options") or "") == request["launch_options"],
            "program": program,
            "program_ok": program == request["exe"],
            "exe_field": entry.get("exe") if entry else None,
            "exe_quoted_once": bool(entry) and entry.get("exe") == f'"{request["exe"]}"',
            "start_dir": entry.get("start_dir") if entry else None,
            "start_dir_ok": bool(entry) and _program_of(entry.get("start_dir")) == request["start_dir"],
            "compat_tool": tool,
            "compat_tool_ok": request["compat_tool"] is None or tool == request["compat_tool"],
        }
        if all(result[key] for key in CHECKS) or clock() >= deadline:
            return result
        sleep(0.5)


def _steam_roots(user_home: Path) -> list[Path]:
    roots, _ = discover_steam_library_roots(user_home)
    return roots


def _user_home() -> Path:
    if __package__:
        from .target_plugin_install import resolve_install_authority
    else:
        from target_plugin_install import resolve_install_authority
    try:
        home = resolve_install_authority().get("user_home")
    except (OSError, RuntimeError, ValueError) as exc:
        raise Refused(f"CE Decky's user home could not be resolved ({exc})") from exc
    if not home:
        raise Refused("CE Decky's install authority names no user home")
    return Path(str(home))


def _evaluate(expression: str, timeout: float) -> Any:
    if __package__:
        from .target_steam_library_probe import DEFAULT_ENDPOINT, _evaluate as evaluate
    else:
        from target_steam_library_probe import DEFAULT_ENDPOINT, _evaluate as evaluate
    return evaluate(DEFAULT_ENDPOINT, expression, timeout)


def main(argv: list[str] | None = None) -> int:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--timeout", type=float, default=15.0, help="seconds Steam is given to answer")
    common.add_argument("--json", action="store_true", help="print the whole answer as JSON")
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    add = commands.add_parser("add", parents=[common], help="add one non-Steam shortcut")
    add.add_argument("--name", required=True, help="the name the library shows")
    add.add_argument("--exe", required=True, help="the absolute path of the program it starts")
    add.add_argument("--start-dir", help="the directory it starts in; the program's own by default")
    add.add_argument("--launch-options", default="", help="Steam launch options, as Properties takes them")
    add.add_argument("--compat-tool", help="Steam's internal compatibility tool name, such as proton_11")
    remove = commands.add_parser("remove", parents=[common], help="remove one non-Steam shortcut by AppID")
    remove.add_argument("--appid", type=int, required=True, help="the shortcut's exact AppID")
    commands.add_parser("list-tools", parents=[common], help="print the compatibility tool names this device declares")
    args = parser.parse_args(argv)
    if not 1 <= args.timeout <= 120:
        parser.error("--timeout must be between 1 and 120 seconds")
    try:
        host_platform.require("The Steam shortcut helper", needs_procfs=False)
    except host_platform.UnsupportedHost as exc:
        return host_platform.refuse(exc)

    try:
        user_home = _user_home()
        steam_roots = _steam_roots(user_home)
        if args.command == "list-tools":
            answer: dict[str, Any] = {"tools": known_compat_tools(steam_roots)}
        elif args.command == "add":
            request = plan_add(
                args.name, args.exe, args.start_dir, args.launch_options, args.compat_tool,
                shortcuts=shortcut_entries(steam_roots), known_tools=known_compat_tools(steam_roots),
            )
            print(f"steam shortcut: asking Steam to add {request['name']!r} -> {request['exe']}", file=sys.stderr)
            reply = _evaluate(add_expression(request), args.timeout)
            app_id = int(reply["app_id"])
            if reply.get("error"):
                print(f"steam shortcut: Steam added shortcut {app_id} and then refused to finish it: {reply['error']}; "
                      f"remove --appid {app_id} takes it out", file=sys.stderr)
                return EXIT_FAILED
            check = read_back(app_id, request, user_home=user_home, steam_roots=steam_roots,
                              deadline=time.monotonic() + READBACK_SECONDS)
            answer = {"added": app_id, "request": request, "on_disk": check}
            if not all(check[key] for key in CHECKS):
                print(json.dumps(answer, indent=2), file=sys.stderr)
                print("steam shortcut: Steam answered, but what it wrote does not match the request", file=sys.stderr)
                return EXIT_FAILED
        else:
            app_id = args.appid & 0xFFFFFFFF
            if not any(entry["app_id"] == app_id for entry in shortcut_entries(steam_roots)):
                raise Refused(f"{app_id} is not a shortcut this device's shortcuts.vdf holds")
            print(f"steam shortcut: asking Steam to remove shortcut {app_id}", file=sys.stderr)
            _evaluate(remove_expression(app_id), args.timeout)
            # Steam's answer is not the proof; the file it writes is.
            outcome = wait_removed(app_id, steam_roots=steam_roots, deadline=time.monotonic() + READBACK_SECONDS)
            if outcome == "present":
                print(f"steam shortcut: Steam answered, but shortcuts.vdf still holds {app_id} after "
                      f"{READBACK_SECONDS:.0f} s", file=sys.stderr)
                return EXIT_FAILED
            if outcome != "removed":
                print(f"steam shortcut: Steam answered, but shortcuts.vdf could not be read for {READBACK_SECONDS:.0f} s;"
                      f" whether {app_id} was removed is unknown", file=sys.stderr)
                return EXIT_FAILED
            answer = {"removed": app_id}
    except Refused as exc:
        print(f"steam shortcut: refused: {exc}", file=sys.stderr)
        return EXIT_REFUSED
    except TimeoutError as exc:
        # Not the same as a change that was checked and failed: Steam may have
        # made it after all, so the library has to be read before going on.
        print(f"steam shortcut: Steam did not answer in time ({exc}); whether the library changed is unknown, "
              "so read shortcuts.vdf before going on", file=sys.stderr)
        return EXIT_FAILED
    except (OSError, RuntimeError, TimeoutError, ValueError, KeyError, TypeError) as exc:
        print(f"steam shortcut: {type(exc).__name__}: {exc}", file=sys.stderr)
        return EXIT_FAILED

    if args.json:
        print(json.dumps({"schema": 1, **answer}, indent=2, sort_keys=True))
    elif args.command == "list-tools":
        for name, where in sorted(answer["tools"].items()):
            print(f"{name}\t{where}")
    elif args.command == "add":
        print(f"added shortcut {answer['added']}: {answer['request']['name']!r}, program {answer['on_disk']['program']}, "
              f"compatibility tool {answer['on_disk']['compat_tool'] or 'none'}")
    else:
        print(f"removed shortcut {answer['removed']}; the game's files and its compatdata prefix are left in place")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
