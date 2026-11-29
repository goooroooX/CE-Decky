"""Leave when Decky's loader is gone, rather than outlive it.

`docs/FIELD_NOTES.md` records what happens to this process when the loader that
started it dies: the unit runs with `KillMode=process`, so systemd ends the
loader alone and every plugin process is left running; the plugin end of the
loader's socket then reads at EOF in a loop that never suspends, and the
process grows until the kernel or earlyoom ends it. On the device that orphan
was one of the processes the machine had to kill to recover, and the restarted
loader had already started a second backend of this plugin beside it.

Nothing on the event loop can notice, because the loop is the thing that has
been taken away. A thread can: the spin is Python code, and the interpreter
switches threads on its own interval whatever the running one does, which
`tests/test_loader_watch.py` proves against a main thread that never yields.
It asks one question a second, whether this process still has the parent it
was started under, and only once that has changed does it read anything else.

The parent alone does not say whether the loader is gone. On the device the
plugin's parent is the `multiprocessing` forkserver, whose own parent is the
loader, and the forkserver can in principle be ended while the loader lives.
Leaving then would close the plugin's end of the socket under a loader that is
still reading it, which is the loader half of the same EOF defect. So the
grandparent recorded at start has to be gone as well, by the identity it had
then (pid and start time, so a reused pid is not taken for it). Under the
forkserver that is the loader itself; under `fork` or `spawn` the parent is the
loader and the grandparent is the PyInstaller bootloader that only waits for
it, so in both shapes the grandparent is gone exactly when the loader is.
A grandparent that is PID 1 counts as gone, because that is the case where the
parent was the only thing between this process and init.

Nor does the parent changing say it, under the forkserver. CPython hands every
process the forkserver starts the write end of the forkserver's "alive" pipe
(`Lib/multiprocessing/forkserver.py`, `_serve_one`), and the forkserver leaves
only once every write end is closed. So while this plugin lives, the forkserver
lives, and a loader killed on its own leaves this process's parent exactly
where it was. When the parent is a forkserver, which its command line says,
the grandparent going is therefore enough on its own. Under `fork` or `spawn`
both still have to change, as before: there the grandparent is the bootloader,
and it going alone while the loader lives is not the loader going. A parent
whose command line cannot be read is taken as not a forkserver, which is the
rule this had before, and the line that says the watch is armed names which.

Where the ancestry cannot be read at start, nothing is armed and the plugin
behaves as it did before this existed: a watch that cannot tell the two cases
apart is worse than none.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import os
import threading
from typing import Callable

# How often the thread asks. One `getppid` a second costs nothing, and the
# orphan this exists to end grows for as long as it is left running.
#
# Review note (2026-11-15, the maintainer's decision on a proposal raised after
# `scripts/target_loader_death_probe.py` measured the orphan growing by up to
# about 100 MiB in the time it took to leave): not polled faster. A loader
# dying is not the ordinary case, and a check that never finds anything in it
# is not made more often for the sake of the one that does.
POLL_S = 1.0

PROC_ROOT = Path("/proc")

# What CPython's forkserver is started with: `-c 'from multiprocessing.forkserver
# import main; main(...)'`, read on the device as `PluginLoader -B -S -I -c ...
# multiprocessing.forkserver ...`.
FORKSERVER_MARKER = b"multiprocessing.forkserver"
MAX_CMDLINE_BYTES = 64 * 1024


@dataclass(frozen=True)
class ProcessStat:
    """What `/proc/<pid>/stat` says about one process, for this purpose."""

    pid: int
    ppid: int
    state: str
    start_ticks: int


def read_stat(pid: int, proc_root: Path = PROC_ROOT) -> ProcessStat | None:
    """One process's parent, state and start time, or None when it is gone.

    `comm` is the second field and can hold spaces and parentheses (Decky names
    the loader `Decky Loader`), so the fields are counted from the last `)`.
    """
    try:
        text = (proc_root / str(pid) / "stat").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    return _parse_stat(pid, text)


def _parse_stat(pid: int, text: str) -> ProcessStat | None:
    end = text.rfind(")")
    if end < 0:
        return None
    rest = text[end + 1:].split()
    # rest[0] is field 3 (state), rest[1] field 4 (ppid), rest[19] field 22
    # (starttime, in clock ticks since boot).
    if len(rest) < 20:
        return None
    try:
        return ProcessStat(pid=pid, ppid=int(rest[1]), state=rest[0], start_ticks=int(rest[19]))
    except ValueError:
        return None


def is_gone(expected: ProcessStat, proc_root: Path = PROC_ROOT) -> bool:
    """Whether the process recorded as `expected` has provably gone.

    Stricter than `not is_alive`, because the watch acts on it: only a missing
    `stat`, another start time or a zombie is an answer. Any other failure to
    read raises, and the watch asks again a second later rather than leave a
    living loader over one unreadable file.
    """
    try:
        text = (proc_root / str(expected.pid) / "stat").read_text(encoding="utf-8", errors="replace")
    except (FileNotFoundError, ProcessLookupError):
        return True
    current = _parse_stat(expected.pid, text)
    if current is None:
        raise ValueError(f"unreadable stat for {expected.pid}")
    return current.start_ticks != expected.start_ticks or current.state in {"Z", "X", "x"}


def is_forkserver(pid: int, proc_root: Path = PROC_ROOT) -> bool | None:
    """Whether one process is CPython's forkserver, or None when that cannot be read."""
    try:
        with (proc_root / str(pid) / "cmdline").open("rb") as handle:
            command = handle.read(MAX_CMDLINE_BYTES)
    except OSError:
        return None
    return FORKSERVER_MARKER in command


def is_alive(expected: ProcessStat, proc_root: Path = PROC_ROOT) -> bool:
    """Whether the process recorded as `expected` still exists and still runs."""
    current = read_stat(expected.pid, proc_root)
    if current is None or current.start_ticks != expected.start_ticks:
        return False
    # A zombie has already exited; it is only waiting to be reaped.
    return current.state not in {"Z", "X", "x"}


class LoaderWatch:
    """A daemon thread that calls `on_lost` once, when the loader is gone."""

    def __init__(
        self,
        on_lost: Callable[[dict[str, object]], None],
        *,
        getppid: Callable[[], int] = os.getppid,
        proc_root: Path = PROC_ROOT,
        poll_s: float = POLL_S,
    ) -> None:
        self._on_lost = on_lost
        self._getppid = getppid
        self._proc_root = proc_root
        self._poll_s = poll_s
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._parent: int | None = None
        self._grandparent: ProcessStat | None = None
        self._forkserver = False

    def arm(self) -> dict[str, object]:
        """Record the ancestry and start watching it; say what was recorded.

        The returned fields are for the log line that says whether the watch is
        armed, and if not, why.
        """
        parent = self._getppid()
        if parent <= 1:
            return {"armed": False, "reason": "no_parent", "parent_pid": parent}
        parent_stat = read_stat(parent, self._proc_root)
        if parent_stat is None:
            return {"armed": False, "reason": "parent_unreadable", "parent_pid": parent}
        grandparent: ProcessStat | None = None
        if parent_stat.ppid > 1:
            grandparent = read_stat(parent_stat.ppid, self._proc_root)
            if grandparent is None:
                return {
                    "armed": False, "reason": "grandparent_unreadable",
                    "parent_pid": parent, "grandparent_pid": parent_stat.ppid,
                }
        forkserver = is_forkserver(parent, self._proc_root)
        self._parent = parent
        self._grandparent = grandparent
        self._forkserver = bool(forkserver)
        self._thread = threading.Thread(target=self._run, name="ce-decky-loader-watch", daemon=True)
        self._thread.start()
        return {
            "armed": True, "parent_pid": parent,
            "grandparent_pid": grandparent.pid if grandparent is not None else parent_stat.ppid,
            "parent_kind": "forkserver" if forkserver else ("direct" if forkserver is False else "unknown"),
        }

    def stop(self) -> None:
        """Stop watching. Safe to call from any thread, armed or not."""
        self._stop.set()

    def check(self) -> dict[str, object] | None:
        """One poll: what was observed when the loader is gone, else None."""
        if self._parent is None:
            return None
        current = self._getppid()
        # Under a forkserver this plugin keeps alive, an unchanged parent says
        # nothing, so the loader it was started under is read every time. One
        # small file a second; anywhere else the parent changing comes first.
        if current == self._parent and not (self._forkserver and self._grandparent is not None):
            return None
        if self._grandparent is not None and not is_gone(self._grandparent, self._proc_root):
            return None
        return {
            "parent_pid": self._parent,
            "grandparent_pid": self._grandparent.pid if self._grandparent is not None else None,
            "now_parent_pid": current,
        }

    def _run(self) -> None:
        while not self._stop.wait(self._poll_s):
            try:
                lost = self.check()
            except Exception:  # noqa: BLE001 - a failed read is asked again next second
                continue
            if lost is not None and not self._stop.is_set():
                self._on_lost(lost)
                return
