"""Running Cheat Engine directly with a probe: the copy, the target and the cleanup."""
from __future__ import annotations

from pathlib import Path

import pytest

from scripts import target_ce_lua_probe as probe


def _process(proc: Path, pid: int, argv0: str, environ: dict[str, str], rest: tuple[str, ...] = ()) -> None:
    root = proc / str(pid)
    root.mkdir(parents=True)
    (root / "cmdline").write_bytes("\0".join((argv0, *rest)).encode() + b"\0")
    (root / "environ").write_bytes(b"\0".join(f"{key}={value}".encode() for key, value in environ.items()) + b"\0")


def _cheat_engine(tmp_path: Path) -> Path:
    source = tmp_path / "installation"
    (source / "autorun").mkdir(parents=True)
    (source / "main.lua").write_text("-- Cheat Engine's own main\n", encoding="utf-8")
    (source / "autorun" / "versioncheck.lua").write_text("-- modal\n", encoding="utf-8")
    (source / "autorun" / "other.lua").write_text("-- kept\n", encoding="utf-8")
    (source / "cheatengine-x86_64.exe").write_bytes(b"MZ")
    return source


def test_the_copy_loads_the_probe_first_and_leaves_the_installation_alone(tmp_path: Path):
    source = _cheat_engine(tmp_path)
    before = {path.relative_to(source): path.read_bytes() for path in source.rglob("*") if path.is_file()}
    copy = probe.prepare_copy(source, "a" * 64, b"-- probe one\n", tmp_path / "work")
    assert (copy / "main.lua").read_text(encoding="utf-8") == probe.BOOTSTRAP
    assert (copy / probe.SOURCE_MAIN_NAME).read_text(encoding="utf-8") == "-- Cheat Engine's own main\n"
    assert (copy / probe.PROBE_NAME).read_bytes() == b"-- probe one\n"
    assert not (copy / "autorun" / "versioncheck.lua").exists()
    assert (copy / "autorun" / "other.lua").exists()
    # Made once per executable: a second probe replaces the probe and nothing else.
    (copy / "autorun" / "other.lua").write_text("-- touched\n", encoding="utf-8")
    again = probe.prepare_copy(source, "a" * 64, b"-- probe two\n", tmp_path / "work")
    assert again == copy
    assert (copy / probe.PROBE_NAME).read_bytes() == b"-- probe two\n"
    assert (copy / "autorun" / "other.lua").read_text(encoding="utf-8") == "-- touched\n"
    assert {path.relative_to(source): path.read_bytes() for path in source.rglob("*") if path.is_file()} == before


def test_a_cheat_engine_without_its_main_script_is_refused(tmp_path: Path):
    source = _cheat_engine(tmp_path)
    (source / "main.lua").unlink()
    with pytest.raises(probe.Refused, match="no main.lua"):
        probe.prepare_copy(source, "b" * 64, b"--\n", tmp_path / "work")


def test_a_shell_whose_command_line_names_the_program_is_never_chosen(tmp_path: Path):
    proc = tmp_path / "proc"
    environ = {"STEAM_COMPAT_DATA_PATH": "/c/42", "SteamAppId": "42"}
    _process(proc, 10, "/bin/bash", environ, ("-c", "kill $(pgrep -f game.exe)"))
    _process(proc, 11, "Z:\\games\\game.exe", environ)
    _process(proc, 12, "Z:\\games\\game.exe", {"STEAM_COMPAT_DATA_PATH": "/c/other"})
    assert [pid for pid, _ in probe.pids_by_program("/game.exe", proc)] == [11, 12]
    assert [pid for pid, _ in probe.pids_by_program("/game.exe", proc, compat="/c/42")] == [11]


def test_the_game_is_the_process_that_declares_its_appid(tmp_path: Path):
    proc = tmp_path / "proc"
    _process(proc, 20, "Z:\\other\\game.exe", {"STEAM_COMPAT_DATA_PATH": "/c/7", "SteamAppId": "7"})
    _process(proc, 21, "Z:\\mine\\game.exe", {"STEAM_COMPAT_DATA_PATH": "/c/42", "SteamGameId": "42", "DISPLAY": ":1"})
    assert probe.game_process(42, "game.exe", proc)["DISPLAY"] == ":1"
    with pytest.raises(probe.Refused, match="no running game.exe declares AppID 9"):
        probe.game_process(9, "game.exe", proc)
    _process(proc, 22, "Z:\\copy\\game.exe", {"STEAM_COMPAT_DATA_PATH": "/c/elsewhere", "SteamAppId": "42"})
    with pytest.raises(probe.Refused, match="more than one prefix"):
        probe.game_process(42, "game.exe", proc)


def test_the_proton_is_the_tool_the_game_runs_under(tmp_path: Path):
    runtime, tool = tmp_path / "runtime", tmp_path / "Proton 11.0"
    runtime.mkdir()
    tool.mkdir()
    (tool / "proton").write_text("#!/usr/bin/env python3\n", encoding="utf-8")
    assert probe.proton_from_environment({"STEAM_COMPAT_TOOL_PATHS": f"{runtime}:{tool}"}) == tool
    with pytest.raises(probe.Refused, match="names no Proton"):
        probe.proton_from_environment({"STEAM_COMPAT_TOOL_PATHS": str(runtime)})


class Clock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


def test_a_report_is_taken_once_it_stops_growing_and_not_waited_for_after_its_writer_is_gone(tmp_path: Path):
    report = tmp_path / "report.txt"
    clock = Clock()
    writes = iter(["a\n", "a\nb\n", "a\nb\n"])

    def sleep(seconds: float) -> None:
        clock.sleep(seconds)
        report.write_text(next(writes, "a\nb\n"), encoding="utf-8")

    assert probe.wait_for_report(report, lambda: True, 30, clock, sleep) is True
    assert clock.now <= 4.0

    missing, clock = tmp_path / "never.txt", Clock()
    assert probe.wait_for_report(missing, lambda: False, 30, clock, clock.sleep) is False
    assert clock.now == 0.0
    assert probe.wait_for_report(missing, lambda: True, 30, clock, clock.sleep) is False
    assert clock.now >= 30.0


def test_cleanup_ends_only_this_copys_programs_in_this_prefix(tmp_path: Path):
    proc = tmp_path / "proc"
    copy = tmp_path / "work" / "ce-0123456789abcdef"
    mine = {"STEAM_COMPAT_DATA_PATH": "/run/prefix"}
    _process(proc, 30, f"Z:\\work\\{copy.name}\\cheatengine-x86_64.exe", mine)
    _process(proc, 31, f"Z:\\work\\{copy.name}\\gtutorial-i386.exe", mine)
    # The plugin's own Cheat Engine, the game, and a copy in another prefix.
    _process(proc, 32, "Z:\\runtime\\cheatengine-x86_64.exe", mine)
    _process(proc, 33, "Z:\\games\\game.exe", mine)
    _process(proc, 34, f"Z:\\work\\{copy.name}\\cheatengine-x86_64.exe", {"STEAM_COMPAT_DATA_PATH": "/other"})
    ended: list[int] = []
    asked: list[dict[str, str]] = []

    def end(pids):
        ended.extend(pids)
        return list(pids)

    def run(command, env, **kwargs):
        asked.append({"command": command[-1], "prefix": env["WINEPREFIX"]})

    probe.cleanup(copy, "/run/prefix", "cheatengine-x86_64.exe", "i386", tmp_path / "Proton", [],
                  proc_root=proc, end=end, run=run, sleep=lambda seconds: None)
    assert ended == [30, 31]
    assert asked == [{"command": "-k", "prefix": "/run/prefix/pfx"}]

    ended.clear()
    asked.clear()
    probe.cleanup(copy, "/run/prefix", "cheatengine-x86_64.exe", None, tmp_path / "Proton", [],
                  proc_root=proc, end=end, run=run, sleep=lambda seconds: None)
    # A running game's prefix is the game's: its wineserver is never told to stop.
    assert ended == [30] and asked == []


def test_a_scratch_prefix_is_deleted_and_nothing_outside_the_work_root_ever_is(tmp_path: Path):
    work = tmp_path / "work"
    scratch = work / "run-1" / "prefix"
    (scratch / "pfx").mkdir(parents=True)
    (work / "run-1" / "report.txt").write_text("kept\n", encoding="utf-8")
    outside = tmp_path / "games" / "prefix"
    (outside / "pfx").mkdir(parents=True)
    quiet = {"proc_root": tmp_path / "empty", "end": lambda pids: [], "run": lambda *a, **k: None,
             "sleep": lambda seconds: None, "work_root": work}
    (tmp_path / "empty").mkdir()
    probe.cleanup(work / "ce-x", str(scratch), "cheatengine-x86_64.exe", "i386", tmp_path / "Proton", [], **quiet)
    assert not scratch.exists()
    assert (work / "run-1" / "report.txt").read_text(encoding="utf-8") == "kept\n"
    probe.cleanup(work / "ce-x", str(outside), "cheatengine-x86_64.exe", "i386", tmp_path / "Proton", [], **quiet)
    assert outside.exists()


def test_it_refuses_a_host_that_is_not_the_device(monkeypatch, capsys):
    def unsupported(*args, **kwargs):
        raise probe.host_platform.UnsupportedHost("not this machine")

    monkeypatch.setattr(probe.host_platform, "require", unsupported)
    code = probe.main(["--lua", "scripts/ce_lua_probes/modules.lua", "--tutorial", "i386", "--proton", "Proton 11.0"])
    assert code == probe.host_platform.EXIT_UNSUPPORTED_HOST
    assert "not this machine" in capsys.readouterr().err


def test_a_probe_that_measures_memory_waits_for_cheat_engine_to_leave_and_samples_every_second(tmp_path: Path):
    """A memory probe pauses between writes, so a report that stopped growing is not a finished one.

    Waiting for that ended Cheat Engine in the middle of a phase. Inside Wine
    `/proc/self` is wineserver, so the size is read from outside, here.
    """
    proc = tmp_path / "proc"
    (proc / "77").mkdir(parents=True)
    (proc / "77" / "status").write_text("Name:\tcheatengine\nVmRSS:\t  204800 kB\nVmSwap:\t    1024 kB\n", encoding="ascii")
    (proc / "78").mkdir()
    (proc / "78" / "status").write_text("Name:\tzombie\nState:\tZ\n", encoding="ascii")
    assert probe.resident_kib(77, proc) == (204800, 1024)
    assert probe.resident_kib(78, proc) is None
    assert probe.resident_kib(79, proc) is None

    clock = Clock()
    sampler = probe.RssSampler(tmp_path / "rss.tsv", lambda: [77, 79], proc_root=proc, clock=clock)
    report = tmp_path / "report.txt"
    report.write_text("phase\tidle\n", encoding="utf-8")
    alive = iter([True] * 5 + [False])

    arrived = probe.wait_for_report(
        report, lambda: next(alive), 60, clock, clock.sleep, until_exit=True, each_second=sampler.sample,
    )

    # The report stopped growing at once, and the wait went on until the exit.
    assert arrived is True
    assert 5.0 <= clock.now < 10.0
    rows = (tmp_path / "rss.tsv").read_text(encoding="utf-8").splitlines()
    assert rows[0] == "epoch\tpid\tvmrss_kib\tvmswap_kib"
    assert len(rows) == 1 + 6 and all(row.split("\t")[1:] == ["77", "204800", "1024"] for row in rows[1:])
    assert sampler.summary() == "resident size 6 samples: first 204800 KiB, peak 204800 KiB, last 204800 KiB"


def test_a_probe_that_marks_its_phases_gets_each_phases_growth(tmp_path: Path):
    """Read against `rss.tsv` by hand, every phase cost a script of its own."""
    sizes = {100: 120 * 1024, 101: 120 * 1024, 220: 245 * 1024, 230: 245 * 1024}
    rows = iter(sorted(sizes.items()))
    clock_values = iter(sorted(sizes))
    proc = tmp_path / "proc"
    (proc / "77").mkdir(parents=True)

    sampler = probe.RssSampler(tmp_path / "rss.tsv", lambda: [77], proc_root=proc, clock=lambda: next(clock_values))
    for _at, kib in rows:
        (proc / "77" / "status").write_text(f"VmRSS:\t{kib} kB\n", encoding="ascii")
        sampler.sample()

    report = "\n".join([
        "columns\tevent\tphase\tepoch\toperations\telapsed_ms",
        "phase\tidle\t100\t0\t0",
        "end\tidle\t101\t0\t1000",
        "phase\tmemscan\t101\t0\t0",
        "end\tmemscan\t220\t5000\t119000",
        # No sample within two seconds of its end: nothing is said about it.
        "phase\treopen\t220\t0\t0",
        "end\treopen\t260\t40\t40000",
    ])

    assert sampler.phases(report) == [
        "idle: 1 s, 0 operations, 120.0 -> 120.0 MiB (+0.0 MiB, no operations)",
        "memscan: 119 s, 5000 operations, 120.0 -> 245.0 MiB (+125.0 MiB, +25.6 KiB per operation)",
    ]


def test_a_memory_run_cut_short_is_not_a_finished_one(tmp_path: Path):
    """A run the bound ended, or a probe that stopped early, printed as a success.

    The bound used to be a minute while the probe's own phases take three, so a
    default run was ended in its third phase and reported as complete.
    """
    report = tmp_path / "report.txt"
    report.write_text("phase\tidle\t1\t0\t0\n", encoding="utf-8")
    clock = Clock()
    # Cheat Engine never leaves inside the bound.
    assert probe.wait_for_report(report, lambda: True, 20, clock, clock.sleep, until_exit=True) is False
    assert clock.now >= 20.0

    assert probe.finished_with_done("phase\tidle\t1\nend\tidle\t2\t0\ndone\n") is True
    assert probe.finished_with_done("phase\tidle\t1\nerror\t2\tboom\n") is False
    assert probe.finished_with_done("") is False
