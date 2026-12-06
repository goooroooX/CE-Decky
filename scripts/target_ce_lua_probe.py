#!/usr/bin/env python3
"""Run Cheat Engine directly with a Lua probe against a target in its own prefix.

Debugging what Cheat Engine itself does inside Wine is done by running it with
a probe rather than by reinstalling the plugin to see what fails: one
experiment per run. The harness for that was rebuilt by hand every time - a
writable copy of Cheat Engine, a bootstrap `main.lua`, the environment
`proton runinprefix` needs, the target's process, and the cleanup - and the
hand-built version hung twice and once killed its own shell with a `pkill -f`.

The Cheat Engine is the exact executable the plugin has registered, copied
once per executable SHA-256 under `build/ce-lua-probe/`, never modified in
place. In the copy `main.lua` loads the probe first, then Cheat Engine's own
`main.lua`, and `autorun/versioncheck.lua` is left out, because its modal form
blocks everything after it. The probe is handed two environment variables:

- `CE_LUA_PROBE_TARGET`, the program to open, by process name;
- `CE_LUA_PROBE_OUT`, the `Z:` path of the report it writes before
  `closeCE()`.

The target is one of two:

- `--appid` and `--target`: a game already running. Its process is chosen by
  `argv[0]` and by its own environment declaring that AppID, never by a
  pattern over command lines, and Cheat Engine joins it with the prefix, the
  Proton and the display that process carries.
- `--tutorial i386|x86_64` with `--proton '<tool name>'`: Cheat Engine's own
  tutorial from the copy, started in a scratch prefix under the run directory,
  which is a 32/64-bit pair needing no game. `--new-wow64` sets
  `PROTON_USE_WOW64=1` for a Proton that still offers both modes.

It waits for the report, bounded by `--timeout`, then ends Cheat Engine, and
for a tutorial the tutorial and the scratch prefix's wineserver, by PID and
prefix only. It prints the report and exits 0 when one arrived, 1 when none
did, 2 when refused, 3 on a host that is not the device.

`--probe-arg` hands the probe one line of text as `CE_LUA_PROBE_ARG`, which a
probe may read as its own options. `--sample-rss` is for a probe that asks
whether Cheat Engine's memory grows:
it records Cheat Engine's resident size once a second in `rss.tsv` beside the
report and waits for Cheat Engine to exit rather than for the report to stop
growing, 300 seconds by default. Such a run is complete only when Cheat Engine
exited inside the bound and the report ends with a `done` line; otherwise what
was measured is printed and the exit is 1, marked INCOMPLETE. A probe that marks its phases with `phase` and `end` lines gets each
phase's growth printed beside the summary. The measurement is taken here, from outside, because inside Wine
`/proc/self` is wineserver rather than Cheat Engine.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import Iterable

if __package__:
    from . import host_platform
else:
    import host_platform

ROOT = Path(__file__).resolve().parents[1]
MODULE_ROOT = ROOT / "py_modules"
if str(MODULE_ROOT) not in sys.path:
    sys.path.insert(0, str(MODULE_ROOT))

from ce_decky.ce_launch import resolve_game_mode_display  # noqa: E402
from ce_decky.config import ConfigStore  # noqa: E402
from ce_decky.managed_ce import discover_proton_tools  # noqa: E402
from ce_decky.session_protocol import wine_z_path  # noqa: E402

EXIT_NO_REPORT = 1
EXIT_REFUSED = 2
WORK_ROOT = ROOT / "build" / "ce-lua-probe"
PROBE_NAME = "ce-lua-probe.lua"
SOURCE_MAIN_NAME = ".ce-lua-probe-source-main.lua"
COPY_MARKER = ".ce-lua-probe-copy"
TUTORIALS = {"i386": "gtutorial-i386.exe", "x86_64": "gtutorial-x86_64.exe"}
CE_EXECUTABLES = ("cheatengine-x86_64.exe", "cheatengine-i386.exe")
MAX_PROBE_BYTES = 256 * 1024
MAX_REPORT_PRINT = 64 * 1024
TARGET_START_SECONDS = 120
BOOTSTRAP = (
    "-- Written by scripts/target_ce_lua_probe.py: the probe first, then Cheat Engine's own main.lua.\n"
    f"dofile(getCheatEngineDir() .. [[{PROBE_NAME}]])\n"
    f"dofile(getCheatEngineDir() .. [[{SOURCE_MAIN_NAME}]])\n"
)


class Refused(Exception):
    """A run this declines before starting anything."""


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def prepare_copy(source_root: Path, executable_sha: str, probe: bytes, work_root: Path = WORK_ROOT) -> Path:
    """A writable copy of Cheat Engine carrying this probe, made once per executable SHA."""
    copy = work_root / f"ce-{executable_sha[:16]}"
    if not (copy / COPY_MARKER).is_file():
        if copy.exists():
            shutil.rmtree(copy)
        shutil.copytree(source_root, copy, symlinks=False)
        for directory, _, files in os.walk(copy):
            os.chmod(directory, 0o755)
            for name in files:
                os.chmod(Path(directory) / name, 0o644)
        main = copy / "main.lua"
        if not main.is_file():
            raise Refused(f"{source_root} holds no main.lua, so it is not a Cheat Engine this can bootstrap")
        main.rename(copy / SOURCE_MAIN_NAME)
        # Its modal form stops everything Cheat Engine would run after it.
        (copy / "autorun" / "versioncheck.lua").unlink(missing_ok=True)
        (copy / "main.lua").write_text(BOOTSTRAP, encoding="utf-8")
        (copy / COPY_MARKER).write_text(executable_sha + "\n", encoding="ascii")
    (copy / PROBE_NAME).write_bytes(probe)
    return copy


def _cmdline(proc_root: Path, pid: str) -> list[str]:
    try:
        return (proc_root / pid / "cmdline").read_bytes().decode("utf-8", "replace").split("\0")
    except OSError:
        return []


def _environ(proc_root: Path, pid: str) -> dict[str, str]:
    try:
        raw = (proc_root / pid / "environ").read_bytes()
    except OSError:
        return {}
    pairs = (item.split("=", 1) for item in raw.decode("utf-8", "replace").split("\0") if "=" in item)
    return dict(pairs)


def pids_by_program(suffix: str, proc_root: Path = Path("/proc"), compat: str | None = None) -> list[tuple[int, dict[str, str]]]:
    """Processes whose `argv[0]` ends with `suffix`, with their environments.

    `argv[0]` only, with Wine's backslashes read as slashes: a shell whose
    command line merely mentions the name never matches.
    """
    found = []
    wanted = suffix.replace("\\", "/").lower()
    for entry in sorted(proc_root.iterdir(), key=lambda path: path.name):
        if not entry.name.isdigit():
            continue
        argv = _cmdline(proc_root, entry.name)
        if not argv or not argv[0].replace("\\", "/").lower().endswith(wanted):
            continue
        environ = _environ(proc_root, entry.name)
        if compat is not None and environ.get("STEAM_COMPAT_DATA_PATH") != compat:
            continue
        found.append((int(entry.name), environ))
    return found


def game_process(app_id: int, target: str, proc_root: Path = Path("/proc")) -> dict[str, str]:
    """The running game's environment: its own process, declaring this AppID."""
    declared = str(app_id)
    matches = [
        environ for _, environ in pids_by_program("/" + target, proc_root)
        if environ.get("STEAM_COMPAT_DATA_PATH") and declared in (environ.get("SteamAppId"), environ.get("SteamGameId"))
    ]
    prefixes = {environ["STEAM_COMPAT_DATA_PATH"] for environ in matches}
    if not matches:
        raise Refused(f"no running {target} declares AppID {app_id}")
    if len(prefixes) != 1:
        raise Refused(f"{target} runs in more than one prefix for AppID {app_id}; which one is not guessed")
    return matches[0]


def proton_from_environment(environ: dict[str, str]) -> Path:
    """The Proton the game runs under: the tool path that holds a `proton` script."""
    for entry in environ.get("STEAM_COMPAT_TOOL_PATHS", "").split(":"):
        candidate = Path(entry)
        if entry and (candidate / "proton").is_file():
            return candidate
    raise Refused("the game's environment names no Proton tool directory")


def proton_by_name(user_home: Path, name: str) -> Path:
    for tool in discover_proton_tools(user_home):
        if tool.name == name:
            return Path(tool.path)
    names = ", ".join(sorted(tool.name for tool in discover_proton_tools(user_home)))
    raise Refused(f"no installed Proton is named {name!r}; installed: {names}")


def _child_environment(extra: dict[str, str]) -> dict[str, str]:
    environ = {key: value for key, value in os.environ.items()
               if key not in {"LD_LIBRARY_PATH", "WINEPREFIX", "WINEDEBUG"} and not key.startswith(("STEAM_COMPAT_", "PROTON_"))}
    environ.update(extra)
    return environ


def _start(proton: Path, verb: str, program: Path, environ: dict[str, str], log: Path) -> subprocess.Popen:
    with open(log, "wb") as handle:
        return subprocess.Popen(
            [str(proton / "proton"), verb, str(program)], env=environ, stdout=handle, stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL, start_new_session=True,
        )


def _end(pids: Iterable[int]) -> list[int]:
    ended = []
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
            ended.append(pid)
        except ProcessLookupError:
            pass
    return ended


def resident_kib(pid: int, proc_root: Path = Path("/proc")) -> tuple[int, int] | None:
    """`VmRSS` and `VmSwap` of one process in KiB, or None once it is gone.

    Read from outside: inside Wine `/proc/self` names wineserver, which opens
    files on its clients' behalf, so a probe cannot measure its own process.
    """
    try:
        text = (proc_root / str(pid) / "status").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    fields = {}
    for line in text.splitlines():
        name, _, value = line.partition(":")
        parts = value.split()
        if name in ("VmRSS", "VmSwap") and parts and parts[0].isdigit():
            fields[name] = int(parts[0])
    if "VmRSS" not in fields:
        return None
    return fields["VmRSS"], fields.get("VmSwap", 0)


def wait_for_report(report: Path, alive, timeout: float, clock=time.monotonic, sleep=time.sleep,
                    until_exit: bool = False, each_second=None) -> bool:
    """True once the report exists and stopped growing, false at the bound or when the writer is gone.

    `until_exit` waits instead for Cheat Engine to leave, for a probe that
    pauses between writes and ends with `closeCE()`, and is true only when it
    left inside the bound with a report written: a run the bound cut short is
    not a finished one, whatever it wrote. `each_second` is called once per
    wait, for a measurement taken while the probe runs.
    """
    deadline = clock() + timeout
    last = -1
    while clock() < deadline:
        if each_second is not None:
            each_second()
        if until_exit:
            if not alive():
                return report.is_file() and report.stat().st_size > 0
            sleep(1.0)
            continue
        size = report.stat().st_size if report.is_file() else 0
        if size > 0 and size == last:
            return True
        if size == 0 and not alive():
            return False
        last = size
        sleep(1.0)
    return not until_exit and report.is_file() and report.stat().st_size > 0


def finished_with_done(report_text: str) -> bool:
    """Whether a probe's report ends with its own completion line, `done`.

    A probe that measures over phases writes it only after the last one, so a
    report without it is a run that stopped early, with its own error line or
    with none.
    """
    lines = [line.strip() for line in report_text.splitlines() if line.strip()]
    return bool(lines) and lines[-1] == "done"


def cleanup(copy: Path, compat: str, ce_exe: str, tutorial: str | None, proton: Path | None,
            started: list[subprocess.Popen], *, proc_root: Path = Path("/proc"), end=None, run=subprocess.run,
            sleep=time.sleep, work_root: Path = WORK_ROOT) -> list[int]:
    """End what this run started: by PID, in this run's prefix, from this copy only.

    The copy's own directory name is in every program it ends, so neither the
    game nor any Cheat Engine the plugin started can match; for a tutorial the
    scratch prefix's wineserver is then told to stop, and nothing else is.
    That prefix is then deleted, a few hundred megabytes each run; only a
    directory named `prefix` under this tool's own work root ever is, so a
    game's prefix can never be.
    """
    end = end or _end
    programs = [ce_exe] + ([TUTORIALS[tutorial]] if tutorial else [])
    ended: list[int] = []
    for name in programs:
        ended += end([pid for pid, _ in pids_by_program(f"{copy.name}/{name}", proc_root, compat=compat)])
    for process in started:
        if process.poll() is None:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
    if tutorial and proton is not None:
        sleep(1.0)
        run(
            [str(proton / "files" / "bin" / "wineserver"), "-k"],
            env={**_child_environment({}), "WINEPREFIX": str(Path(compat) / "pfx")},
            timeout=20, check=False, capture_output=True,
        )
        scratch = Path(compat).resolve()
        if scratch.name == "prefix" and work_root.resolve() in scratch.parents:
            shutil.rmtree(scratch, ignore_errors=True)
    if ended:
        print(f"ce lua probe: ended {', '.join(map(str, ended))}", file=sys.stderr)
    return ended


class RssSampler:
    """Cheat Engine's resident size over a run, one tab-separated row a second.

    Columns: wall-clock seconds, pid, `VmRSS` KiB, `VmSwap` KiB. The probe marks
    its phases with `os.time()`, so the two line up by wall clock.
    """

    def __init__(self, path: Path, pids, proc_root: Path = Path("/proc"), clock=time.time) -> None:
        self.path, self.pids, self.proc_root, self.clock = path, pids, proc_root, clock
        self.rows: list[tuple[float, int, int, int]] = []
        path.write_text("epoch\tpid\tvmrss_kib\tvmswap_kib\n", encoding="utf-8")

    def sample(self) -> None:
        now = self.clock()
        with self.path.open("a", encoding="utf-8") as out:
            for pid in self.pids():
                reading = resident_kib(pid, self.proc_root)
                if reading is None:
                    continue
                self.rows.append((now, pid, *reading))
                out.write(f"{now:.1f}\t{pid}\t{reading[0]}\t{reading[1]}\n")

    def phases(self, report: str) -> list[str]:
        """Resident size at each phase's start and end, for a probe that marks its phases.

        A probe that logs `phase<TAB><name><TAB><epoch>` when a phase starts and
        `end<TAB><name><TAB><epoch><TAB><operations>` when it ends gets one line
        per phase: the size at the sample nearest each moment, what it grew by,
        and that per operation. A phase with no sample near it, or a
        report with no marks, gives nothing rather than a guess.
        """
        starts: dict[str, float] = {}
        lines: list[str] = []
        for raw in report.splitlines():
            parts = raw.split("\t")
            if len(parts) < 3 or parts[0] not in ("phase", "end"):
                continue
            try:
                at = float(parts[2])
            except ValueError:
                continue
            if parts[0] == "phase":
                starts[parts[1]] = at
                continue
            began = starts.pop(parts[1], None)
            first, last = self._nearest(began), self._nearest(at)
            if began is None or first is None or last is None:
                continue
            operations = int(parts[3]) if len(parts) > 3 and parts[3].isdigit() else 0
            grown = last - first
            per = f"{grown / operations:+.1f} KiB per operation" if operations else "no operations"
            lines.append(
                f"{parts[1]}: {at - began:.0f} s, {operations} operations, "
                f"{first / 1024:.1f} -> {last / 1024:.1f} MiB ({grown / 1024:+.1f} MiB, {per})"
            )
        return lines

    def _nearest(self, at: float | None) -> int | None:
        """The resident size sampled nearest `at`, within two seconds of it."""
        if at is None or not self.rows:
            return None
        row = min(self.rows, key=lambda item: abs(item[0] - at))
        return row[2] if abs(row[0] - at) <= 2.0 else None

    def summary(self) -> str:
        if not self.rows:
            return "no resident size was read"
        sizes = [row[2] for row in self.rows]
        return (f"resident size {len(self.rows)} samples: first {sizes[0]} KiB, "
                f"peak {max(sizes)} KiB, last {sizes[-1]} KiB")


def _authority() -> dict[str, object]:
    if __package__:
        from .target_plugin_install import resolve_install_authority
    else:
        from target_plugin_install import resolve_install_authority
    return resolve_install_authority()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--lua", required=True, help="the probe to run, e.g. scripts/ce_lua_probes/modules.lua")
    parser.add_argument("--appid", type=int, help="a running game's AppID; needs --target")
    parser.add_argument("--target", help="the running game's program, e.g. game.exe")
    parser.add_argument("--tutorial", choices=sorted(TUTORIALS), help="Cheat Engine's own tutorial in a scratch prefix")
    parser.add_argument("--proton", help="the installed Proton's name for --tutorial, e.g. 'Proton 11.0'")
    parser.add_argument("--new-wow64", action="store_true", help="PROTON_USE_WOW64=1, for --tutorial")
    parser.add_argument("--ce-exe", choices=CE_EXECUTABLES, default=CE_EXECUTABLES[0], help="which Cheat Engine of the copy to run")
    parser.add_argument("--timeout", type=float, default=None,
                        help="seconds to wait for the report, 10-300; 60 by default, 300 with --sample-rss")
    parser.add_argument("--probe-arg", default="",
                        help="text handed to the probe as CE_LUA_PROBE_ARG, such as the phases to run")
    parser.add_argument("--sample-rss", action="store_true",
                        help="record Cheat Engine's resident size once a second in rss.tsv and wait for it to exit")
    args = parser.parse_args(argv)
    if args.timeout is None:
        args.timeout = 300.0 if args.sample_rss else 60.0
    if not 10 <= args.timeout <= 300:
        parser.error("--timeout must be between 10 and 300 seconds")
    if bool(args.appid) == bool(args.tutorial):
        parser.error("give either --appid with --target, or --tutorial with --proton")
    if args.appid and not args.target:
        parser.error("--appid needs --target")
    if args.tutorial and not args.proton:
        parser.error("--tutorial needs --proton")
    try:
        host_platform.require("The Cheat Engine Lua probe")
    except host_platform.UnsupportedHost as exc:
        return host_platform.refuse(exc)

    started: list[subprocess.Popen] = []
    run = WORK_ROOT / time.strftime("run-%Y%m%dT%H%M%S")
    compat = None
    proton = None
    copy = None
    arrived = False
    try:
        probe = Path(args.lua).read_bytes()
        if not probe or len(probe) > MAX_PROBE_BYTES:
            raise Refused("the probe must be 1 byte to 256 KiB of Lua")
        authority = _authority()
        user_home = Path(str(authority["user_home"]))
        config = ConfigStore(Path(str(authority["settings_dir"])) / "config.json").load()
        if not config.imported_ce_executable:
            raise Refused("the plugin has no registered Cheat Engine executable")
        executable = Path(config.imported_ce_executable)
        copy = prepare_copy(executable.parent, _sha256(executable), probe)
        run.mkdir(parents=True, exist_ok=True)
        report = run / "report.txt"

        if args.appid:
            game = game_process(args.appid, args.target)
            compat = game["STEAM_COMPAT_DATA_PATH"]
            proton = proton_from_environment(game)
            display = game.get("DISPLAY") or resolve_game_mode_display(user_home)
            target = args.target
            steam_app_id = str(args.appid)
        else:
            proton = proton_by_name(user_home, args.proton)
            compat = str(run / "prefix")
            Path(compat).mkdir(parents=True, exist_ok=True)
            display = resolve_game_mode_display(user_home)
            target = TUTORIALS[args.tutorial]
            steam_app_id = "0"
        base = {
            "DISPLAY": display,
            "STEAM_COMPAT_CLIENT_INSTALL_PATH": str(user_home / ".local/share/Steam"),
            "STEAM_COMPAT_DATA_PATH": compat,
            "SteamAppId": steam_app_id,
            "SteamGameId": steam_app_id,
            "PROTON_LOG": "0",
        }
        if args.new_wow64:
            base["PROTON_USE_WOW64"] = "1"
        print(f"ce lua probe: {args.ce_exe} from {copy.relative_to(ROOT)} -> {target} under {proton.name}, prefix {compat}", file=sys.stderr)
        if args.tutorial:
            started.append(_start(proton, "run", copy / target, _child_environment(base), run / "target.log"))
            deadline = time.monotonic() + TARGET_START_SECONDS
            while not pids_by_program(f"{copy.name}/{target}", compat=compat) and time.monotonic() < deadline:
                time.sleep(1.0)
            if not pids_by_program(f"{copy.name}/{target}", compat=compat):
                print("ce lua probe: the tutorial never started", file=sys.stderr)
                return EXIT_NO_REPORT
            time.sleep(4.0)
        environ = _child_environment({
            **base, "CE_LUA_PROBE_TARGET": target, "CE_LUA_PROBE_OUT": wine_z_path(report),
            "CE_LUA_PROBE_ARG": args.probe_arg,
        })
        started.append(_start(proton, "runinprefix", copy / args.ce_exe, environ, run / "ce.log"))

        def ce_alive() -> bool:
            return bool(pids_by_program(f"{copy.name}/{args.ce_exe}", compat=compat)) or started[-1].poll() is None

        sampler = None
        if args.sample_rss:
            sampler = RssSampler(run / "rss.tsv", lambda: [pid for pid, _ in pids_by_program(f"{copy.name}/{args.ce_exe}", compat=compat)])
        arrived = wait_for_report(report, ce_alive, args.timeout, until_exit=args.sample_rss,
                                  each_second=sampler.sample if sampler else None)
        if sampler is not None:
            print(f"ce lua probe: {sampler.summary()}; samples in {run / 'rss.tsv'}", file=sys.stderr)
            marked = report.read_text(encoding="utf-8", errors="replace") if report.is_file() else ""
            for line in sampler.phases(marked):
                print(f"ce lua probe: phase {line}", file=sys.stderr)
    except Refused as exc:
        print(f"ce lua probe: refused: {exc}", file=sys.stderr)
        return EXIT_REFUSED
    except (OSError, ValueError, KeyError) as exc:
        print(f"ce lua probe: {type(exc).__name__}: {exc}", file=sys.stderr)
        return EXIT_NO_REPORT
    finally:
        if compat is not None and copy is not None:
            cleanup(copy, compat, args.ce_exe, args.tutorial, proton, started)
    text = report.read_text(encoding="utf-8", errors="replace") if report.is_file() else ""
    if args.sample_rss and text and not (arrived and finished_with_done(text)):
        # What was measured is kept and shown, but it is not a finished run:
        # Cheat Engine outlived the bound, or the probe stopped before its last
        # phase, with an error line of its own or without one.
        print(text[:MAX_REPORT_PRINT], end="")
        why = "Cheat Engine was still running at the bound" if not arrived else "the report has no closing `done`"
        print(f"\nce lua probe: INCOMPLETE, {why}; partial report {report}", file=sys.stderr)
        return EXIT_NO_REPORT
    if not arrived:
        print(f"ce lua probe: no report within {args.timeout:.0f} s; Cheat Engine's own output is in {run / 'ce.log'}", file=sys.stderr)
        return EXIT_NO_REPORT
    print(text[:MAX_REPORT_PRINT], end="")
    print(f"\nce lua probe: report {report}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
