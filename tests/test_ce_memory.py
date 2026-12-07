"""What an owned Cheat Engine holds, what the machine has left, and when either is news."""
from __future__ import annotations

from pathlib import Path

from ce_decky import ce_memory
from ce_decky.ce_memory import MemoryTrack, process_memory, system_memory

GIB = 1024 * 1024


def _status(proc: Path, pid: int, rss: int | None, swap: int | None = None, threads: int = 1) -> None:
    directory = proc / str(pid)
    directory.mkdir(parents=True)
    lines = [f"Name:\tprocess-{pid}", "State:\tS (sleeping)"]
    if rss is not None:
        lines.append(f"VmRSS:\t{rss:>8} kB")
        # Split as the kernel splits it: most of it anonymous, a little shared.
        lines.append(f"RssAnon:\t{rss - rss // 4:>8} kB")
        lines.append(f"RssFile:\t{rss // 4 - rss // 16:>8} kB")
        lines.append(f"RssShmem:\t{rss // 16:>8} kB")
    if swap is not None:
        lines.append(f"VmSwap:\t{swap:>8} kB")
    lines.append(f"Threads:\t{threads}")
    (directory / "status").write_text("\n".join(lines) + "\n", encoding="ascii")


def _machine(proc: Path, *, total: int = 16 * GIB, available: int = 8 * GIB, pressure: bool = True) -> None:
    proc.mkdir(parents=True, exist_ok=True)
    (proc / "meminfo").write_text(
        f"MemTotal:       {total} kB\nMemFree:          1000 kB\nMemAvailable:   {available} kB\n"
        f"SwapTotal:       {8 * GIB} kB\nSwapFree:        {6 * GIB} kB\n",
        encoding="ascii",
    )
    (proc / "vmstat").write_text("nr_free_pages 12\noom_kill 3\nworkingset_refault_anon 0\n", encoding="ascii")
    if pressure:
        (proc / "pressure").mkdir(exist_ok=True)
        (proc / "pressure" / "memory").write_text(
            "some avg10=1.00 avg60=2.50 avg300=0.10 total=5\nfull avg10=0.00 avg60=0.75 avg300=0.00 total=1\n",
            encoding="ascii",
        )


def test_the_owned_processes_are_added_up_and_cheat_engine_is_the_largest(tmp_path: Path):
    proc = tmp_path / "proc"
    # The Proton script that started it, Cheat Engine itself, and a zombie
    # whose status has no memory lines left. A fourth PID has already gone.
    _status(proc, 10, 9000, threads=2)
    _status(proc, 11, 3 * GIB, swap=512 * 1024, threads=40)
    _status(proc, 12, None)

    measured = process_memory([10, 11, 12, 13], proc_root=proc)

    assert measured == {
        "rss_kib": 9000 + 3 * GIB,
        "swap_kib": 512 * 1024,
        "rss_anon_kib": (9000 - 9000 // 4) + (3 * GIB - 3 * GIB // 4),
        "rss_file_kib": (9000 // 4 - 9000 // 16) + (3 * GIB // 4 - 3 * GIB // 16),
        "rss_shmem_kib": 9000 // 16 + 3 * GIB // 16,
        "threads": 42,
        "largest_rss_kib": 3 * GIB,
        "processes": 2,
    }
    # The parts add up to the whole, as they do in the kernel's own figures.
    assert measured["rss_anon_kib"] + measured["rss_file_kib"] + measured["rss_shmem_kib"] == measured["rss_kib"]
    # A kernel that does not split the resident size leaves the parts out
    # rather than reporting a heap of zero.
    old = tmp_path / "old"
    (old / "20").mkdir(parents=True)
    (old / "20" / "status").write_text("Name:\tce\nVmRSS:\t  4096 kB\n", encoding="ascii")
    assert process_memory([20], proc_root=old) == {
        "rss_kib": 4096, "swap_kib": 0, "largest_rss_kib": 4096, "processes": 1,
    }
    # Nothing readable is nothing measured, never a launch of size zero.
    assert process_memory([12, 13], proc_root=proc) is None


def test_the_machine_reading_takes_what_the_kernel_offers_and_skips_what_it_does_not(tmp_path: Path):
    proc = tmp_path / "proc"
    _machine(proc)

    reading = system_memory(proc_root=proc)

    assert reading == {
        "mem_total_kib": 16 * GIB,
        "mem_available_kib": 8 * GIB,
        "swap_total_kib": 8 * GIB,
        "swap_free_kib": 6 * GIB,
        "kernel_oom_kills": 3,
        "pressure_some_avg60": 2.5,
        "pressure_full_avg60": 0.75,
    }
    assert ce_memory.available_percent(reading) == 50.0

    # A kernel without pressure accounting still reports what it has.
    bare = tmp_path / "bare"
    _machine(bare, pressure=False)
    assert "pressure_full_avg60" not in system_memory(proc_root=bare)
    assert system_memory(proc_root=tmp_path / "missing") == {}


def _process(rss: int) -> dict[str, int]:
    return {"rss_kib": rss, "swap_kib": 0, "largest_rss_kib": rss, "processes": 2}


def _system(available_percent: float) -> dict[str, object]:
    total = 16 * GIB
    return {"mem_total_kib": total, "mem_available_kib": int(total * available_percent / 100)}


def test_a_measurement_is_logged_when_it_is_news_and_not_every_half_minute():
    track = MemoryTrack()
    step = ce_memory.LOG_STEP_KIB

    assert track.observe(_process(300 * 1024), _system(60), 0.0) == "first"
    # Growing inside a step, with the machine comfortable, is not news.
    assert track.observe(_process(400 * 1024), _system(60), 30.0) is None
    # Crossing the next step is, and so is each one after it, once.
    assert track.observe(_process(step + 1), _system(60), 60.0) == "grew"
    assert track.observe(_process(step + 2), _system(60), 90.0) is None
    assert track.observe(_process(3 * step), _system(60), 120.0) == "grew"
    # A size that only went down never re-arms a step it already logged.
    assert track.observe(_process(step), _system(60), 150.0) is None
    # And a quiet session still leaves a line every interval.
    later = 120.0 + ce_memory.LOG_INTERVAL_SECONDS
    assert track.observe(_process(step), _system(60), later) == "interval"
    assert track.peak_rss_kib == 3 * step


def test_a_machine_running_low_is_logged_once_until_it_has_recovered():
    track = MemoryTrack()
    track.observe(_process(GIB), _system(60), 0.0)

    assert track.observe(_process(GIB), _system(5), 30.0) == "machine_low"
    assert track.observe(_process(GIB), _system(4), 60.0) is None
    # Back above the low line but not recovered: still the same episode.
    assert track.observe(_process(GIB), _system(15), 90.0) is None
    assert track.observe(_process(GIB), _system(8), 120.0) is None
    # Recovered, then low again: a new episode.
    assert track.observe(_process(GIB), _system(25), 150.0) is None
    assert track.observe(_process(GIB), _system(6), 180.0) == "machine_low"


def test_a_growth_rate_is_only_stated_over_a_window_long_enough_to_mean_one():
    track = MemoryTrack()
    track.observe(_process(GIB), _system(60), 0.0)
    track.observe(_process(GIB + 512 * 1024), _system(60), ce_memory.MIN_RATE_SECONDS - 1)
    assert track.growth_mib_per_hour() is None

    track.observe(_process(2 * GIB), _system(60), 1800.0)
    # 1 GiB over half an hour.
    assert track.growth_mib_per_hour() == 2048.0
    public = track.public()
    assert public is not None
    assert public["first_rss_kib"] == GIB and public["peak_rss_kib"] == 2 * GIB and public["samples"] == 3


def test_log_fields_are_the_last_measurement_and_exit_fields_only_the_exit_reading():
    """An exit reading that lacks a field must not borrow the last measurement's.

    It used to be laid over the last measurement, so a field the exit reading
    could not get was reported from up to half a minute before the exit, as if
    it were the machine at the exit.
    """
    track = MemoryTrack()
    track.observe(_process(2 * GIB), {**_system(60), "kernel_oom_kills": 0}, 100.0)

    fields = track.log_fields(130.0)
    assert fields["rss_mib"] == 2048 and fields["ce_rss_mib"] == 2048 and fields["peak_rss_mib"] == 2048
    assert fields["mem_available_percent"] == 60.0 and fields["last_sample_age_s"] == 30

    assert ce_memory.exit_fields({**_system(2), "kernel_oom_kills": 1}) == {
        "exit_mem_available_mib": int(16 * GIB * 0.02) // 1024,
        "exit_mem_available_percent": 2.0,
        "exit_swap_free_mib": None,
        "exit_pressure_full_avg60": None,
        "exit_kernel_oom_kills": 1,
    }
    assert set(ce_memory.exit_fields(None).values()) == {None}
    # A launch that was never measured says so rather than reporting zeroes.
    empty = MemoryTrack().log_fields(130.0)
    assert empty["rss_mib"] is None and empty["peak_rss_mib"] is None and empty["last_sample_age_s"] is None


# -- Telling the user Cheat Engine is using up the device ------------------

MIB = 1024
# A reported session, as its support bundle logged it: seconds after the first
# running measurement, Cheat Engine's resident MiB, the device's available MiB.
# The device held 14,798 MiB. Cheat Engine closed by itself 4,694 s in.
REPORTED_TOTAL_MIB = 14798
REPORTED_SESSION = [
    (0, 205, 9676), (91, 521, 9405), (273, 1099, 8767), (425, 1608, 8254), (577, 2069, 7768),
    (729, 2562, 7257), (881, 3106, 6765), (1064, 3602, 6346), (1246, 4174, 5748), (1398, 4672, 5250),
    (1519, 5127, 4753), (1671, 5634, 4214), (1853, 6227, 3611), (2005, 6665, 3163), (2188, 7183, 2542),
    (2340, 7728, 2024), (2491, 8277, 1626), (2552, 8483, 1478), (2643, 8747, 1243), (2826, 9251, 726),
]


def _replay(series, *, total_mib: int = REPORTED_TOTAL_MIB, swap_mib=lambda at: 0):
    track = MemoryTrack()
    said = []
    for at, rss_mib, available_mib in series:
        process = {"rss_kib": rss_mib * MIB, "swap_kib": swap_mib(at) * MIB, "largest_rss_kib": rss_mib * MIB, "processes": 3}
        system = {"mem_total_kib": total_mib * MIB, "mem_available_kib": available_mib * MIB}
        track.observe(process, system, float(at))
        reached = track.warning()
        if reached is not None:
            said.append((at, reached))
    return track, said


def test_the_reported_session_is_warned_an_hour_before_cheat_engine_closed():
    track, said = _replay(REPORTED_SESSION)
    assert [(at, item["level"]) for at, item in said] == [(729, "warning"), (2552, "critical")]
    warning = said[0][1]
    # What the dialog says: how big, how fast, how much is left, how long.
    assert warning["ce_mib"] == 2562 and warning["grown_mib"] == 2357
    assert 11000 < warning["rate_mib_per_hour"] < 12000
    assert warning["available_mib"] == 7257
    assert 30 <= warning["minutes_left"] <= 40
    assert [item["level"] for item in track.public()["warnings"]] == ["warning", "critical"]


def test_no_warning_before_cheat_engine_has_run_ten_minutes_since_it_settled():
    track, said = _replay(REPORTED_SESSION[:5])
    assert said == []


def test_a_game_filling_the_device_is_not_blamed_on_a_flat_cheat_engine():
    flat = [(at, 400, available) for at, _, available in REPORTED_SESSION]
    assert _replay(flat)[1] == []


def test_a_slow_leak_is_not_a_warning_while_the_device_is_comfortable():
    # Half a GiB an hour for four hours, with most of the device free.
    series = [(minute * 60, 300 + minute * 512 // 60, 11000) for minute in range(0, 241, 1)]
    assert _replay(series)[1] == []


def test_growth_pushed_into_swap_still_counts():
    """Short of memory, the kernel swaps Cheat Engine out and its resident size falls."""
    series = [(at, min(rss, 3000), available) for at, rss, available in REPORTED_SESSION]
    _, said = _replay(series, swap_mib=lambda at: max(0, dict((a, r) for a, r, _ in REPORTED_SESSION)[at] - 3000))
    assert [item["level"] for _, item in said] == ["warning", "critical"]


def test_critical_first_is_said_once_and_no_warning_follows_it():
    # Already short when the growth condition is first met.
    series = [(at, 205 + at * 3, 1000) for at in range(0, 1500, 30)]
    _, said = _replay(series, total_mib=16000)
    assert [item["level"] for _, item in said] == ["critical"]


def test_a_standing_warning_is_shown_with_the_latest_figures_not_the_ones_it_was_given_with():
    track, said = _replay(REPORTED_SESSION)
    warning = said[0][1]
    current = track.public()["current"]
    # The warning stays what it was for the record; what is shown is now.
    assert warning["ce_mib"] == 2562 and track.public()["warnings"][0]["ce_mib"] == 2562
    assert current["ce_mib"] == 9251 and current["available_mib"] == 726 and current["at"] == 2826.0
    assert current["rate_mib_per_hour"] > 0


def test_growth_that_stopped_says_so_in_the_current_figures():
    flat_after = REPORTED_SESSION[:8] + [(at, 3602, 6346) for at in range(1100, 1900, 30)]
    track, _ = _replay(flat_after)
    current = track.public()["current"]
    assert current["rate_mib_per_hour"] == 0 and current["minutes_left"] is None
