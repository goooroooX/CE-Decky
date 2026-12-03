"""Breaking a guarded line on purpose, judging the test, and always putting it back."""
from __future__ import annotations

import os
import signal
from pathlib import Path

import pytest

from scripts import qa_mutation_check as mutation

KILLED = "  FAILED     backend-explicit (0.4s, 1 case) - exit 1\n  result: 3 passed, 1 failed, 0 incomplete; exit 1\n"
SURVIVED = "  PASSED     backend-explicit (0.4s, 1 case)\n  result: 4 passed, 0 failed, 0 incomplete; exit 0\n"
INCOMPLETE = "  INCOMPLETE frontend-explicit (0.0s) - node missing\n  result: 3 passed, 0 failed, 1 incomplete; exit 1\n"
RULES_FAILED = "  FAILED     repository (1.0s) - exit 1\n  SKIPPED    backend-explicit (0.0s)\n"


def _source(tmp_path: Path, text: str = "keep = 1\nguard = check()\n") -> Path:
    path = tmp_path / "module.py"
    path.write_text(text, encoding="utf-8")
    os.chmod(path, 0o640)
    return path


def test_the_test_runs_against_the_broken_file_and_the_file_comes_back(tmp_path: Path):
    path = _source(tmp_path)
    seen: list[str] = []

    def runner(command):
        seen.append(path.read_text(encoding="utf-8"))
        return 1, KILLED

    answer, _ = mutation.run_mutation(path, "guard = check()", "guard = True", ["qa"], runner)
    assert answer == mutation.EXIT_KILLED
    assert seen == ["keep = 1\nguard = True\n"]
    assert path.read_text(encoding="utf-8") == "keep = 1\nguard = check()\n"
    assert path.stat().st_mode & 0o777 == 0o640


@pytest.mark.parametrize(
    ("returncode", "output", "expected"),
    [
        (1, KILLED, mutation.EXIT_KILLED),
        (0, SURVIVED, mutation.EXIT_SURVIVED),
        # Nothing judged the mutant: a dependency was missing, or the rules
        # ahead of the test refused the tree and the test never ran.
        (1, INCOMPLETE, mutation.EXIT_NO_VERDICT),
        (1, RULES_FAILED, mutation.EXIT_NO_VERDICT),
    ],
)
def test_the_verdict_is_read_from_the_test_stage_only(tmp_path: Path, returncode: int, output: str, expected: int):
    path = _source(tmp_path)
    answer, _ = mutation.run_mutation(path, "check()", "True", ["qa"], lambda command: (returncode, output))
    assert answer == expected
    assert "check()" in path.read_text(encoding="utf-8")


@pytest.mark.parametrize("raised", [KeyboardInterrupt(), RuntimeError("runner broke")])
def test_the_file_comes_back_when_the_run_is_interrupted(tmp_path: Path, raised: BaseException):
    path = _source(tmp_path)

    def runner(command):
        raise raised

    with pytest.raises(type(raised)):
        mutation.run_mutation(path, "check()", "True", ["qa"], runner)
    assert path.read_text(encoding="utf-8") == "keep = 1\nguard = check()\n"


def test_a_terminate_signal_restores_the_file_before_exiting(tmp_path: Path):
    path = _source(tmp_path)

    def runner(command):
        os.kill(os.getpid(), signal.SIGTERM)
        return 0, SURVIVED

    with pytest.raises(SystemExit) as exited:
        mutation.run_mutation(path, "check()", "True", ["qa"], runner)
    assert exited.value.code == 128 + signal.SIGTERM
    assert path.read_text(encoding="utf-8") == "keep = 1\nguard = check()\n"
    # The handler that was there before is there again.
    assert signal.getsignal(signal.SIGTERM) is signal.SIG_DFL


@pytest.mark.parametrize(
    ("replace", "replacement", "reason"),
    [
        ("absent()", "True", "occurs 0 times"),
        ("e", "E", "occurs"),
        ("", "x", "empty"),
        ("check()", "check()", "same text"),
    ],
)
def test_a_mutation_that_does_not_name_exactly_one_place_writes_nothing(tmp_path: Path, replace: str, replacement: str, reason: str):
    path = _source(tmp_path)
    before = path.read_bytes()
    with pytest.raises(mutation.Refused, match=reason):
        mutation.run_mutation(path, replace, replacement, ["qa"], lambda command: pytest.fail("ran"))
    assert path.read_bytes() == before


def test_only_tracked_source_inside_the_repository_is_touched(tmp_path: Path):
    with pytest.raises(mutation.Refused, match="not inside this repository"):
        mutation.target_file(str(tmp_path / "elsewhere.py"))
    with pytest.raises(mutation.Refused, match="not source this repository tracks"):
        mutation.target_file("build/anything.py")
    with pytest.raises(mutation.Refused, match="not a regular file"):
        mutation.target_file("scripts")
    assert mutation.target_file("scripts/qa_mutation_check.py") == mutation.ROOT / "scripts" / "qa_mutation_check.py"


def test_the_command_runs_the_named_selection_through_qa(monkeypatch, tmp_path: Path, capsys):
    seen: list[list[str]] = []

    def fake(path, replace, replacement, command, runner=None):
        seen.append(command)
        return mutation.EXIT_KILLED, KILLED

    monkeypatch.setattr(mutation, "run_mutation", fake)
    code = mutation.main([
        "--file", "scripts/qa_mutation_check.py", "--replace", "a", "--with", "b",
        "--pytest", "tests/test_x.py", "--name", "case",
    ])
    assert code == mutation.EXIT_KILLED
    assert seen[0][1:] == [str(mutation.ROOT / "scripts" / "qa.py"), "--pytest", "tests/test_x.py", "--name", "case"]
    assert "killed" in capsys.readouterr().out
