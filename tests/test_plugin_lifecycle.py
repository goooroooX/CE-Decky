import asyncio
import importlib
import logging
import sys
import threading
import types
from pathlib import Path

import pytest

from ce_decky import __version__


def _plugin_module(monkeypatch):
    fake_decky = types.ModuleType("decky")
    fake_decky.logger = logging.getLogger("fake-decky")
    monkeypatch.setitem(sys.modules, "decky", fake_decky)
    sys.modules.pop("ce_decky.plugin", None)
    return importlib.import_module("ce_decky.plugin")


def test_each_entry_point_works_called_on_a_loop_of_its_own(monkeypatch, tmp_path: Path, caplog):
    """Load, read and unload, each on a loop that is closed before the next.

    Deliberately not the host's shape, and the name says so. Decky runs one
    event loop per plugin process and keeps it for the life of that process:
    `_main`, every RPC and `_unload` are tasks on that one loop, and
    `docs/FIELD_NOTES.md` carries the upstream source and the device reading
    that establish it. An earlier version of this test claimed to be the Decky
    contract, and a static review then read that claim and reported two defects
    that the real host does not have.

    What it is for is the weaker property it actually proves: no entry point
    depends on state the previous one left on a live loop, which is what lets a
    developer helper or a probe call one of them on its own.
    """
    module = _plugin_module(monkeypatch)

    env = {
        "DECKY_USER_HOME": str(tmp_path / "home"),
        "DECKY_PLUGIN_SETTINGS_DIR": str(tmp_path / "decky" / "settings"),
        "DECKY_PLUGIN_RUNTIME_DIR": str(tmp_path / "decky" / "runtime"),
        "DECKY_PLUGIN_LOG_DIR": str(tmp_path / "decky" / "logs"),
        "DECKY_PLUGIN_DIR": str(tmp_path / "plugin"),
        "DECKY_PLUGIN_LOG": str(tmp_path / "decky" / "logs" / "test.log"),
    }
    for key, value in env.items():
        monkeypatch.setenv(key, value)

    plugin = module.Plugin()
    with caplog.at_level(logging.INFO, logger="fake-decky"):
        asyncio.run(plugin._main())
    startup = next(record.message for record in caplog.records if "event=backend.initialize_started" in record.message)
    assert "python=" in startup and "decky=" in startup and "pathlib_types_fallback=" in startup
    status = asyncio.run(plugin.get_status())
    assert status["version"] == __version__
    assert status["features"]["launch_integration"] is True
    assert Path(status["managed_root"]).is_dir()
    asyncio.run(plugin._unload())
    asyncio.run(plugin._uninstall())
    assert plugin.operations.closing


def test_unload_drains_blocking_mutation_before_service_close(monkeypatch):
    module = _plugin_module(monkeypatch)
    plugin = module.Plugin()
    events: list[str] = []
    started = threading.Event()
    release = threading.Event()

    class Service:
        async def close(self):
            events.append("service-close")

    plugin.service = Service()  # type: ignore[assignment]

    def mutation():
        events.append("worker-start")
        started.set()
        assert release.wait(2)
        events.append("worker-end")

    async def scenario():
        worker = asyncio.create_task(plugin.operations.run_blocking(mutation))
        assert await asyncio.to_thread(started.wait, 1)
        unloading = asyncio.create_task(plugin._unload())
        await asyncio.sleep(0)
        assert "service-close" not in events
        release.set()
        await worker
        await unloading

    asyncio.run(scenario())
    assert events == ["worker-start", "worker-end", "service-close"]


def test_unload_closes_the_service_even_when_the_operation_drain_is_cancelled(monkeypatch):
    module = _plugin_module(monkeypatch)
    plugin = module.Plugin()
    events: list[str] = []

    class Service:
        async def close(self):
            events.append("service-close")

    plugin.service = Service()  # type: ignore[assignment]

    async def cancelled_close():
        events.append("operations-close")
        raise asyncio.CancelledError

    monkeypatch.setattr(plugin.operations, "close", cancelled_close)

    async def scenario():
        with pytest.raises(asyncio.CancelledError):
            await plugin._unload()

    asyncio.run(scenario())
    # Closing the service is what retires owned Cheat Engine processes, staged
    # files and network sessions; a cancelled drain must not skip it.
    assert events == ["operations-close", "service-close"]


def test_unload_does_what_it_must_before_its_first_await(monkeypatch):
    """The first `await` of an unload may never come back on this host.

    `docs/FIELD_NOTES.md` records the mechanism: Decky's stop signals the plugin
    and closes its socket, both ends of that socket then read at EOF in a loop
    that never suspends, the event loop is starved and SIGKILL arrives five
    seconds later. Everything after the first suspension point is therefore work
    that may simply not happen, so what must happen is done before it.
    """
    module = _plugin_module(monkeypatch)
    plugin = module.Plugin()
    order: list[str] = []
    starved = asyncio.Event()

    class Service:
        def begin_close(self) -> None:
            order.append("begin_close")

        async def close(self) -> None:  # pragma: no cover - never reached here
            order.append("service_close")

    async def never_returns() -> None:
        order.append("operations_close")
        await starved.wait()

    plugin.service = Service()  # type: ignore[assignment]
    monkeypatch.setattr(plugin.operations, "close", never_returns)

    # Every suspension point of the unload, including the one the loop probes
    # use, and not only the drains. A diagnostic that yields is still a yield,
    # and putting one in front of the prologue would give a starved loop the
    # chance to take everything behind it.
    real_sleep = asyncio.sleep

    async def recorded_sleep(delay, *args, **kwargs):
        order.append("await")
        return await real_sleep(delay, *args, **kwargs)

    monkeypatch.setattr(module.asyncio, "sleep", recorded_sleep)

    async def scenario() -> None:
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(plugin._unload(), 0.2)

    asyncio.run(scenario())

    # The prologue ran first, before anything suspended at all. What happens
    # after the suspension point is not asserted here: cancelling the wait is
    # only an approximation of a starved loop, and a real one would simply never
    # come back. The property is the order.
    assert order[0] == "begin_close"
    assert "await" in order and order.index("begin_close") < order.index("await")
    assert order.index("begin_close") < order.index("operations_close")


def test_load_arms_the_loader_watch_and_unload_leaves_it_running(monkeypatch, caplog):
    """An unload is not the end of this process, so it does not end the watch.

    Decky's stop leaves the process spinning at EOF until the loader sends
    SIGKILL five seconds later; a loader that dies inside those seconds sends
    nothing, and the watch is the only thing left that can end the orphan.
    """
    module = _plugin_module(monkeypatch)
    plugin = module.Plugin()
    created: list[object] = []

    class Watch:
        def __init__(self, on_lost):
            self.on_lost = on_lost
            self.stopped = False
            created.append(self)

        def arm(self):
            return {"armed": True, "parent_pid": 2256, "grandparent_pid": 1781}

        def stop(self):
            self.stopped = True

    monkeypatch.setattr(module, "LoaderWatch", Watch)
    with caplog.at_level(logging.INFO, logger="fake-decky"):
        plugin._arm_loader_watch()
    assert "event=backend.loader_watch_armed" in caplog.text and "grandparent_pid=1781" in caplog.text
    assert created and created[0].on_lost == plugin._leave_without_loader
    asyncio.run(plugin._unload())
    assert created[0].stopped is False


def _write_stat(root: Path, pid: int, *, ppid: int, start: int) -> None:
    # Only state (field 3), ppid (4) and starttime (22) are read.
    fields = ["S", str(ppid)] + ["0"] * 17 + [str(start)] + ["0"] * 10
    (root / str(pid)).mkdir(parents=True, exist_ok=True)
    (root / str(pid) / "stat").write_text(f"{pid} (proc) " + " ".join(fields) + "\n")


class _Ancestry:
    """The device's shape: plugin -> forkserver 2256 -> loader 1781 -> bootloader 1598."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.parent = 2256
        _write_stat(root, 2256, ppid=1781, start=691)
        _write_stat(root, 1781, ppid=1598, start=620)
        _write_stat(root, 1598, ppid=1, start=587)
        (root / "2256" / "cmdline").write_bytes(b"PluginLoader\x00-c\x00from multiprocessing.forkserver import main\x00")

    def getppid(self) -> int:
        return self.parent

    def forkserver_dies(self) -> None:
        # Reparented to init, while the loader recorded as the grandparent lives.
        self.parent = 1
        (self.root / "2256" / "stat").unlink()

    def loader_alone_dies(self) -> None:
        # An OOM kill of the loader: the forkserver stays, because this plugin
        # holds its "alive" pipe, so the parent does not change.
        (self.root / "1781" / "stat").unlink()

    def loader_dies(self) -> None:
        self.parent = 1
        for pid in ("2256", "1781", "1598"):
            (self.root / pid / "stat").unlink(missing_ok=True)


class _Service:
    def __init__(self) -> None:
        self.prologues = 0

    def begin_close(self) -> None:
        self.prologues += 1

    async def close(self) -> None:
        return None


def _watched_plugin(monkeypatch, tmp_path: Path):
    module = _plugin_module(monkeypatch)
    from ce_decky.loader_watch import LoaderWatch

    ancestry = _Ancestry(tmp_path)
    monkeypatch.setattr(
        module, "LoaderWatch",
        lambda on_lost: LoaderWatch(on_lost, getppid=ancestry.getppid, proc_root=tmp_path, poll_s=0.01),
    )
    exited = threading.Event()
    monkeypatch.setattr(module, "_exit_process", exited.set)
    plugin = module.Plugin()
    plugin.service = _Service()
    plugin._arm_loader_watch()
    assert plugin._loader_watch is not None
    return plugin, ancestry, exited


def test_a_loader_that_dies_while_the_unload_hangs_still_ends_the_backend(monkeypatch, tmp_path: Path):
    """The orphan this watch exists for, inside Decky's own stop.

    The unload is held at its first real suspension, which is where a starved
    loop leaves it, and the loader then dies before any SIGKILL could come.
    """
    plugin, ancestry, exited = _watched_plugin(monkeypatch, tmp_path)
    held = asyncio.Event()
    reached = asyncio.Event()

    async def hang() -> None:
        reached.set()
        await held.wait()

    plugin.operations.close = hang

    async def scenario() -> None:
        unload = asyncio.create_task(plugin._unload())
        await asyncio.wait_for(reached.wait(), 5)
        assert plugin.service.prologues == 1
        ancestry.loader_dies()
        assert await asyncio.to_thread(exited.wait, 5)
        unload.cancel()
        with pytest.raises(asyncio.CancelledError):
            await unload

    asyncio.run(scenario())
    # The prologue ran again on the watch thread, which is what it does for any
    # lost loader and costs nothing a second time.
    assert plugin.service.prologues == 2


def test_a_loader_killed_alone_while_the_unload_hangs_still_ends_the_backend(monkeypatch, tmp_path: Path):
    plugin, ancestry, exited = _watched_plugin(monkeypatch, tmp_path)
    held = asyncio.Event()
    reached = asyncio.Event()

    async def hang() -> None:
        reached.set()
        await held.wait()

    plugin.operations.close = hang

    async def scenario() -> None:
        unload = asyncio.create_task(plugin._unload())
        await asyncio.wait_for(reached.wait(), 5)
        ancestry.loader_alone_dies()
        assert ancestry.getppid() == 2256
        assert await asyncio.to_thread(exited.wait, 5)
        unload.cancel()
        with pytest.raises(asyncio.CancelledError):
            await unload

    asyncio.run(scenario())


def test_an_unload_under_a_living_loader_never_sets_the_watch_off(monkeypatch, tmp_path: Path):
    plugin, ancestry, exited = _watched_plugin(monkeypatch, tmp_path)
    asyncio.run(plugin._unload())
    # The forkserver ending alone while the loader lives is not the loader
    # going, before or after an unload.
    ancestry.forkserver_dies()
    assert not exited.wait(0.2)


def test_an_unarmed_watch_is_logged_with_its_reason_and_stops_nothing(monkeypatch, caplog):
    module = _plugin_module(monkeypatch)
    plugin = module.Plugin()

    class Watch:
        def __init__(self, on_lost):
            pass

        def arm(self):
            return {"armed": False, "reason": "grandparent_unreadable", "parent_pid": 2256}

    monkeypatch.setattr(module, "LoaderWatch", Watch)
    with caplog.at_level(logging.INFO, logger="fake-decky"):
        plugin._arm_loader_watch()
    assert "event=backend.loader_watch_unarmed" in caplog.text and "reason=grandparent_unreadable" in caplog.text
    assert plugin._loader_watch is None


def test_a_lost_loader_runs_the_unload_prologue_and_then_exits(monkeypatch, caplog):
    module = _plugin_module(monkeypatch)
    plugin = module.Plugin()
    order: list[str] = []

    class Service:
        def begin_close(self) -> None:
            order.append("begin_close")
            raise RuntimeError("a prologue that fails must not stop the exit")

    plugin.service = Service()  # type: ignore[assignment]
    monkeypatch.setattr(module, "_exit_process", lambda: order.append("exit"))
    with caplog.at_level(logging.INFO, logger="fake-decky"):
        plugin._leave_without_loader({"parent_pid": 2256, "grandparent_pid": 1781, "now_parent_pid": 1})
    assert order == ["begin_close", "exit"]
    lost = caplog.text.index("event=backend.loader_lost ")
    assert lost < caplog.text.index("event=backend.begin_close_failed") < caplog.text.index("event=backend.loader_lost_exiting")
