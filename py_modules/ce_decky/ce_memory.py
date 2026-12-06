"""What an owned Cheat Engine holds in memory, and what the machine has left.

A report of Cheat Engine growing to gigabytes over a long session and the
machine killing something arrived with a support bundle that could not answer
either half: nothing recorded Cheat Engine's size, and nothing recorded how much
memory the device had when Cheat Engine went away. This module is that record.

What it can read is bounded by who it runs as. The backend is spawned with
`setuid` to the host user and no supplementary groups, so the records that say
who the kernel or SteamOS's `earlyoom` killed are not visible to it: the
kernel's ring buffer is restricted, and the journal shows this process only what
its own user wrote. What it can read is the process itself, `/proc/meminfo`,
the kernel's own OOM-kill counter in `/proc/vmstat`, and memory pressure in
`/proc/pressure/memory`. Read together at the moment Cheat Engine leaves, they
say whether the machine was out of memory when it did, which is the question a
report of this shape turns on.

Everything here is a number. No path, command line or environment value is
recorded, because the support bundle is attached to public issues.
"""
from __future__ import annotations

from pathlib import Path
from typing import Iterable

from .atomic import read_proc_bytes


# How often a running Cheat Engine is measured. A table that leaks does so over
# minutes and hours, and each measurement walks the process table to find the
# owned processes, so this is slow on purpose.
SAMPLE_SECONDS = 30
# The first measurement, once the bridge has connected and Cheat Engine has
# finished loading the table, which is most of what it will ever hold if
# nothing grows.
FIRST_SAMPLE_SECONDS = 10
# A measurement is logged when it is the first, when Cheat Engine has crossed
# another step of this size, when the machine runs low, and otherwise this
# often, so a session of several hours leaves a curve of a few dozen lines.
LOG_STEP_KIB = 512 * 1024
LOG_INTERVAL_SECONDS = 15 * 60
# The machine is low on memory below this share of it available, which is well
# above where SteamOS's `earlyoom` acts (400 MiB) so the line comes first.
LOW_AVAILABLE_PERCENT = 10.0
# And no longer low once it is back above this, so a machine hovering at the
# edge logs the crossing once rather than every measurement.
RECOVERED_AVAILABLE_PERCENT = 20.0
# A growth rate is not stated over less than this, because the table loading
# and Cheat Engine's own start-up are most of the first minutes.
MIN_RATE_SECONDS = 10 * 60

_MAX_STATUS_BYTES = 16 * 1024
_MAX_MEMINFO_BYTES = 64 * 1024
_MAX_VMSTAT_BYTES = 64 * 1024
_MAX_PRESSURE_BYTES = 4 * 1024
_KIB_PER_MIB = 1024


def _read(path: Path, max_bytes: int) -> str | None:
    try:
        data = read_proc_bytes(path, max_bytes=max_bytes)
    except (OSError, ValueError):
        return None
    if data is None:
        return None
    return data.decode("ascii", "replace")


def _status_fields(text: str, names: Iterable[str]) -> dict[str, int]:
    """The leading number of each named `Name: value` line, in the unit it is written in."""
    wanted = set(names)
    fields: dict[str, int] = {}
    for line in text.splitlines():
        name, separator, value = line.partition(":")
        if not separator or name not in wanted:
            continue
        parts = value.split()
        if parts and parts[0].isdigit():
            fields[name] = int(parts[0])
    return fields


def process_memory(pids: Iterable[int], proc_root: Path = Path("/proc")) -> dict[str, int] | None:
    """Resident and swapped size of these processes together, in KiB.

    `largest_rss_kib` is the biggest single one, which for an owned launch is
    Cheat Engine itself rather than the Proton script that started it. The
    resident size is also split the way the kernel splits it, because which part
    grows is the first thing a growth says about itself: anonymous memory is
    what the processes allocated for themselves, file-backed is mapped files,
    and shared is memory shared with another process. `threads` counts them all,
    since a leaked thread holds memory the heap figure does not show. A part the
    kernel does not report is left out rather than counted as zero. None when
    not one of them could be read, which is a process that has already left.
    """
    totals = {"rss_kib": 0, "swap_kib": 0}
    largest = counted = 0
    for pid in pids:
        text = _read(proc_root / str(int(pid)) / "status", _MAX_STATUS_BYTES)
        if text is None:
            continue
        fields = _status_fields(text, ("VmRSS", "VmSwap", "RssAnon", "RssFile", "RssShmem", "Threads"))
        if "VmRSS" not in fields:
            # A zombie keeps its status file and loses its memory lines.
            continue
        counted += 1
        totals["rss_kib"] += fields["VmRSS"]
        totals["swap_kib"] += fields.get("VmSwap", 0)
        for source, key in (
            ("RssAnon", "rss_anon_kib"), ("RssFile", "rss_file_kib"),
            ("RssShmem", "rss_shmem_kib"), ("Threads", "threads"),
        ):
            if source in fields:
                totals[key] = totals.get(key, 0) + fields[source]
        largest = max(largest, fields["VmRSS"])
    if not counted:
        return None
    return {**totals, "largest_rss_kib": largest, "processes": counted}


def system_memory(proc_root: Path = Path("/proc")) -> dict[str, object]:
    """What the machine has left, and whether the kernel has had to kill.

    Each part is read on its own and a part that cannot be read is absent, so a
    kernel without pressure accounting still reports what it has.
    """
    result: dict[str, object] = {}
    meminfo = _read(proc_root / "meminfo", _MAX_MEMINFO_BYTES)
    if meminfo is not None:
        fields = _status_fields(meminfo, ("MemTotal", "MemAvailable", "SwapTotal", "SwapFree"))
        for source, key in (
            ("MemTotal", "mem_total_kib"),
            ("MemAvailable", "mem_available_kib"),
            ("SwapTotal", "swap_total_kib"),
            ("SwapFree", "swap_free_kib"),
        ):
            if source in fields:
                result[key] = fields[source]
    vmstat = _read(proc_root / "vmstat", _MAX_VMSTAT_BYTES)
    if vmstat is not None:
        for line in vmstat.splitlines():
            name, _, value = line.partition(" ")
            if name == "oom_kill" and value.strip().isdigit():
                # Kills by the kernel since boot. SteamOS's `earlyoom` acts
                # before the kernel has to, and its kills are not counted here.
                result["kernel_oom_kills"] = int(value.strip())
                break
    pressure = _read(proc_root / "pressure" / "memory", _MAX_PRESSURE_BYTES)
    if pressure is not None:
        for line in pressure.splitlines():
            kind, _, rest = line.partition(" ")
            if kind not in ("some", "full"):
                continue
            for item in rest.split():
                name, _, value = item.partition("=")
                if name == "avg60":
                    try:
                        result[f"pressure_{kind}_avg60"] = float(value)
                    except ValueError:
                        pass
    return result


def available_percent(system: dict[str, object]) -> float | None:
    total = system.get("mem_total_kib")
    available = system.get("mem_available_kib")
    if not isinstance(total, int) or not isinstance(available, int) or total <= 0:
        return None
    return available * 100.0 / total


def _mib(value: object) -> int | None:
    return value // _KIB_PER_MIB if isinstance(value, int) else None


class MemoryTrack:
    """One owned launch's measurements, and when one of them is worth a line.

    A measurement belongs to a phase: `startup`, while Cheat Engine is loading
    and its bridge is not ready yet, or `running`, after. A table that is heavy
    to load and one that keeps growing are different reports, so the startup
    phase is summarised on its own and the growth rate is taken only from the
    running phase. `observe` keeps the peak and the latest measurement of
    either phase and says why this one should be logged, or None; `public` is
    what the launch supervisor publishes for it, which is how the support
    bundle gets it.
    """

    def __init__(self) -> None:
        self.first: dict[str, object] | None = None
        self.last_running: dict[str, object] | None = None
        self.peak_rss_kib = 0
        self.peak_at: float | None = None
        self.last: dict[str, object] | None = None
        self.last_phase: str | None = None
        self.samples = 0
        self.startup_samples = 0
        self.startup_first: dict[str, object] | None = None
        self.startup_peak_rss_kib = 0
        self._logged_step = 0
        self._logged_at: float | None = None
        self._low = False

    def observe(
        self, process: dict[str, int], system: dict[str, object], now: float, phase: str = "running",
    ) -> str | None:
        sample: dict[str, object] = {"at": now, **process, **system}
        self.samples += 1
        self.last, self.last_phase = sample, phase
        rss = process["rss_kib"]
        if phase == "startup":
            self.startup_samples += 1
            if self.startup_first is None:
                self.startup_first = sample
            self.startup_peak_rss_kib = max(self.startup_peak_rss_kib, rss)
        else:
            if self.first is None:
                self.first = sample
            self.last_running = sample
        if rss > self.peak_rss_kib:
            self.peak_rss_kib, self.peak_at = rss, now
        reason: str | None = None
        step = rss // LOG_STEP_KIB
        share = available_percent(system)
        if self._logged_at is None:
            reason = "first"
        elif phase == "running" and self.first is sample:
            # The first measurement once the bridge is ready, which is where
            # the size a table settles at is read from.
            reason = "ready"
        elif share is not None and share < LOW_AVAILABLE_PERCENT and not self._low:
            reason = "machine_low"
        elif step > self._logged_step:
            reason = "grew"
        elif now - self._logged_at >= LOG_INTERVAL_SECONDS:
            reason = "interval"
        if share is not None:
            if share < LOW_AVAILABLE_PERCENT:
                self._low = True
            elif share >= RECOVERED_AVAILABLE_PERCENT:
                self._low = False
        if reason is not None:
            self._logged_at = now
            self._logged_step = max(self._logged_step, step)
        return reason

    def growth_mib_per_hour(self) -> float | None:
        """Growth across the running phase only, so loading a table is not a leak."""
        if self.first is None or self.last_running is None:
            return None
        seconds = float(self.last_running["at"]) - float(self.first["at"])  # type: ignore[arg-type]
        if seconds < MIN_RATE_SECONDS:
            return None
        grown = int(self.last_running["rss_kib"]) - int(self.first["rss_kib"])  # type: ignore[call-overload]
        return round(grown / _KIB_PER_MIB * 3600.0 / seconds, 1)

    def startup(self) -> dict[str, object] | None:
        if self.startup_first is None:
            return None
        return {
            "samples": self.startup_samples,
            "first_rss_kib": self.startup_first["rss_kib"],
            "peak_rss_kib": self.startup_peak_rss_kib,
        }

    def public(self) -> dict[str, object] | None:
        if self.last is None:
            return None
        return {
            "samples": self.samples,
            "first_at": (self.first or {}).get("at"),
            "first_rss_kib": (self.first or {}).get("rss_kib"),
            "peak_rss_kib": self.peak_rss_kib,
            "peak_at": self.peak_at,
            "growth_mib_per_hour": self.growth_mib_per_hour(),
            "last_phase": self.last_phase,
            "startup": self.startup(),
            "last": dict(self.last),
        }

    def log_fields(self, now: float | None = None) -> dict[str, object]:
        """The last measurement as log fields, in MiB, and how old it is at `now`.

        Only ever what was measured: a launch that has ended adds its exit
        observation through `exit_fields`, beside these rather than over them,
        so a reading that failed at the exit is never filled in from one taken
        up to half a minute before it.
        """
        last = dict(self.last or {})
        share = available_percent(last)
        at = last.get("at")
        return {
            "rss_mib": _mib(last.get("rss_kib")),
            "ce_rss_mib": _mib(last.get("largest_rss_kib")),
            "swap_mib": _mib(last.get("swap_kib")),
            "anon_mib": _mib(last.get("rss_anon_kib")),
            "file_mib": _mib(last.get("rss_file_kib")),
            "shmem_mib": _mib(last.get("rss_shmem_kib")),
            "threads": last.get("threads"),
            "peak_rss_mib": _mib(self.peak_rss_kib) if self.last is not None else None,
            "first_rss_mib": _mib((self.first or {}).get("rss_kib")),
            "phase": self.last_phase,
            "startup_samples": self.startup_samples,
            "startup_peak_rss_mib": _mib(self.startup_peak_rss_kib) if self.startup_samples else None,
            "growth_mib_per_hour": self.growth_mib_per_hour(),
            "processes": last.get("processes"),
            "mem_available_mib": _mib(last.get("mem_available_kib")),
            "mem_available_percent": round(share, 1) if share is not None else None,
            "mem_total_mib": _mib(last.get("mem_total_kib")),
            "swap_free_mib": _mib(last.get("swap_free_kib")),
            "swap_total_mib": _mib(last.get("swap_total_kib")),
            "pressure_full_avg60": last.get("pressure_full_avg60"),
            "kernel_oom_kills": last.get("kernel_oom_kills"),
            "last_sample_age_s": (
                int(now - at) if now is not None and isinstance(at, (int, float)) and not isinstance(at, bool) else None
            ),
        }


def exit_fields(system: dict[str, object] | None) -> dict[str, object]:
    """The machine as it was read when a launch ended, as `exit_`-prefixed log fields.

    Each field is what that one reading returned, or None where the reading
    did not have it; nothing is carried over from an earlier measurement.
    """
    reading = system or {}
    share = available_percent(reading)
    return {
        "exit_mem_available_mib": _mib(reading.get("mem_available_kib")),
        "exit_mem_available_percent": round(share, 1) if share is not None else None,
        "exit_swap_free_mib": _mib(reading.get("swap_free_kib")),
        "exit_pressure_full_avg60": reading.get("pressure_full_avg60"),
        "exit_kernel_oom_kills": reading.get("kernel_oom_kills"),
    }
