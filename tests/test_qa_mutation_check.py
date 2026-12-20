"""Breaking a guarded line on purpose, judging the test, and always putting it back."""
from __future__ import annotations

import json
import os
import signal
from pathlib import Path

import pytest

from scripts import qa_mutation_check as mutation

KILLED = "  FAILED     backend-explicit (0.4s, 1 case) - exit 1\n  result: 3 passed, 1 failed, 0 incomplete; exit 1\n"
SURVIVED = "  PASSED     backend-explicit (0.4s, 1 case)\n  result: 4 passed, 0 failed, 0 incomplete; exit 0\n"
INCOMPLETE = "  INCOMPLETE frontend-explicit (0.0s) - node missing\n  result: 3 passed, 0 failed, 1 incomplete; exit 1\n"
RULES_FAILED = "  FAILED     repository (1.0s) - exit 1\n  SKIPPED    backend-explicit (0.0s)\n"


def _stage(key: str, status: str, reason: str | None = None, cases: int | None = None, failed: tuple[str, ...] = ()):
    stage: dict[str, object] = {"key": key, "status": status, "reason": reason}
    if cases is not None:
        stage["cases"] = cases
    if status != "passed":
        stage["failed_tests"] = list(failed)
    return {"stages": [{"key": "repository", "status": "passed", "reason": None}, stage]}


#: What `qa.py` wrote for each outcome, as its summary carries it.
SUMMARIES = {
    "killed": _stage("backend-explicit", "failed", "exit 1", 1, ("tests/test_x.py::test_guard",)),
    "killed-vitest": _stage("frontend-explicit", "failed", "exit 1", 1, ("tests/x.test.tsx > group > guards it",)),
    "killed-wsl": _stage("backend-linux-explicit", "failed", "exit 1", 1, ("tests/test_x.py::test_guard",)),
    "survived": _stage("backend-explicit", "passed", None, 1),
    "unmatched-name": _stage("backend-explicit", "failed", "--name and --exclude left no test to run, so nothing ran", 0),
    "collection-error": _stage("backend-explicit", "failed", "exit 2", 0, ("ERROR tests/test_x.py",)),
    "vitest-import-error": _stage("frontend-explicit", "failed", "exit 1", 0, ("tests/x.test.tsx",)),
    "timeout": _stage("backend-explicit", "failed", "timeout after 900s", None, ("tests/test_x.py::test_guard",)),
    "rules-failed": {"stages": [
        {"key": "repository", "status": "failed", "reason": "exit 1"},
        {"key": "backend-explicit", "status": "skipped", "reason": "repository failed"},
    ]},
}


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

    answer, _ = mutation.run_mutation(
        path, "guard = check()", "guard = True", ["qa"], runner, lambda output: SUMMARIES["killed"],
    )
    assert answer == mutation.EXIT_KILLED
    assert seen == ["keep = 1\nguard = True\n"]
    assert path.read_text(encoding="utf-8") == "keep = 1\nguard = check()\n"
    assert path.stat().st_mode & 0o777 == 0o640


@pytest.mark.parametrize(
    ("returncode", "output", "summary", "expected"),
    [
        (1, KILLED, "killed", mutation.EXIT_KILLED),
        (1, KILLED, "killed-vitest", mutation.EXIT_KILLED),
        (1, KILLED, "killed-wsl", mutation.EXIT_KILLED),
        (0, SURVIVED, "survived", mutation.EXIT_SURVIVED),
        # Nothing judged the mutant: a dependency was missing, or the rules
        # ahead of the test refused the tree and the test never ran.
        (1, INCOMPLETE, "survived", mutation.EXIT_NO_VERDICT),
        (1, RULES_FAILED, "rules-failed", mutation.EXIT_NO_VERDICT),
        # Each of these prints the test stage as FAILED without a case having
        # run and failed, which is not the test rejecting the mutant.
        (1, KILLED, "unmatched-name", mutation.EXIT_NO_VERDICT),
        (1, KILLED, "collection-error", mutation.EXIT_NO_VERDICT),
        (1, KILLED, "vitest-import-error", mutation.EXIT_NO_VERDICT),
        (1, KILLED, "timeout", mutation.EXIT_NO_VERDICT),
        # A summary that cannot be read says nothing either way.
        (1, KILLED, None, mutation.EXIT_NO_VERDICT),
        (0, SURVIVED, None, mutation.EXIT_NO_VERDICT),
    ],
)
def test_the_verdict_needs_a_test_case_that_ran(
    tmp_path: Path, returncode: int, output: str, summary: str | None, expected: int
):
    path = _source(tmp_path)
    reader = lambda text: None if summary is None else SUMMARIES[summary]  # noqa: E731
    answer, _ = mutation.run_mutation(path, "check()", "True", ["qa"], lambda command: (returncode, output), reader)
    assert answer == expected
    assert "check()" in path.read_text(encoding="utf-8")


def test_the_summary_is_the_one_the_run_names(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(mutation, "ROOT", tmp_path)
    (tmp_path / "build" / "qa" / "r1").mkdir(parents=True)
    (tmp_path / "build" / "qa" / "r1" / "qa-summary.json").write_text(json.dumps(SUMMARIES["killed"]), encoding="utf-8")
    assert mutation.read_summary(KILLED + "  summary: build/qa/r1/qa-summary.json\n") == SUMMARIES["killed"]
    assert mutation.read_summary(KILLED) is None
    assert mutation.read_summary("  summary: build/qa/missing/qa-summary.json\n") is None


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


def test_a_mutant_that_leaves_a_line_ending_in_whitespace_is_refused_before_it_runs(tmp_path: Path):
    # The run ends with `git diff --check`, which fails such a line before the
    # test judges anything: emptying a statement left its indentation behind,
    # and the selection ran in full for no verdict.
    path = tmp_path / "source.py"
    path.write_text("def f():\n    check()\n    return 1\nloose = 1   \n", encoding="utf-8")
    before = path.read_bytes()
    for replace, replacement in (("check()", ""), ("check()\n", "check()  \n"), ("    return 1", "    return 1\t")):
        with pytest.raises(mutation.Refused, match="line 2 ending in whitespace|line 3 ending in whitespace"):
            mutation.run_mutation(path, replace, replacement, ["qa"], lambda command: pytest.fail("ran"))
        assert path.read_bytes() == before
    # Whitespace on a line the mutation does not touch is not this mutant's.
    assert mutation.mutate(before, "check()", "pass  # removed") == before.replace(b"check()", b"pass  # removed")
    # And a mutation that removes whole lines leaves none behind.
    assert mutation.mutate(before, "    check()\n", "") == before.replace(b"    check()\n", b"")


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
