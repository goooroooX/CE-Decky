"""The timing helper reaches the same tools the gate reaches."""
from __future__ import annotations

import sys

from scripts import qa_durations


def test_the_component_timings_look_for_node_where_the_gate_does(monkeypatch, capsys):
    # A non-login shell has no `~/.local/bin` on PATH, which is where SteamOS
    # keeps Node: the gate adds it and this helper did not, so it reported Node
    # missing on a host whose gate had just run the component suite.
    order: list[str] = []
    # The module the helper itself imported, which is not `scripts.qa`.
    monkeypatch.setattr(qa_durations.qa, "_include_user_bin", lambda: order.append("path"))
    monkeypatch.setattr(qa_durations, "frontend_durations", lambda timeout: order.append("frontend") or {
        "suite": "frontend", "ok": True, "elapsed_seconds": 1.0, "slowest": [], "slowest_seconds": 0.0,
    })
    monkeypatch.setattr(qa_durations, "backend_durations", lambda top, timeout: order.append("backend") or {
        "suite": "backend", "ok": True, "elapsed_seconds": 1.0, "slowest": [], "slowest_seconds": 0.0,
    })
    monkeypatch.setattr(sys, "argv", ["qa_durations.py", "--frontend", "--json"])
    qa_durations.main()
    assert order == ["path", "frontend"]
