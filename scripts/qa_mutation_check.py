#!/usr/bin/env python3
"""Prove a regression test fails without the code it guards, and put the code back.

A test that passes before and after a fix proves nothing about the fix. The
check is to break the fix on purpose, run the one test, and see it fail: that
is a mutation, and done by hand it was a `python3 - <<EOF` that rewrote a
production file, ran a selection and restored the file in a `finally`, which a
killed shell or a typo in the replacement leaves half done.

This replaces exactly one occurrence of `--replace` with `--with` in one file
of this repository, runs `scripts/qa.py` with the selection given, and restores
the file byte for byte on every path: a pass, a failure, an exception, Ctrl-C
and SIGTERM. It then checks the bytes are the original ones and says so.

Exit codes are the verdict:

- 0: the mutant was killed. The selection failed with the code broken, so the
  test does guard it.
- 1: the mutant survived. The selection passed with the code broken, so the
  test passes for a reason other than the code it is meant to guard.
- 2: refused before anything was written: a path outside the repository or not
  a regular file, or a `--replace` text that is not there exactly once.
- 4: no verdict. `qa.py` reported INCOMPLETE, or failed without a test stage
  failing, so the break was never judged.

Only `--pytest` or `--vitest` selections are run, and an explicitly named test
always runs rather than being reused, so the answer is about this mutant.
"""
from __future__ import annotations

import argparse
import os
import signal
import subprocess
import sys
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).resolve().parents[1]
EXIT_KILLED = 0
EXIT_SURVIVED = 1
EXIT_REFUSED = 2
EXIT_NO_VERDICT = 4
# Stage names `qa.py` gives an explicit selection; a failure anywhere else
# (the repository rules, say) is not the test judging the mutant.
TEST_STAGES = ("backend-explicit", "frontend-explicit")
MAX_TEXT_BYTES = 64 * 1024


class Refused(Exception):
    """A mutation this declines before writing anything."""


Runner = Callable[[list[str]], tuple[int, str]]


def _run_qa(command: list[str]) -> tuple[int, str]:
    completed = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, timeout=1800)
    return completed.returncode, completed.stdout + completed.stderr


def target_file(path: str) -> Path:
    """The repository file a mutation may touch, or `Refused`."""
    candidate = (ROOT / path).resolve() if not Path(path).is_absolute() else Path(path).resolve()
    try:
        relative = candidate.relative_to(ROOT)
    except ValueError as exc:
        raise Refused(f"{path} is not inside this repository") from exc
    if relative.parts and relative.parts[0] in {".git", "build", "node_modules", "artifacts"}:
        raise Refused(f"{relative} is not source this repository tracks")
    if not candidate.is_file():
        raise Refused(f"{relative} is not a regular file")
    return candidate


def mutate(original: bytes, replace: str, replacement: str) -> bytes:
    """The file with exactly one occurrence replaced, or `Refused`."""
    old, new = replace.encode("utf-8"), replacement.encode("utf-8")
    if not old:
        raise Refused("--replace is empty")
    if len(old) > MAX_TEXT_BYTES or len(new) > MAX_TEXT_BYTES:
        raise Refused("--replace and --with are bounded at 64 KiB")
    if old == new:
        raise Refused("--replace and --with are the same text, which is no mutation")
    count = original.count(old)
    if count != 1:
        raise Refused(f"--replace occurs {count} times; a mutation names exactly one place")
    return original.replace(old, new, 1)


def verdict(returncode: int, output: str) -> int:
    """What `qa.py`'s answer says about the mutant."""
    lines = output.splitlines()
    if any("INCOMPLETE" in line for line in lines):
        return EXIT_NO_VERDICT
    if returncode == 0:
        return EXIT_SURVIVED
    if any(stage in line and "FAILED" in line for line in lines for stage in TEST_STAGES):
        return EXIT_KILLED
    return EXIT_NO_VERDICT


def run_mutation(path: Path, replace: str, replacement: str, command: list[str], runner: Runner = _run_qa) -> tuple[int, str]:
    """Break `path`, run `command`, put `path` back, and return the verdict and the output."""
    original = path.read_bytes()
    mutated = mutate(original, replace, replacement)
    mode = path.stat().st_mode

    def restore() -> None:
        path.write_bytes(original)
        os.chmod(path, mode)

    previous = {}

    def interrupted(signum, _frame):
        restore()
        raise SystemExit(128 + signum)

    for signum in (signal.SIGINT, signal.SIGTERM):
        previous[signum] = signal.signal(signum, interrupted)
    try:
        path.write_bytes(mutated)
        returncode, output = runner(command)
    finally:
        restore()
        for signum, handler in previous.items():
            signal.signal(signum, handler)
    if path.read_bytes() != original:
        raise RuntimeError(f"{path} could not be restored to its original bytes")
    return verdict(returncode, output), output


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--file", required=True, help="the repository file to break, relative to its root")
    parser.add_argument("--replace", required=True, help="the exact text to break, present exactly once")
    parser.add_argument("--with", dest="replacement", required=True, help="what to put in its place")
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--pytest", help="the pytest path or node that should fail")
    selection.add_argument("--vitest", help="the vitest file or pattern that should fail")
    parser.add_argument("--name", help="narrow the selection to the one case, as qa.py takes it")
    args = parser.parse_args(argv)

    command = [sys.executable, str(ROOT / "scripts" / "qa.py")]
    command += ["--pytest", args.pytest] if args.pytest else ["--vitest", args.vitest]
    if args.name:
        command += ["--name", args.name]
    try:
        path = target_file(args.file)
        print(f"qa mutation check: breaking {path.relative_to(ROOT)} and running {' '.join(command[2:])}", file=sys.stderr)
        answer, output = run_mutation(path, args.replace, args.replacement, command)
    except Refused as exc:
        print(f"qa mutation check: refused: {exc}", file=sys.stderr)
        return EXIT_REFUSED
    stages = [line.strip() for line in output.splitlines() if any(stage in line for stage in TEST_STAGES)]
    for line in stages[:4]:
        print(line)
    print({
        EXIT_KILLED: "killed: the selection failed with the code broken, so it guards that code",
        EXIT_SURVIVED: "survived: the selection passed with the code broken, so it does not guard that code",
        EXIT_NO_VERDICT: "no verdict: qa.py did not judge the mutant; read its output",
    }[answer])
    print(f"restored {path.relative_to(ROOT)} to its original bytes")
    return answer


if __name__ == "__main__":
    raise SystemExit(main())
