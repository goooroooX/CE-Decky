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


def _answer(*controls, testid="cheat-footer"):
    return {"surfaces": [{"rows": [{"testid": testid, "controls": list(controls)}]}]}


def test_a_control_is_enabled_only_when_it_is_on_screen_and_not_greyed():
    assert panel_read._control_enabled(_answer({"label": "Apply"}), "cheat-footer", "Apply") is True
    assert panel_read._control_enabled(_answer({"label": "Apply", "disabled": True}), "cheat-footer", "Apply") is False
    assert panel_read._control_enabled(_answer({"label": "Cancel"}), "cheat-footer", "Apply") is None
    assert panel_read._control_enabled(_answer({"label": "Apply"}, testid="modal-actions"), "cheat-footer", "Apply") is None
    # A screen in a page of its own is found where it is, as a row's words are.
    nested = {"surfaces": [{"rows": [], "surfaces": [_answer({"label": "Apply"})["surfaces"][0]]}]}
    assert panel_read._control_enabled(nested, "cheat-footer", "Apply") is True


def test_waiting_reads_until_the_screen_says_done_and_says_what_it_saw_when_it_never_does(monkeypatch):
    # Apply greys its own button while it runs and its words never change, so
    # the end of one is the button coming back.
    answers = iter([_answer({"label": "Apply", "disabled": True})] * 2 + [_answer({"label": "Apply"})])
    monkeypatch.setattr(panel_read, "read_page", lambda endpoint, page, timeout: next(answers))
    monkeypatch.setattr(panel_read.time, "sleep", lambda _seconds: None)
    look = lambda answer: (panel_read._control_enabled(answer, "cheat-footer", "Apply") is True,
                           panel_read._control_enabled(answer, "cheat-footer", "Apply"))
    assert panel_read.wait_on_pages("ws", [{}], 1.0, 30.0, look) == (True, True)

    clock = iter(range(0, 1000, 10))
    monkeypatch.setattr(panel_read.time, "monotonic", lambda: next(clock))
    monkeypatch.setattr(panel_read, "read_page", lambda endpoint, page, timeout: _answer({"label": "Apply", "disabled": True}))
    assert panel_read.wait_on_pages("ws", [{}], 1.0, 30.0, look) == (False, False)
