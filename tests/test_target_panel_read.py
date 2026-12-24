"""The parsing a press turns on, which now decides what gets clicked on a device.

This helper may press any control the plugin draws, including the ones that
write, so the two pure decisions in front of that press are worth holding: which
row a `--press` word names, and which of several pages' refusals is the one the
operator is shown.
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import target_panel_read as panel_read  # noqa: E402


def test_a_bare_name_is_looked_for_everywhere():
    assert panel_read.press_target("Manage") == (None, "Manage")
    assert panel_read.press_target("Back to the list") == (None, "Back to the list")
    assert panel_read.press_target("Advanced…") == (None, "Advanced…")


def test_a_test_id_in_front_names_the_one_row_to_look_in():
    assert panel_read.press_target("table-row:Search") == ("table-row", "Search")
    assert panel_read.press_target("imported-table-33a60e6b:Use") == ("imported-table-33a60e6b", "Use")
    # The row the reader lists the buttons of no row under takes a scope too,
    # which it did not while it was spelled `(untagged)`.
    assert panel_read.press_target("untagged-controls:Load table & start CE") == (
        "untagged-controls", "Load table & start CE",
    )
    assert "untagged-controls" in panel_read._READ and "untagged-controls" in panel_read._PRESS


def test_a_press_steam_greys_by_its_class_is_read_and_refused_as_disabled():
    """Steam's DialogButton is disabled by its `Disabled` class, with the element's own property left false.

    Read by the property alone, the panel's greyed Change, held while the game
    runs, was reported as a live control, and a press on one was not refused.
    """
    for program in (panel_read._READ, panel_read._PRESS):
        assert 'classList.contains("Disabled")' in program


def test_a_control_whose_own_wording_carries_a_colon_keeps_it():
    """A scope is one hyphenated token, which a sentence is not.

    Read as a scope, `Confirm: delete` would look for `delete` inside a row
    called `Confirm` - which is to say nowhere - and the press would report a
    control that is on screen as missing.
    """
    assert panel_read.press_target("Confirm: delete") == (None, "Confirm: delete")
    assert panel_read.press_target("Ready: 9727076d") == (None, "Ready: 9727076d")
    # And a scoped press whose name carries one keeps both halves.
    assert panel_read.press_target("manage-list:Confirm: delete") == ("manage-list", "Confirm: delete")


def test_the_refusal_reported_is_the_one_that_saw_the_controls():
    """Most pages draw nothing of this plugin's, and answer that way.

    A page that saw four rows called `Use` is the one with the screen on it,
    and its refusal is the one that tells the reader what to write instead.
    """
    nothing = {"pressed": False, "reason": "no page answered"}
    absent = {"pressed": False, "reason": "no control with that name is on screen"}
    disabled = {"pressed": False, "where": "manage-summary", "reason": "that control is disabled right now"}
    ambiguous = {"pressed": False, "matches": ["imported-table-a", "imported-table-b"], "reason": "that name is on 2"}
    ranks = [panel_read._refusal_rank(answer) for answer in (nothing, absent, disabled, ambiguous)]
    assert ranks == sorted(ranks) and len(set(ranks)) == 4


class _Pager:
    """A paged screen: the row is on one page, and each turn moves one page."""

    def __init__(self, pages: int, start: int, row_on: int):
        self.pages, self.page, self.row_on = pages, start, row_on

    def present(self) -> bool:
        return self.page == self.row_on

    def turn(self, label: str) -> dict:
        step = 1 if label.startswith("Next") else -1
        if not 0 <= self.page + step < self.pages:
            return {"pressed": False, "where": "cheat-footer", "reason": "that control is disabled right now"}
        self.page += step
        return {"pressed": True, "label": label, "where": "cheat-footer"}


def test_find_turns_forward_to_a_row_on_a_later_page_and_names_every_turn():
    pager = _Pager(pages=9, start=0, row_on=8)

    reached, turned, refusal = panel_read.page_through(pager.present, pager.turn)

    assert (reached, refusal) == (True, None)
    assert turned == ["Next › on cheat-footer"] * 8


def test_find_turns_back_when_the_row_is_behind_the_page_in_front():
    pager = _Pager(pages=5, start=3, row_on=1)

    reached, turned, _ = panel_read.page_through(pager.present, pager.turn)

    assert reached is True
    # Forward to the last page first, then back: every turn is a press made.
    assert turned == ["Next › on cheat-footer"] + ["‹ Previous on cheat-footer"] * 3


def test_find_stops_at_both_ends_and_on_a_screen_with_no_pager():
    pager = _Pager(pages=3, start=0, row_on=99)
    reached, turned, refusal = panel_read.page_through(pager.present, pager.turn)
    assert (reached, refusal, len(turned)) == (False, None, 4)

    reached, turned, refusal = panel_read.page_through(
        lambda: False, lambda _label: {"pressed": False, "reason": "no control with that name is on screen"},
    )
    assert (reached, turned) == (False, [])
    assert "no control with that name" in refusal


def test_the_page_turns_are_the_labels_the_pager_draws():
    pager = (ROOT / "src" / "components" / "PagerFooter.tsx").read_text(encoding="utf-8")
    assert '"\\u2039 Previous"' in pager and '"Next \\u203a"' in pager
    assert panel_read.PAGE_TURNS == ("Next ›", "‹ Previous")


def test_find_text_names_the_rows_that_say_it_whatever_they_are_called():
    rows = [
        {"testid": "cheat-row-7", "text": "One Hit KillsActivate · its script has not run yet"},
        {"testid": "cheat-row-8", "text": "Damage MultiplierActivate"},
        {"testid": "pinned-status", "text": "Pinned controls1 pinned not found in the running table."},
    ]
    assert panel_read.rows_saying(rows, "Its Script Has Not Run Yet") == ["cheat-row-7"]
    assert panel_read.rows_saying(rows, "not found in the running table") == ["pinned-status"]
    assert panel_read.rows_saying(rows, "nothing like this") == []


def test_a_row_names_the_rows_it_holds_so_one_of_them_can_be_pressed(capsys):
    # Every cheat row draws the same More, so the list read as one row named
    # no control that could be pressed on one cheat alone.
    answer = {"title": "Big Picture", "page": {"width": 1280, "height": 800}, "surfaces": [{"rows": [{
        "testid": "cheat-list", "text": "ImmortalMore", "controls": [],
        "inner": ["cheat-row-7", "cheat-row-8"],
    }]}]}
    panel_read._print(answer, None, False)
    assert "rows inside: cheat-row-7, cheat-row-8" in capsys.readouterr().out
    assert "_INNER" in panel_read._READ and "inner:" in panel_read._READ


def _confirm_modal_tags(source: str):
    """Each `<...ConfirmModal` tag in a source file, up to the end of its own props.

    The props end at the first `/>` or `>` outside every `{...}`, which is where
    a JSX prop's own markup, such as a description written as elements, lives.
    """
    import re

    for match in re.finditer(r"<\w*ConfirmModal\b", source):
        depth = 0
        for at in range(match.end(), len(source)):
            char = source[at]
            if char == "{":
                depth += 1
            elif char == "}":
                depth -= 1
            elif char == ">" and depth == 0:
                yield source.count("\n", 0, match.start()) + 1, source[match.start():at + 1]
                break


def test_every_steam_dialog_the_plugin_opens_carries_the_mark_the_reader_looks_for():
    """A `ConfirmModal` without the mark is one this reader can neither see nor answer.

    The question a refused table puts was one: a device run reached it and had
    to ask a person to press **Keep it**. The mark is also the whole of what keeps
    the rest of Steam's dialogs out of reach, so the class the plugin sets and the
    class the reader looks for have to be the same one.
    """
    import re

    density = (ROOT / "src" / "components" / "PanelDensity.tsx").read_text(encoding="utf-8")
    marked = re.search(r'^export const PLUGIN_DIALOG_CLASS = "([\w-]+)";$', density, re.MULTILINE)
    assert marked is not None, "PanelDensity.tsx no longer declares the dialog mark"
    assert f'.{marked.group(1)}"' in panel_read._SCREEN and f'"{marked.group(1)}"' in panel_read._SCREEN

    found = []
    for path in sorted((ROOT / "src").rglob("*.tsx")):
        for line, tag in _confirm_modal_tags(path.read_text(encoding="utf-8")):
            found.append((path.relative_to(ROOT), line))
            assert "className={PLUGIN_DIALOG_CLASS}" in tag, f"{path.relative_to(ROOT)}:{line} opens a dialog without the mark"
    # The five there are today; a scan that found none would pass by reading nothing.
    assert len(found) >= 5, found


def test_a_wait_for_a_control_ends_only_on_one_a_press_would_land_on():
    # What the dry press says, read the way the wait reads it. A name on several
    # controls ends the wait unready: waiting never makes it one.
    assert panel_read.control_ready({"pressed": False, "ready": True}) == (True, "enabled")
    assert panel_read.control_ready({"pressed": False, "matches": ["a", "b"]}) == (True, "ambiguous")
    assert panel_read.control_ready({"pressed": False, "disabled": True}) == (False, "disabled")
    assert panel_read.control_ready({"pressed": False, "covered": True}) == (False, "covered")
    assert panel_read.control_ready({"pressed": False, "reason": "no page answered"}) == (False, "absent")


def test_a_dry_press_presses_nothing_and_is_asked_for_by_name(monkeypatch):
    sent = []

    class Socket:
        def __init__(self, url, timeout):
            pass

        def send(self, method, params):
            sent.append(params["expression"])
            return 1

        def await_reply(self, request, deadline):
            return {"result": {"result": {"value": '{"pressed": false, "ready": true, "where": "cheat-footer"}'}}}

        def close(self):
            pass

    monkeypatch.setattr(panel_read, "DevToolsSocket", Socket)
    answer = panel_read.press([{"webSocketDebuggerUrl": "ws://page"}], "cheat-footer:Apply", 1.0, dry=True)
    assert answer["ready"] is True
    assert "const dryRun = true;" in sent[0] and "%(" not in sent[0]
    panel_read.press([{"webSocketDebuggerUrl": "ws://page"}], "cheat-footer:Apply", 1.0)
    assert "const dryRun = false;" in sent[1]


def test_waiting_asks_until_done_and_says_what_it_saw_when_it_never_is(monkeypatch):
    monkeypatch.setattr(panel_read.time, "sleep", lambda _seconds: None)
    answers = iter([(False, "disabled"), (False, "disabled"), (True, "enabled")])
    assert panel_read.wait_until(30.0, lambda: next(answers)) == (True, "enabled")

    clock = iter(range(0, 1000, 10))
    monkeypatch.setattr(panel_read.time, "monotonic", lambda: next(clock))
    assert panel_read.wait_until(30.0, lambda: (False, "covered")) == (False, "covered")


def test_a_press_waits_for_its_control_and_is_made_once(monkeypatch):
    monkeypatch.setattr(panel_read.time, "sleep", lambda _seconds: None)
    dry_answers = iter([{"pressed": False, "reason": "absent"}, {"pressed": False, "disabled": True},
                        {"pressed": False, "ready": True}])
    real = []

    def press(pages, label, timeout, *, dry=False):
        if dry:
            return next(dry_answers)
        real.append(pages)
        # An answer lost on the way back: the press may have landed.
        return {"pressed": False, "reason": "no page answered"}

    monkeypatch.setattr(panel_read, "press", press)
    fetched = iter([["first"], ["second"], ["third"]])
    answer = panel_read.press_when_ready(lambda: next(fetched), "Start", 1.0)
    assert real == [["third"]] and answer["reason"] == "no page answered"


def test_a_press_that_never_becomes_possible_or_names_several_is_not_made(monkeypatch):
    monkeypatch.setattr(panel_read.time, "sleep", lambda _seconds: None)
    clock = iter(range(0, 1000, 4))
    monkeypatch.setattr(panel_read.time, "monotonic", lambda: next(clock))
    asked = []

    def press(pages, label, timeout, *, dry=False):
        assert dry, "a control that is not ready is never pressed"
        asked.append(label)
        return {"pressed": False, "matches": ["a", "b"]} if label == "Several" else {"pressed": False, "disabled": True}

    monkeypatch.setattr(panel_read, "press", press)
    assert panel_read.press_when_ready(list, "Greyed", 1.0)["disabled"] is True and len(asked) > 1
    asked.clear()
    assert panel_read.press_when_ready(list, "Several", 1.0)["matches"] == ["a", "b"] and asked == ["Several"]
