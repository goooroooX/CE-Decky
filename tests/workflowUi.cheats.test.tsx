// Configure cheats, and launching the selected table. The shared mocks, fixtures and helpers are in `workflowUi.harness.tsx`, imported first, and the doubles they answer with in `workflowUi.doubles.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHA, details, diagnostics, failureShown, game, inspect, launch, liveRuntime, noRuntime, pressLocalFile, renderContent, revealDetails, status, table } from "./workflowUi.harness";
import { api, steam, modalState, decky, quickAccess, runtimeClient } from "./workflowUi.doubles";
import React from "react";
import { readSupportLog, resetSupportLog } from "../src/supportLog";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { onFastClock } from "./setup/fastClock";
import pluginFactory from "../src/index";
import { ActionFailureModal, CheatsNotSwitchedOnModal } from "../src/modals/ActionFailureModal";
import { PriorDurableCommitError } from "../src/durableWrite";
import { AdvancedModal } from "../src/modals/AdvancedModal";
import { UpdateModal } from "../src/modals/UpdateModal";
import { CheatSelectionModal } from "../src/modals/CheatSelectionModal";
import { ConfirmModal as DeckyConfirmModal } from "@decky/ui";
import { GamePickerModal } from "../src/modals/GamePickerModal";
import { TableReviewModal } from "../src/modals/TableReviewModal";
import { TableSearchModal } from "../src/modals/TableSearchModal";
import { CONTROL_PAGE_SIZE, PANEL_CATCH_UP_DELAY_MS } from "../src/uiModel";
import { MAX_LIVE_CONTROLS } from "../src/runtimeClient";

describe("Cheat selection workflow", () => {
  const manyControls = Array.from({ length: 10 }, (_, index) => ({
    id: 100 + index,
    description: `Cheat ${index}`,
    path: ["Enable 1.0", `Cheat ${index}`], structure: ["Enable 1.0", `Cheat ${index}`],
    variable_type: "4 Bytes",
    kind: index % 2 === 0 ? "value" : "script",
    group_header: false,
    has_assembler_script: index % 2 === 1,
    dropdown_values: [],
    dropdown_read_only: false,
  }));
  const wideInspection = { ...inspect, total_entries: 10, controls: manyControls };

  function renderCheatModal(overrides: Record<string, any> = {}) {
    return render(<CheatSelectionModal
      appId={10}
      inspection={wideInspection as any}
      live
      pinned={[]}
      startupPreferences={[]}
      rememberedPreferences={[]}
      configuredValues={[]}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])}
      onApplied={vi.fn().mockResolvedValue(undefined)}
      onCancel={vi.fn()}
      {...overrides}
    />);
  }

  it("makes a value list of thousands usable with a controller instead of scrollable", async () => {
    // 0.9.14 raised the parser's ceiling on a value list to 16384 after a real
    // table declared 6508 items in each of three pickers. Handing that list
    // straight to one Decky dropdown made those tables parse and stay unusable:
    // a controller walks it one item at a time, there is no search and no jump,
    // and a read-only dropdown is the one control with no typed value to fall
    // back on.
    const values = Array.from({ length: 6508 }, (_, index) => [String(index + 1), `Item ${index + 1}`]);
    const picker = {
      id: 300, description: "Weapon", path: ["Weapon"], structure: ["Weapon"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: values, dropdown_read_only: true,
    };
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(), results: [{ record_id: 300, ok: true, active: false, value: "4211" }], unavailable: [],
    });
    renderCheatModal({ inspection: { ...inspect, total_entries: 1, controls: [picker] } as any });

    fireEvent.click(await screen.findByRole("button", { name: "More" }));
    const options = () => (screen.getByLabelText("Value") as HTMLSelectElement).options;
    // Bounded whatever the table declares, and the record's own value is on
    // offer so the dropdown shows what this record is actually set to.
    expect(options().length).toBeLessThanOrEqual(24);
    expect(Array.from(options()).some((option) => option.value === "4211")).toBe(true);

    // Typing is how a value deep in the list is reached at all.
    fireEvent.change(screen.getByLabelText("Find a value"), { target: { value: "6508" } });
    await waitFor(() => expect(Array.from(options()).map((option) => option.value)).toContain("6508"));
    expect(options().length).toBeLessThanOrEqual(24);

    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "6508" } });
    await waitFor(() => expect((screen.getByLabelText("Value") as HTMLSelectElement).value).toBe("6508"));
  });

  it("draws a two-entry on/off record as a plain switch, with no list and no field", async () => {
    // The instruction this exists for: a table of `bEnable*` flags drew a
    // dropdown and a text field on every one of them, so switching on a cheat
    // meant answering a question the toggle beside it had already answered.
    const flag = {
      id: 302, description: "bEnableGodMode", path: ["bEnableGodMode"], structure: ["bEnableGodMode"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1",
    };
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(), results: [{ record_id: 302, ok: true, active: false, value: "0" }], unavailable: [],
    });
    renderCheatModal({ inspection: { ...inspect, total_entries: 1, controls: [flag] } as any });

    fireEvent.click(await screen.findByRole("button", { name: "More" }));
    expect(screen.queryByLabelText("Value")).toBeNull();
    expect(screen.queryByLabelText("Custom value")).toBeNull();
    expect(screen.queryByLabelText("Find a value")).toBeNull();
    // The row's own switch is still there, and it is the whole control.
    expect(screen.getByTestId("cheat-row-302")).toBeTruthy();
    // A switch has no value of its own to save, so the note about a value
    // waiting for its script is never said of one.
    expect(screen.queryByText(/Value saved; written when/)).toBeNull();
  });

  it("holds off the flags a script would switch on by itself", async () => {
    // The table author's own defaults: one real table declares 22 of its 24
    // flags as on, so switching the script on for one cheat switched on most of
    // the table while the panel counted the one cheat and said `1 active`.
    const script = {
      id: 400, description: "Enable", path: ["Enable"], structure: ["Enable"], variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    };
    const flag = (id: number, name: string) => ({
      id, description: name, path: ["Enable", name], structure: ["Enable", name], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1",
      // What the script declares for its own symbol: this is the flag it
      // switches on by itself, which is the whole reason to hold it off. And
      // the backend read this script's own code and found that writing the flag
      // off is something its hooks survive, which is what allows the write at
      // all: a table whose code was not read leaves its cheats on.
      declared_default: "1",
      switch_off_is_safe: true,
    });
    const chosen = flag(401, "bEnableGodMode");
    const unasked = flag(402, "bEnableOneHitKill");
    const live = liveRuntime();
    live.status.results = [
      { generation: 1, record_id: 400, ok: true, active: false, value: null, error: null },
      { generation: 1, record_id: 401, ok: true, active: false, value: "0", error: null },
      { generation: 1, record_id: 402, ok: true, active: false, value: "0", error: null },
    ];
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: live, results: live.status.results, unavailable: [],
    });
    renderCheatModal({
      inspection: { ...inspect, total_entries: 3, controls: [script, chosen, unasked] } as any,
    });

    const row = await screen.findByTestId("cheat-row-401");
    fireEvent.click(within(row).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
    const byId = new Map(sent.map((state: any) => [state.record_id, state]));
    // The script goes on because the chosen cheat needs it, the chosen cheat
    // goes on, and the one nobody asked for is written to its off key without
    // being switched at all.
    expect(byId.get(400)).toMatchObject({ active: true });
    // Both wait for the script, whatever they read before it ran.
    expect(byId.get(401)).toMatchObject({ active: true, after: [400] });
    expect(byId.get(402)).toMatchObject({ active: null, value: "0", after: [400] });
  });

  it("holds off a cheat from last time that was unticked before its script started", async () => {
    // It was sent as a cheat to switch off, ahead of the script, which then
    // wrote its own default over that: the cheat came on and the press failed.
    const script = {
      id: 400, description: "Enable", path: ["Enable"], structure: ["Enable"], variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    };
    const flag = (id: number, name: string, safe: boolean) => ({
      id, description: name, path: ["Enable", name], structure: ["Enable", name], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: "1", switch_off_is_safe: safe,
    });
    const live = liveRuntime();
    live.status.results = [400, 401, 402, 403].map((id) => ({ generation: 1, record_id: id, ok: true, active: false, value: id === 400 ? null : "??", error: null }));
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: live.status.results, unavailable: [] });
    const onApplied = vi.fn().mockResolvedValue(undefined);
    runtimeClient.applyRuntimeSelection.mockImplementation(async () => {
      const after = live.status.results.map((result: any) => ({ ...result, active: result.record_id <= 401 }));
      runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: after, unavailable: [] });
      return { envelope: live, results: after };
    });
    renderCheatModal({
      inspection: { ...inspect, total_entries: 4, controls: [script, flag(401, "bGod", true), flag(402, "bTime", true), flag(403, "bRisky", false)] } as any,
      rememberedPreferences: [{ record_id: 402, active: true, value: "1" }, { record_id: 403, active: true, value: "1" }],
      onApplied,
    });

    await screen.findByTestId("cheats-remembered-offered");
    const press = (id: number) => fireEvent.click(within(screen.getByTestId(`cheat-row-${id}`)).getByTestId("toggle"));
    press(402);
    press(403);
    press(401);
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onApplied).toHaveBeenCalled());
    const sent = new Map(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1].map((state: any) => [state.record_id, state]));
    expect(sent.get(401)).toMatchObject({ active: true });
    expect(sent.get(402)).toMatchObject({ active: null, value: "0", held_off: true });
    // Not proven safe to write off, so it is left on and named, like any other.
    expect(sent.has(403)).toBe(false);
    expect(onApplied.mock.calls[0][2].map((control: any) => control.id)).toEqual([403]);
    // And both are remembered off, which is what unticking them asked for.
    expect(onApplied.mock.calls[0][0].filter((item: any) => item.active === true).map((item: any) => item.record_id)).toEqual([401]);
  });

  it("switches on a cheat its scripts have not created yet, outermost script first", async () => {
    // The cheat and the inner script are missing while the outer script is
    // off. Neither had a switch, so a cheat a script creates could not be
    // switched on here at all, and the inner script, read as unknown, would
    // not have been switched on on the way to it.
    const script = (id: number, structure: string[]) => ({
      id, description: structure.at(-1), path: structure, structure, variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    });
    const missing = (recordId: number) => ({ generation: 2, record_id: recordId, ok: false, active: null, value: null, error: "MemoryRecord missing", error_code: "record_missing" });
    const live = liveRuntime();
    live.status.results = [{ generation: 1, record_id: 30, ok: true, active: false, value: null, error: null }];
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: live, results: live.status.results, unavailable: [missing(31), missing(32), missing(33)],
    });
    const gold = { id: 33, description: "Gold", path: ["Gold"], structure: ["Gold"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false, switch_on_value: null };
    renderCheatModal({
      inspection: { ...inspect, total_entries: 4, controls: [script(30, ["Outer"]), script(31, ["Outer", "Inner"]), script(32, ["Outer", "Inner", "Fly"]), gold] } as any,
    });

    const row = await screen.findByTestId("cheat-row-32");
    expect(row.textContent).toContain("its script has not run yet");
    // Missing with no stopped script around it: no switch, and no claim
    // about a script it is not under.
    const absent = screen.getByTestId("cheat-row-33");
    expect(absent.textContent).toContain("not in the running table");
    expect(absent.textContent).not.toContain("its script has not run yet");
    expect(within(absent).queryByTestId("toggle")).toBeNull();
    fireEvent.click(within(row).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
    expect(sent.filter((state: any) => state.active === true).map((state: any) => state.record_id).sort()).toEqual([30, 31, 32]);
  });

  it("counts active cheats the way the panel does, with the scripts beside the number", async () => {
    // The panel said `1 active (1 script)` and this header said `2 active`
    // over one visible switch that was on, for the same session.
    const script = (id: number, structure: string[]) => ({
      id, description: structure.at(-1), path: structure, structure, variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    });
    const live = liveRuntime();
    live.status.results = [
      { generation: 1, record_id: 50, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 51, ok: true, active: true, value: null, error: null },
    ];
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: live.status.results, unavailable: [] });
    const inspection = { ...inspect, total_entries: 2, controls: [script(50, ["Outer"]), script(51, ["Outer", "Fly"])] } as any;
    const first = renderCheatModal({ inspection });
    expect(await screen.findByText(/^1 active \(1 script\)/)).toBeTruthy();
    // Named, so a reader of the live screen gets the count as text.
    expect(screen.getByTestId("cheats-summary").textContent).toMatch(/^1 active \(1 script\)/);
    first.unmount();

    // A pinned script is a cheat at the user's word, here as on the panel.
    renderCheatModal({ inspection, pinned: [50] });
    expect(await screen.findByText(/^2 active/)).toBeTruthy();
  });

  it("writes the value a cheat waiting for its script shows when it is switched on", async () => {
    // Its row showed the value typed for it, but untouched it was sent with
    // none, and Cheat Engine froze whatever the script left there.
    const live = liveRuntime();
    live.status.results = [{ generation: 1, record_id: 30, ok: true, active: false, value: null, error: null }];
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: live, results: live.status.results,
      unavailable: [{ generation: 2, record_id: 32, ok: false, active: null, value: null, error: "MemoryRecord missing", error_code: "record_missing" }],
    });
    renderCheatModal({
      inspection: { ...inspect, total_entries: 2, controls: [
        { id: 30, description: "Enable", path: ["Enable"], structure: ["Enable"], variable_type: "Auto Assembler Script", kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false, switch_on_value: null },
        { id: 32, description: "Speed", path: ["Enable", "Speed"], structure: ["Enable", "Speed"], variable_type: "Float", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false, switch_on_value: null },
      ] } as any,
      rememberedPreferences: [{ record_id: 32, active: false, value: "100" }],
      configuredValues: [{ record_id: 32, value: "200" }],
    });

    const row = await screen.findByTestId("cheat-row-32");
    expect(row.textContent).toContain("= 200");
    fireEvent.click(within(row).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
    expect(sent.find((state: any) => state.record_id === 30)).toMatchObject({ active: true });
    expect(sent.find((state: any) => state.record_id === 32)).toMatchObject({ active: true, value: "200" });
  });

  it("writes the stored value it shows for a cheat Cheat Engine reads nothing from", async () => {
    // Shown from what was last read back, so the press that switches it on
    // writes that, as the pinned switch does, rather than freezing `??`.
    const live = liveRuntime();
    live.status.results = [{ generation: 1, record_id: 41, ok: true, active: false, value: "??", error: null }];
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: live.status.results, unavailable: [] });
    renderCheatModal({
      inspection: { ...inspect, total_entries: 1, controls: [
        { id: 41, description: "Health", path: ["Health"], structure: ["Health"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false, switch_on_value: null },
      ] } as any,
      rememberedPreferences: [{ record_id: 41, active: false, value: "100" }],
    });

    const row = await screen.findByTestId("cheat-row-41");
    expect(row.textContent).toContain("= 100");
    fireEvent.click(within(row).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
    expect(sent.find((state: any) => state.record_id === 41)).toMatchObject({ active: true, value: "100" });
  });

  it("does not hold off the flags filed under a value that is switched on", async () => {
    // The value starts nothing: the script around it is already running and
    // its defaults were dealt with when it started. Treating the value as
    // their owner wrote a flag the user had on back to off.
    const script = {
      id: 400, description: "Enable", path: ["Enable"], structure: ["Enable"], variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    };
    const player = {
      id: 410, description: "Player", path: ["Enable", "Player"], structure: ["Enable", "Player"], variable_type: "4 Bytes",
      kind: "value", group_header: false, has_assembler_script: false,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    };
    const shield = {
      id: 411, description: "bShield", path: ["Enable", "Player", "bShield"], structure: ["Enable", "Player", "bShield"],
      variable_type: "4 Bytes", kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: "1", switch_off_is_safe: true,
    };
    const live = liveRuntime();
    live.status.results = [
      { generation: 1, record_id: 400, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 410, ok: true, active: false, value: "100", error: null },
      { generation: 1, record_id: 411, ok: true, active: false, value: "1", error: null },
    ];
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: live, results: live.status.results, unavailable: [],
    });
    renderCheatModal({
      inspection: { ...inspect, total_entries: 3, controls: [script, player, shield] } as any,
    });

    const row = await screen.findByTestId("cheat-row-410");
    fireEvent.click(within(row).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
    expect(sent.find((state: any) => state.record_id === 410)).toMatchObject({ active: true });
    expect(sent.find((state: any) => state.record_id === 411)).toBeUndefined();
  });

  it("leaves on a cheat whose code was not read as surviving it, and hands the list up", async () => {
    // Writing that flag off is what killed a real game two minutes later: the
    // hook that reads it turns a pointer into an offset and, on the branch
    // taken when the flag is off, hands the game back the offset. So it stays
    // on, and the press that started the script says so, because the panel's
    // own count cannot show it: it is a value in the game rather than a record
    // Cheat Engine has activated.
    const script = {
      id: 400, description: "Enable", path: ["Enable"], structure: ["Enable"], variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    };
    const flag = (id: number, name: string, safe: boolean) => ({
      id, description: name, path: ["Enable", name], structure: ["Enable", name], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: "1", switch_off_is_safe: safe,
    });
    const chosen = flag(401, "bEnableGodMode", true);
    const safe = flag(402, "bEnableOneHitKill", true);
    const unsafe = flag(403, "bEnableVitalsDrain", false);
    const live = liveRuntime();
    live.status.results = [
      { generation: 1, record_id: 400, ok: true, active: false, value: null, error: null },
      { generation: 1, record_id: 401, ok: true, active: false, value: "0", error: null },
      { generation: 1, record_id: 402, ok: true, active: false, value: "0", error: null },
      { generation: 1, record_id: 403, ok: true, active: false, value: "1", error: null },
    ];
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: live, results: live.status.results, unavailable: [],
    });
    const applied = vi.fn().mockResolvedValue(undefined);
    renderCheatModal({
      inspection: { ...inspect, total_entries: 4, controls: [script, chosen, safe, unsafe] } as any,
      onApplied: applied,
    });

    const row = await screen.findByTestId("cheat-row-401");
    fireEvent.click(within(row).getByTestId("toggle"));
    // The row says it before anything is pressed, too.
    expect((await screen.findByTestId("cheat-row-403")).textContent).toContain("not safe to switch off");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
    const byId = new Map(sent.map((state: any) => [state.record_id, state]));
    // The one that was read and found safe is written off; the one that was not
    // is not written at all.
    expect(byId.get(402)).toMatchObject({ active: null, value: "0" });
    expect(byId.get(403)).toBeUndefined();
    await waitFor(() => expect(applied).toHaveBeenCalled());
    expect((applied.mock.calls.at(-1)![2] ?? []).map((control: any) => control.id)).toEqual([403]);
  });

  it("holds the same flags off when the reader switches the script on themselves", async () => {
    // The defaults arrive with the script whoever started it. Holding them off
    // only for a script CE Decky switched on meant doing it by hand brought the
    // whole table's declarations with it, which is the thing this prevents.
    const script = {
      id: 400, description: "Enable", path: ["Enable"], structure: ["Enable"], variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    };
    const unasked = {
      id: 402, description: "bEnableOneHitKill", path: ["Enable", "bEnableOneHitKill"], structure: ["Enable", "bEnableOneHitKill"],
      variable_type: "4 Bytes", kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: "1", switch_off_is_safe: true,
    };
    const chosen = {
      id: 401, description: "bEnableGodMode", path: ["Enable", "bEnableGodMode"], structure: ["Enable", "bEnableGodMode"],
      variable_type: "4 Bytes", kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1",
    };
    const live = liveRuntime();
    live.status.results = [
      { generation: 1, record_id: 400, ok: true, active: false, value: null, error: null },
      { generation: 1, record_id: 401, ok: true, active: false, value: "0", error: null },
      { generation: 1, record_id: 402, ok: true, active: false, value: "0", error: null },
    ];
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: live, results: live.status.results, unavailable: [],
    });
    renderCheatModal({
      inspection: { ...inspect, total_entries: 3, controls: [script, chosen, unasked] } as any,
    });

    // An enclosing script is listed with the machinery rather than the cheats,
    // because it is not a choice most readers make. This is the one who does,
    // and switches on a cheat under it in the same press.
    const scripts = await screen.findByTestId("show-scripts");
    fireEvent.click(within(scripts).getByTestId("toggle"));
    const row = await screen.findByTestId("cheat-row-400");
    fireEvent.click(within(row).getByTestId("toggle"));
    fireEvent.click(within(await screen.findByTestId("cheat-row-401")).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
    const byId = new Map(sent.map((state: any) => [state.record_id, state]));
    expect(byId.get(400)).toMatchObject({ active: true });
    // Written to its off key, and marked as CE Decky's own ask so a read-back
    // failure says whose it was.
    expect(byId.get(402)).toMatchObject({ active: null, value: "0", held_off: true });
  });

  it("holds off a flag its script allocates though the table files it beside the script", async () => {
    // Script 500 allocates both flags; the table files one beside it and one
    // inside an unrelated script 510, which is how the inspector attributes
    // them and how Auto-load reads them.
    const script = (id: number, name: string) => ({
      id, description: name, path: [name], structure: [name], variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    });
    const owned = (id: number, structure: string[]) => ({
      id, description: structure.at(-1), path: structure, structure, variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: "1", switch_off_is_safe: true, owner_script_id: 500,
    });
    const controls = [script(500, "Allocate"), script(510, "Display"), owned(502, ["bBeside"]), owned(511, ["Display", "bInside"])];
    const results = [500, 510, 502, 511].map((recordId) => ({
      generation: 1, record_id: recordId, ok: true, active: false, value: recordId > 501 ? "1" : null, error: null,
    }));
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    renderCheatModal({ inspection: { ...inspect, total_entries: 4, controls } as any });

    // Script 510 holds a record, so the scripts are listed apart until shown.
    fireEvent.click(within(await screen.findByTestId("show-scripts")).getByTestId("toggle"));
    fireEvent.click(within(await screen.findByTestId("cheat-row-500")).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const byId = new Map(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1].map((state: any) => [state.record_id, state]));
    // The flag beside it is written off once the script has run; the one in
    // the script that stays off has no record to write to and is left alone.
    expect(byId.get(500)).toMatchObject({ active: true });
    expect(byId.get(502)).toMatchObject({ active: null, value: "0", held_off: true, after: [500] });
    expect(byId.has(511)).toBe(false);
    expect(byId.has(510)).toBe(false);
  });

  it("writes no flag of another script's when only the script around it starts", async () => {
    // Script 500 allocates both flags; the table files one beside it and one
    // inside an unrelated script 510, which is how the inspector attributes
    // them and how Auto-load reads them.
    const script = (id: number, name: string) => ({
      id, description: name, path: [name], structure: [name], variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    });
    const owned = (id: number, structure: string[]) => ({
      id, description: structure.at(-1), path: structure, structure, variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: "1", switch_off_is_safe: true, owner_script_id: 500,
    });
    const controls = [script(500, "Allocate"), script(510, "Display"), owned(502, ["bBeside"]), owned(511, ["Display", "bInside"])];
    const results = [500, 510, 502, 511].map((recordId) => ({
      generation: 1, record_id: recordId, ok: true, active: false, value: recordId > 501 ? "1" : null, error: null,
    }));
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    renderCheatModal({ inspection: { ...inspect, total_entries: 4, controls } as any });

    // Script 510 holds a record, so the scripts are listed apart until shown.
    fireEvent.click(within(await screen.findByTestId("show-scripts")).getByTestId("toggle"));
    fireEvent.click(within(await screen.findByTestId("cheat-row-510")).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
    // Its address is the other script's, which is not running: nothing to
    // write to, and nothing written.
    expect(sent.some((state: any) => state.held_off)).toBe(false);
    expect(sent.map((state: any) => state.record_id)).toEqual([510]);
  });

  it.each([["first", [402, 403]], ["last", [403, 402]]])(
    "does not switch a cheat off through another record of the same flag, listed %s", async (_name, order) => {
      // One script flag at two records: switching the cheat on at one of them
      // wrote it off at the other, after the script, and it went off again.
      const script = {
        id: 400, description: "Enable", path: ["Enable"], structure: ["Enable"], variable_type: "Auto Assembler Script",
        kind: "script", group_header: false, has_assembler_script: true,
        dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
      };
      const flag = (id: number, storage: [string, number, number]) => ({
        id, description: `Flag ${id}`, path: ["Enable", `Flag ${id}`], structure: ["Enable", `Flag ${id}`], variable_type: "4 Bytes",
        kind: "dropdown", group_header: false, has_assembler_script: false,
        dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
        switch_on_value: "1", declared_default: "1", switch_off_is_safe: true, storage,
      });
      const controls = [script, ...order.map((id) => flag(id, ["bgod", 0, 31])), flag(404, ["bgod", 32, 63])];
      const results = [400, 402, 403, 404].map((record_id) => ({ generation: 1, record_id, ok: true, active: false, value: record_id === 400 ? null : "0", error: null }));
      const live = liveRuntime();
      live.status.results = results;
      api.getRuntimeStatus.mockResolvedValue(live);
      runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
      runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
      runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
      renderCheatModal({ inspection: { ...inspect, total_entries: 4, controls } as any });

      fireEvent.click(within(await screen.findByTestId("cheat-row-402")).getByTestId("toggle"));
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));

      await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
      const byId = new Map(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1].map((state: any) => [state.record_id, state]));
      expect(byId.get(402)).toMatchObject({ active: true, after: [400] });
      expect(byId.has(403)).toBe(false);
      // The bytes beside it are another flag, and that one is held off.
      expect(byId.get(404)).toMatchObject({ active: null, value: "0", held_off: true });
    });

  it.each([
    ["the first to the second, turned off first", 402, 403, "off first"], ["the first to the second, turned on first", 402, 403, "on first"],
    ["the second to the first, turned off first", 403, 402, "off first"], ["the second to the first, turned on first", 403, 402, "on first"],
  ])("hands one flag over from %s, with no off key written over it", async (_name, from, to, order) => {
    // Both rows are one flag. The one going off wrote `0` and then failed to
    // read it back, because the one chosen holds the flag at `1`.
    const script = {
      id: 400, description: "Enable", path: ["Enable"], structure: ["Enable"], variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    };
    const flag = (id: number, storage: [string, number, number]) => ({
      id, description: `Flag ${id}`, path: ["Enable", `Flag ${id}`], structure: ["Enable", `Flag ${id}`], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: "1", switch_off_is_safe: true, storage,
    });
    const controls = [script, flag(402, ["bgod", 0, 31]), flag(403, ["bgod", 0, 31]), flag(404, ["bgod", 32, 63])];
    // 404 is the bytes beside it, on as well and switched off in the same press.
    const results = [400, 402, 403, 404].map((record_id) => ({
      generation: 1, record_id, ok: true, active: record_id !== to, value: record_id === 400 ? null : "1", error: null }));
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    const after = results.map((result) => ({ ...result, active: result.record_id === to || result.record_id === 400,
      value: result.record_id === 404 ? "0" : result.value }));
    runtimeClient.applyRuntimeSelection.mockImplementation(async () => {
      runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: after, unavailable: [] });
      return { envelope: live, results: after };
    });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    const onApplied = vi.fn(async (..._args: any[]) => undefined);
    renderCheatModal({ inspection: { ...inspect, total_entries: 4, controls } as any, onApplied });

    for (const id of [...(order === "off first" ? [from, to] : [to, from]), 404]) {
      fireEvent.click(within(await screen.findByTestId(`cheat-row-${id}`)).getByTestId("toggle"));
    }
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onApplied).toHaveBeenCalled());
    const byId = new Map(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1].map((state: any) => [state.record_id, state]));
    expect(byId.get(to)).toMatchObject({ active: true, switch_values: { on: "1", off: "0" } });
    expect(byId.get(from)).toMatchObject({ active: false });
    expect((byId.get(from) as any).switch_values).toBeUndefined();
    expect((byId.get(from) as any).value ?? null).toBeNull();
    // A flag of its own beside them keeps its off key.
    expect(byId.get(404)).toMatchObject({ active: false, switch_values: { on: "1", off: "0" } });
    const remembered = onApplied.mock.calls.at(-1)![0];
    expect(remembered.find((item: any) => item.record_id === to)).toMatchObject({ active: true });
    // Remembered off, and never at the key the other one holds.
    expect(remembered.find((item: any) => item.record_id === from)?.value ?? null).toBeNull();
  });

  describe("a cheat from last time turned down", () => {
    const script = (id: number, structure: string[], more: Record<string, unknown> = {}) => ({
      id, description: structure.at(-1), path: structure, structure, variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null, ...more,
    });
    const flag = (id: number, structure: string[], more: Record<string, unknown> = {}) => ({
      id, description: structure.at(-1), path: structure, structure, variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false, switch_on_value: "1", ...more,
    });
    const reads = (record_id: number, active: boolean, value: string | null = null) =>
      ({ generation: 1, record_id, ok: true, active, value, error: null });
    const missing = (record_id: number) => ({ generation: 1, record_id, ok: false, active: null, value: null, error: "MemoryRecord missing", error_code: "record_missing" });
    const press = (id: number) => fireEvent.click(within(screen.getByTestId(`cheat-row-${id}`)).getByTestId("toggle"));

    /** Opens the screen on what the game holds, and answers an Apply with what was asked for. */
    async function open(controls: any[], results: any[], overrides: Record<string, any>) {
      const live = liveRuntime();
      const [answered, unavailable] = [results.filter((one) => one.ok), results.filter((one) => !one.ok)];
      live.status.results = answered;
      api.getRuntimeStatus.mockResolvedValue(live);
      runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: answered, unavailable });
      runtimeClient.applyRuntimeSelection.mockImplementation(async (_app: number, desired: any[]) => {
        const asked = new Map(desired.map((one) => [one.record_id, one.active]));
        const after = answered.map((one) => ({ ...one, active: asked.get(one.record_id) ?? one.active }));
        runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: after, unavailable });
        return { envelope: live, results: after };
      });
      const onApplied = overrides.props?.onApplied ?? vi.fn(async (..._args: any[]) => undefined);
      renderCheatModal({ inspection: { ...inspect, total_entries: controls.length, controls, ...overrides.table } as any, onApplied, ...overrides.props });
      await screen.findByTestId(`cheat-row-${controls.at(-1).id}`);
      return {
        apply: async () => {
          fireEvent.click(screen.getByRole("button", { name: "Apply" }));
          await waitFor(() => expect(onApplied).toHaveBeenCalled());
          const sent: any[] = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
          return { sent, remembered: onApplied.mock.calls.at(-1)![0] as any[] };
        },
      };
    }

    it("never switches a record that only attaches Cheat Engine back on, and leaves its own switch working", async () => {
      // It opens the game by name, which can take Cheat Engine off the exact
      // process it was given, and it was sent from behind Scripts, unseen.
      const controls = [script(1, ["Attach"], { attach_only: true }), script(2, ["Other"]), script(3, ["Fly"])];
      const remembered = { props: { rememberedPreferences: [{ record_id: 1, active: true, value: null }] } };
      const first = await open(controls, [reads(1, false), reads(2, false), reads(3, false)], remembered);
      expect(screen.queryByTestId("cheats-remembered-offered")).toBeNull();
      expect(screen.queryByTestId("cheat-row-1")).toBeNull();
      press(3);
      expect((await first.apply()).sent.map((one) => [one.record_id, one.active])).toEqual([[3, true]]);
      cleanup();

      const second = await open(controls, [reads(1, false), reads(2, false), reads(3, false)], remembered);
      fireEvent.click(within(screen.getByTestId("show-scripts")).getByTestId("toggle"));
      press(1);
      const { sent, remembered: kept } = await second.apply();
      expect(sent.map((one) => [one.record_id, one.active])).toEqual([[1, true]]);
      expect(kept).toEqual([{ record_id: 1, active: true, value: null }]);
    });

    // 1 is the flag, 2 allocates it, 3 is a cheat of its own applied beside it.
    const beside = [flag(1, ["bGod"], { owner_script_id: 2 }), script(2, ["Allocate"]), script(3, ["Fly"])];
    const inside = [flag(1, ["Allocate", "bGod"], { owner_script_id: 2 }), script(2, ["Allocate"]), script(3, ["Fly"])];
    const nameless = [flag(1, ["bGod"]), script(2, ["Allocate"]), script(3, ["Fly"])];
    const own = [flag(1, ["bGod"]), script(3, ["Fly"])];
    it.each([
      ["reads nothing, its script off", beside, [reads(1, false, "??"), reads(2, false), reads(3, false)]],
      ["reads what its script left behind", beside, [reads(1, false, "1"), reads(2, false), reads(3, false)]],
      ["stands inside a script that is off", inside, [reads(1, false, "1"), reads(2, false), reads(3, false)]],
      ["is missing under a script that is off", inside, [missing(1), reads(2, false), reads(3, false)]],
      ["is allocated by a script nothing names, with none running", nameless, [reads(1, false, "1"), reads(2, false), reads(3, false)]],
      ["reads nothing although its script runs", beside, [reads(1, false, "??"), reads(2, true), reads(3, false)]],
      ["reads nothing in the game's own memory", own, [reads(1, false, "??"), reads(3, false)]],
    ])("writes no off key and remembers none where it %s", async (_name, controls, results) => {
      for (const switch_off_is_safe of [true, false]) {
        const table = controls.map((control) => control.id === 1 ? { ...control, switch_off_is_safe } : control);
        const screenOf = await open(table, results, {
          props: { rememberedPreferences: [{ record_id: 1, active: true, value: "1" }] },
          table: { script_switch_ids: controls === own ? [] : [1] },
        });
        await screen.findByTestId("cheats-remembered-offered");
        press(1);
        press(3);
        const { sent, remembered } = await screenOf.apply();
        expect(sent.find((one) => one.record_id === 3)).toMatchObject({ active: true });
        const turnedDown = sent.find((one) => one.record_id === 1);
        expect([turnedDown?.active ?? false, turnedDown?.value ?? null, turnedDown?.switch_values ?? null]).toEqual([false, null, null]);
        expect(remembered.find((one) => one.record_id === 1)).toEqual({ record_id: 1, active: false, value: null });
        cleanup();
      }
    });

    it.each([
      ["under a script that runs", beside, [reads(1, false, "1"), reads(2, true), reads(3, false)]],
      ["in the game's own memory", own, [reads(1, false, "1"), reads(3, false)]],
      ["where one script runs and nothing says whose it is", nameless, [reads(1, false, "1"), reads(2, true), reads(3, false)]],
    ])("still puts right one the game holds on %s", async (_name, controls, results) => {
      const screenOf = await open(controls, results, {
        props: { rememberedPreferences: [{ record_id: 1, active: true, value: "1" }] },
        table: { script_switch_ids: controls === own ? [] : [1] },
      });
      await screen.findByTestId("cheats-remembered-offered");
      press(1);
      expect((await screenOf.apply()).sent).toEqual([
        expect.objectContaining({ record_id: 1, active: false, switch_values: { on: "1", off: "0" } })]);
    });

    it("sends and remembers nothing for a switch pressed on and back, so a bit of the game stays as it is", async () => {
      // An item unlocked reads 1 and is not on. Written off under another cheat
      // it was lost, and remembered it was Disable all's to write off later.
      const screenOf = await open(own, [reads(1, false, "1"), reads(3, false)], { props: {} });
      press(1);
      press(1);
      press(3);
      const { sent, remembered } = await screenOf.apply();
      expect(sent.map((one) => one.record_id)).toEqual([3]);
      expect(remembered).toEqual([{ record_id: 3, active: true, value: null }]);
    });

    it("sends nothing for a cheat that is on pressed off and back, and the off of one left off", async () => {
      const first = await open(own, [reads(1, true, "1"), reads(3, false)], { props: {} });
      press(1);
      press(1);
      press(3);
      expect((await first.apply()).sent.map((one) => one.record_id)).toEqual([3]);
      cleanup();

      const second = await open(own, [reads(1, true, "1"), reads(3, false)], { props: {} });
      press(1);
      const { sent, remembered } = await second.apply();
      expect(sent).toEqual([expect.objectContaining({ record_id: 1, active: false, switch_values: { on: "1", off: "0" } })]);
      expect(sent[0].stands_on).toBeUndefined();
      expect(remembered[0]).toMatchObject({ record_id: 1, active: false });
    });

    it.each([
      ["remembered off", { rememberedPreferences: [{ record_id: 1, active: false, value: null }] }],
      ["set for startup", { startupPreferences: [{ record_id: 1, active: false, value: null }] }],
      ["given a value", { configuredValues: [{ record_id: 1, value: "1" }] }],
    ])("still applies a switch pressed on and back that was %s before", async (_name, props) => {
      const screenOf = await open(own, [reads(1, false, "1"), reads(3, false)], { props });
      press(1);
      press(1);
      press(3);
      expect((await screenOf.apply()).sent.find((one) => one.record_id === 1)).toMatchObject({ active: false });
    });

    it("still applies a switch pressed on and back after a failed Apply nothing could be read back from", async () => {
      const screenOf = await open(own, [reads(1, false, "1"), reads(3, false)], { props: {} });
      const answer = runtimeClient.applyRuntimeSelection.getMockImplementation()!;
      runtimeClient.applyRuntimeSelection.mockImplementationOnce(async () => {
        runtimeClient.queryRuntimeControlsPartial.mockRejectedValueOnce(new Error("no answer"));
        throw new Error("the bridge stopped answering");
      });
      press(1);
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      await screen.findByText(/the bridge stopped answering/);
      runtimeClient.applyRuntimeSelection.mockImplementation(answer);
      press(1);
      expect((await screenOf.apply()).sent).toEqual([expect.objectContaining({ record_id: 1, active: false })]);
    });

    it("asks about no script that cannot be addressed, and switches the cheat off as it was switched on", async () => {
      // Another record answers to its ID, so it is not among the controls and
      // the backend refuses a call that names it.
      const lost = (structure: string[]) => flag(1, structure, { owner_script_id: 9 });
      for (const [controls, stands_on] of [
        [[lost(["bGod"]), script(2, ["Outer"])], undefined], [[lost(["Outer", "bGod"]), script(2, ["Outer"])], { scripts: [2], any: false }],
      ] as const) {
        const screenOf = await open(controls as any, [reads(1, true, "1"), reads(2, true)], {
          props: { rememberedPreferences: [{ record_id: 2, active: true, value: null }] }, table: { script_switch_ids: [1] } });
        press(1);
        const mine = (await screenOf.apply()).sent.find((one) => one.record_id === 1);
        expect(mine).toMatchObject({ active: false, switch_values: { on: "1", off: "0" } });
        expect(mine.stands_on).toEqual(stands_on);
        cleanup();
      }
    });

    it("says which scripts hold the address of what goes off, and remembers no key that was not written", async () => {
      for (const [controls, stands_on] of [
        [beside, { scripts: [2], any: false }], [inside, { scripts: [2], any: false }], [nameless, { scripts: [2, 3], any: true }],
      ] as const) {
        const screenOf = await open(controls as any[], [reads(1, true, "1"), reads(2, true), reads(3, true)], {
          // The script was chosen by hand, so it stays on.
          props: { rememberedPreferences: [{ record_id: 2, active: true, value: null }] }, table: { script_switch_ids: [1] } });
        const answer = runtimeClient.applyRuntimeSelection.getMockImplementation()!;
        runtimeClient.applyRuntimeSelection.mockImplementation(async (...args: any[]) => ({ ...await answer(...args), offNotWritten: [1] }));
        press(1);
        const { sent, remembered } = await screenOf.apply();
        expect(sent.find((one) => one.record_id === 1)).toMatchObject({ active: false, stands_on });
        expect(remembered.find((one) => one.record_id === 1)).toEqual({ record_id: 1, active: false, value: null });
        cleanup();
      }
    });

    describe("after an Apply that was not saved", () => {
      /** The game as it is written to, and a save refused as often as given. */
      async function openHolding(was: boolean, refusals: number, props: Record<string, any> = {}) {
        const onApplied = vi.fn(async (..._args: any[]): Promise<any> => undefined);
        for (let at = 0; at < refusals; at += 1) onApplied.mockRejectedValueOnce(new Error("could not be saved"));
        await open(own, [reads(1, was, was ? "1" : "0"), reads(3, false)], {
          props: { rememberedPreferences: [{ record_id: 1, active: was, value: was ? "1" : null }], onApplied, ...props } });
        const game = new Map([[1, reads(1, was, was ? "1" : "0")], [3, reads(3, false)]]);
        const answer = () => ({ envelope: liveRuntime(), results: [...game.values()], unavailable: [] });
        const failing = new Set<number>();
        runtimeClient.queryRuntimeControlsPartial.mockImplementation(async () => answer());
        runtimeClient.applyRuntimeSelection.mockReset();
        runtimeClient.applyRuntimeSelection.mockImplementation(async (_app: number, desired: any[]) => {
          for (const one of desired) {
            if (failing.delete(one.record_id)) throw new Error("the game refused it");
            game.set(one.record_id, reads(one.record_id, one.active, one.record_id === 1 ? (one.active ? "1" : "0") : null));
          }
          return answer();
        });
        const pressApply = () => fireEvent.click(screen.getByRole("button", { name: "Apply" }));
        const sent = () => runtimeClient.applyRuntimeSelection.mock.calls.map((call: any) => call[1].map((one: any) => one.record_id));
        const saved = (at: number) => onApplied.mock.calls[at][0].find((one: any) => one.record_id === 1);
        return { onApplied, pressApply, sent, saved, failing };
      }

      it.each([[true, "off"], [false, "on"]])("saves what it did when pressed again, writing nothing twice (was on=%s, goes %s)", async (was) => {
        const { onApplied, pressApply, sent, saved } = await openHolding(was, 1);
        press(1);
        pressApply();
        await screen.findByText(/could not be saved/);
        expect(screen.getByText(/Press Apply again to save what is on now for this table/)).toBeTruthy();

        pressApply();
        await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(2));
        expect(sent()).toEqual([[1], []]);
        expect(saved(0)).toMatchObject({ active: !was, value: was ? "0" : "1" });
        expect(onApplied.mock.calls[1][0]).toEqual(onApplied.mock.calls[0][0]);
        // It is the press that switched it, and is reported as one.
        expect(onApplied.mock.calls[1][3]).toBe(false);
        await waitFor(() => expect(screen.queryByText(/Press Apply again/)).toBeNull());
      });

      it("adds what was changed since, and lets it be changed back", async () => {
        const { onApplied, pressApply, sent, saved } = await openHolding(true, 2);
        press(1);
        pressApply();
        await screen.findByText(/could not be saved/);
        press(3);
        pressApply();
        await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(2));
        await screen.findByText(/could not be saved/);
        expect(saved(1)).toMatchObject({ active: false });
        expect(onApplied.mock.calls[1][0]).toContainEqual({ record_id: 3, active: true, value: null });

        press(1);
        pressApply();
        await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(3));
        expect(sent()).toEqual([[1], [3], [1]]);
        expect(saved(2)).toEqual({ record_id: 1, active: true, value: "1" });
        expect(onApplied.mock.calls[2][0]).toContainEqual({ record_id: 3, active: true, value: null });
      });

      it("saves what a press that failed part way did change, and not the rest", async () => {
        // 3 was on last time, so it is asked for again and stays asked for.
        const { onApplied, pressApply, sent, saved, failing } = await openHolding(true, 0, {
          rememberedPreferences: [{ record_id: 1, active: true, value: "1" }, { record_id: 3, active: true, value: null }] });
        failing.add(3);
        press(1);
        pressApply();
        await screen.findByText(/the game refused it/);
        expect(onApplied).not.toHaveBeenCalled();

        pressApply();
        await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
        expect(sent().at(-1)).toEqual([]);
        expect(saved(0)).toMatchObject({ active: false });
        expect(onApplied.mock.calls[0][0]).toContainEqual({ record_id: 3, active: true, value: null });
      });

      it("still names what was refused once it is saved", async () => {
        const { onApplied, pressApply, sent } = await openHolding(true, 1);
        const refused = [{ record_id: 3, label: "Fly", reason: "it went straight back off" }];
        const answer = runtimeClient.applyRuntimeSelection.getMockImplementation()!;
        runtimeClient.applyRuntimeSelection.mockImplementationOnce(async (app: number, desired: any[]) =>
          ({ ...await answer(app, desired.filter((one) => one.record_id !== 3)), refused }));
        press(1);
        press(3);
        pressApply();
        await screen.findByText(/could not be saved/);
        pressApply();
        await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(2));
        expect(sent().at(-1)).toEqual([]);
        expect(onApplied.mock.calls[0][4]).toHaveLength(1);
        expect(onApplied.mock.calls[1][4]).toEqual(onApplied.mock.calls[0][4]);
      });

      it("asks before closing for as long as it is not saved", async () => {
        const onCancel = vi.fn();
        const { onApplied, pressApply } = await openHolding(true, 2, { onCancel });
        press(1);
        pressApply();
        await screen.findByText(/could not be saved/);
        // The second press writes nothing to the game and saves nothing either.
        pressApply();
        await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(2));
        await screen.findByText(/could not be saved/);
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await screen.findByRole("button", { name: "Keep editing" })).toBeTruthy();
        expect(onCancel).not.toHaveBeenCalled();
      });
    });

    const amount = (structure: string[], more: Record<string, unknown> = {}) => ({
      ...flag(1, structure, more), kind: "value", dropdown_values: [], switch_on_value: null });
    // 2 allocates the setting, wherever the table files it; 4 is a cheat inside 2.
    const nested = [amount(["Allocate", "Amount"]), script(2, ["Allocate"]), flag(4, ["Allocate", "bGod"], { owner_script_id: 2 })];
    const detached = [amount(["Outer", "Amount"], { owner_script_id: 2 }), script(5, ["Outer"]), script(2, ["Allocate"]), flag(4, ["Allocate", "bGod"], { owner_script_id: 2 })];
    const settings: [string, any[], any[]][] = [
      ["missing", nested, [missing(1), reads(2, false), missing(4)]],
      ["at what its script left behind", nested, [reads(1, false, "8"), reads(2, false), reads(4, false, "0")]],
      ["filed inside another script", detached, [reads(1, false, "3"), reads(5, true), reads(2, false), reads(4, false, "0")]],
    ];
    it.each(settings)("writes a setting edited beside its unticked switch once, after its script has run: %s", async (_name, controls, results) => {
      for (const offered of [true, false]) {
        const screenOf = await open(controls, results, {
          props: { rememberedPreferences: offered ? [{ record_id: 1, active: true, value: "3" }] : [], configuredValues: [{ record_id: 1, value: "3" }] },
        });
        // Offered it is on already; otherwise pressed on and back off again.
        if (!offered) press(1);
        press(1);
        const row = within(screen.getByTestId("cheat-row-1"));
        if (!row.queryByLabelText("Value")) await revealDetails(row);
        fireEvent.change(row.getByLabelText("Value"), { target: { value: "8" } });
        press(4);
        const { sent, remembered } = await screenOf.apply();
        const mine = sent.filter((one) => one.record_id === 1);
        expect(mine).toEqual([expect.objectContaining({ record_id: 1, active: null, value: "8", after: [2] })]);
        expect(mine[0].before).toBeUndefined();
        expect(mine[0].requires_active).toEqual(controls === detached ? [5] : undefined);
        expect(remembered.find((one) => one.record_id === 1)).toMatchObject({ active: false });
        cleanup();
      }
    });

    it("releases a cheat that is on and writes its new setting after the script started for it", async () => {
      const screenOf = await open(detached, [reads(1, true, "3"), reads(5, true), reads(2, false), reads(4, false, "0")],
        // Outer was chosen by hand, so it stays on with nothing under it on.
        { props: { rememberedPreferences: [{ record_id: 5, active: true, value: null }] } });
      press(1);
      const row = within(screen.getByTestId("cheat-row-1"));
      if (!row.queryByLabelText("Value")) await revealDetails(row);
      fireEvent.change(row.getByLabelText("Value"), { target: { value: "8" } });
      press(4);
      expect((await screenOf.apply()).sent.filter((one) => one.record_id === 1)).toEqual([
        expect.objectContaining({ active: false, value: "8", after: [2] })]);
    });
  });

  it("starts the script that allocates a cheat filed outside it, chosen by itself", async () => {
    // Chosen alone, the cheat went on at an address nothing had allocated yet.
    const script = (id: number, structure: string[]) => ({
      id, description: structure.at(-1), path: structure, structure, variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    });
    const owned = {
      id: 502, description: "bGod", path: ["bGod"], structure: ["bGod"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: "0", switch_off_is_safe: true, owner_script_id: 501,
    };
    const controls = [script(500, ["Setup"]), script(501, ["Setup", "Allocate"]), owned];
    const results = (on: boolean) => [500, 501, 502].map((record_id) => ({
      generation: 1, record_id, ok: true, active: on, value: record_id === 502 ? (on ? "1" : "??") : null, error: null,
    }));
    for (const [running, expected] of [[false, [500, 501, 502]], [true, [502]]] as [boolean, number[]][]) {
      const live = liveRuntime();
      const read = results(running).map((result) => result.record_id === 502 ? { ...result, active: false } : result);
      live.status.results = read;
      api.getRuntimeStatus.mockResolvedValue(live);
      runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: read });
      runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results: read });
      runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: read, unavailable: [] });
      renderCheatModal({ inspection: { ...inspect, total_entries: 3, controls } as any });

      const row = await screen.findByTestId("cheat-row-502");
      fireEvent.click(within(row).getByTestId("toggle"));
      await revealDetails(within(row));
      expect(within(row).queryByText("Also switches on \u201cAllocate\u201d.") !== null).toBe(!running);
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));

      await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
      const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
      expect(sent.filter((state: any) => state.active === true).map((state: any) => state.record_id)).toEqual(expected);
      if (!running) expect(sent.find((state: any) => state.record_id === 502)).toMatchObject({ after: [501] });
      cleanup();
      runtimeClient.applyRuntimeSelection.mockClear();
    }
  });

  it("switches a cheat filed outside its script off ahead of it, and lets the script go", async () => {
    const script = {
      id: 501, description: "Allocate", path: ["Setup", "Allocate"], structure: ["Setup", "Allocate"], variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    };
    const owned = {
      id: 502, description: "bGod", path: ["bGod"], structure: ["bGod"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: "0", switch_off_is_safe: true, owner_script_id: 501,
    };
    const results = [501, 502].map((record_id) => ({ generation: 1, record_id, ok: true, active: true, value: record_id === 502 ? "1" : null, error: null }));
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    renderCheatModal({ inspection: { ...inspect, total_entries: 2, controls: [script, owned] } as any });

    fireEvent.click(within(await screen.findByTestId("cheat-row-502")).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const byId = new Map(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1].map((state: any) => [state.record_id, state]));
    expect(byId.get(502)).toMatchObject({ active: false, before: 501 });
    expect(byId.get(501)).toMatchObject({ active: false });
  });

  it("writes nothing into the game for a value stored against a script that is off", async () => {
    // Measured on the device: the reader pinned two cheats, switched nothing on
    // and typed a value, and Apply came back with an error naming a flag they
    // had never seen. Every enclosing script in the table was treated as one
    // this press manages, so the flags under all of them were written to their
    // off keys - at addresses their scripts had not allocated yet. The value
    // the reader did type is a pre-game setting and was already deferred; the
    // press has nothing to send at all.
    const script = {
      id: 400, description: "Enable", path: ["Enable"], structure: ["Enable"], variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    };
    const damage = {
      id: 401, description: "fPlayerWeaponDamageMod", path: ["Enable", "fPlayerWeaponDamageMod"], structure: ["Enable", "fPlayerWeaponDamageMod"],
      variable_type: "Float", kind: "value", group_header: false, has_assembler_script: false,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    };
    const unasked = {
      id: 402, description: "bEnableVitalsDrainRateMod", path: ["Enable", "bEnableVitalsDrainRateMod"], structure: ["Enable", "bEnableVitalsDrainRateMod"],
      variable_type: "4 Bytes", kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: "1",
    };
    const live = liveRuntime();
    live.status.results = [
      { generation: 1, record_id: 400, ok: true, active: false, value: null, error: null },
      { generation: 1, record_id: 401, ok: true, active: false, value: null, error: null },
      { generation: 1, record_id: 402, ok: true, active: false, value: "0", error: null },
    ];
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: live, results: live.status.results, unavailable: [],
    });
    const onSaveConfiguredValues = vi.fn().mockResolvedValue(undefined);
    renderCheatModal({
      inspection: { ...inspect, total_entries: 3, controls: [script, damage, unasked] } as any,
      onSaveConfiguredValues,
    });

    const row = await screen.findByTestId("cheat-row-401");
    fireEvent.click(within(row).getByRole("button", { name: "More" }));
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    // The value is kept for the next time this table is loaded, and the game is
    // not touched: nothing is sent, so nothing can read back as missing.
    await waitFor(() => expect(onSaveConfiguredValues).toHaveBeenCalledWith([{ record_id: 401, value: "4" }]));
    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    expect(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1]).toEqual([]);
  });

  it("offers the list alone, and the free field behind one press", async () => {
    // A list Cheat Engine does not mark read-only accepts any value, so the
    // field has to stay reachable for one. Beside every list it was a second
    // control on a row that needed one, which is the clutter drawing switches as
    // switches exists to remove.
    const picker = {
      id: 305, description: "Weapon", path: ["Weapon"], structure: ["Weapon"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Pistol"], ["1", "Rifle"]], dropdown_read_only: false,
    };
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(), results: [{ record_id: 305, ok: true, active: false, value: "0" }], unavailable: [],
    });
    renderCheatModal({ inspection: { ...inspect, total_entries: 1, controls: [picker] } as any });

    fireEvent.click(await screen.findByRole("button", { name: "More" }));
    expect(screen.getByLabelText("Value")).toBeTruthy();
    expect(screen.queryByLabelText("Custom value")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Type a value instead" }));

    // And the press is gone with it: the field it opens is the answer.
    expect(screen.getByLabelText("Custom value")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Type a value instead" })).toBeNull();
  });

  it("shows the field and no list for a list with one entry", async () => {
    // 332 records in the corpus declare a single value. That is a control with
    // nothing to choose from, and what the record actually has is a value.
    const single = {
      id: 306, description: "Item", path: ["Item"], structure: ["Item"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["7", "Medkit"]], dropdown_read_only: false,
    };
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(), results: [{ record_id: 306, ok: true, active: false, value: "7" }], unavailable: [],
    });
    renderCheatModal({ inspection: { ...inspect, total_entries: 1, controls: [single] } as any });

    fireEvent.click(await screen.findByRole("button", { name: "More" }));
    // The field, labelled as a value rather than as a custom one: there is no
    // list beside it for it to be custom to.
    const field = screen.getByLabelText("Value");
    expect(field.tagName).toBe("INPUT");
    expect(screen.queryByLabelText("Custom value")).toBeNull();
    expect(screen.queryByRole("button", { name: "Type a value instead" })).toBeNull();
  });

  it("keeps the one entry a read-only list declares, which is all that record may be", async () => {
    // The field is what replaces a list of one, and a read-only record has no
    // field: taking its list away left the row with no control at all.
    const single = {
      id: 308, description: "Mode", path: ["Mode"], structure: ["Mode"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["3", "Hardcore"]], dropdown_read_only: true,
    };
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(), results: [{ record_id: 308, ok: true, active: false, value: "3" }], unavailable: [],
    });
    renderCheatModal({ inspection: { ...inspect, total_entries: 1, controls: [single] } as any });

    fireEvent.click(await screen.findByRole("button", { name: "More" }));
    expect(screen.queryByLabelText("Value")).toBeNull();
    expect(screen.getByText(/^Hardcore\. The only one this record takes/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Type a value instead" })).toBeNull();
  });

  it("writes the only entry of a read-only list with the toggle, whatever the game held", async () => {
    const single = {
      id: 308, description: "Mode", path: ["Mode"], structure: ["Mode"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["3", "Hardcore"]], dropdown_read_only: true, declared_default: null, switch_on_value: null,
    };
    const live = liveRuntime();
    const results = [{ generation: 1, record_id: 308, ok: true, active: false, value: "1", error: null }];
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
    renderCheatModal({ inspection: { ...inspect, total_entries: 1, controls: [single] } as any });

    fireEvent.click(within(await screen.findByTestId("cheat-row-308")).getByTestId("toggle"));
    // Nothing to fill in, so the press opens no editor.
    expect(screen.queryByRole("button", { name: "Less" })).toBeNull();
    expect(screen.getByTestId("cheat-row-308").textContent).toContain("= 3");
    // Taken back, it leaves nothing staged to be written on its own.
    fireEvent.click(within(screen.getByTestId("cheat-row-308")).getByTestId("toggle"));
    expect(screen.getByTestId("cheat-row-308").textContent).toContain("= 1");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1]).toEqual([]);

    cleanup();
    renderCheatModal({ inspection: { ...inspect, total_entries: 1, controls: [single] } as any });
    fireEvent.click(within(await screen.findByTestId("cheat-row-308")).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(2));
    expect(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1]).toEqual([
      expect.objectContaining({ record_id: 308, active: true, value: "3" }),
    ]);
  });

  it("writes the only entry of a read-only list for a cheat offered from last time too", async () => {
    const single = {
      id: 308, description: "Mode", path: ["Mode"], structure: ["Mode"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["3", "Hardcore"]], dropdown_read_only: true, declared_default: null, switch_on_value: null,
    };
    const live = liveRuntime();
    const results = [{ generation: 1, record_id: 308, ok: true, active: false, value: "1", error: null }];
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
    const onCancel = vi.fn();
    renderCheatModal({
      inspection: { ...inspect, total_entries: 1, controls: [single] } as any,
      onCancel,
      rememberedPreferences: [{ record_id: 308, active: true, value: null }],
    });

    await screen.findByTestId("cheats-remembered-offered");
    expect(screen.getByTestId("cheat-row-308").textContent).toContain("= 3");
    // Left as it was, it is still an offer and not an edit to ask about.
    fireEvent.click(screen.getByRole("button", { name: "Controller Back" }));
    expect(screen.queryByTestId("unsaved-prompt")).toBeNull();
    expect(onCancel).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1]).toEqual([
      expect.objectContaining({ record_id: 308, active: true, value: "3" }),
    ]);
  });

  it("leaves nothing to be written for a cheat of one value once it is off again", async () => {
    // The one entry went into the saved settings with the press, as if it had
    // been typed, and switching the cheat off left it there: the next start of
    // the script wrote it for a cheat that was off, and no field could drop it.
    const script = {
      id: 1, description: "Enable", path: ["Enable"], structure: ["Enable"], variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false, declared_default: null,
    };
    const single = {
      id: 308, description: "Mode", path: ["Enable", "Mode"], structure: ["Enable", "Mode"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["3", "Hardcore"]], dropdown_read_only: true, declared_default: null, switch_on_value: null,
    };
    const sibling = { ...single, id: 309, description: "Speed", path: ["Enable", "Speed"], structure: ["Enable", "Speed"], kind: "value", dropdown_values: [], dropdown_read_only: false };
    const controls = [script, single, sibling];
    const live = liveRuntime();
    const held = new Map<number, { active: boolean; value: string | null }>([
      [1, { active: true, value: null }], [308, { active: false, value: "1" }], [309, { active: true, value: "7" }],
    ]);
    const read = () => [...held].map(([record_id, state]) => ({ generation: 1, record_id, ok: true, ...state, error: null }));
    runtimeClient.queryRuntimeControlsPartial.mockImplementation(async () => ({ envelope: live, results: read(), unavailable: [] }));
    runtimeClient.applyRuntimeSelection.mockImplementation(async (_app: number, desired: any[]) => {
      for (const { record_id, active, value } of desired) {
        held.set(record_id, { active: active ?? held.get(record_id)!.active, value: value ?? held.get(record_id)!.value });
      }
      return { envelope: live, results: read() };
    });
    const onSaveConfiguredValues = vi.fn().mockResolvedValue(undefined);
    const onApplied = vi.fn().mockResolvedValue(undefined);
    renderCheatModal({ inspection: { ...inspect, total_entries: 3, controls } as any, onSaveConfiguredValues, onApplied });
    const press = async (id: number, times: number) => {
      fireEvent.click(within(await screen.findByTestId(`cheat-row-${id}`)).getByTestId("toggle"));
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(times));
    };

    await press(308, 1);
    expect(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1]).toEqual([expect.objectContaining({ record_id: 308, active: true, value: "3" })]);
    expect(onApplied.mock.calls[0][0]).toEqual([{ record_id: 308, active: true, value: "3" }]);
    await press(308, 2);
    expect(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1]).toEqual([expect.objectContaining({ record_id: 308, active: false, value: null })]);
    expect(onSaveConfiguredValues).not.toHaveBeenCalled();

    // The script comes down and starts again around it. One saved before this
    // was drawn as a toggle alone is no answer once that toggle has been used.
    const off = onApplied.mock.calls[1][0];
    expect(off).toEqual([expect.objectContaining({ record_id: 308, active: false })]);
    for (const [configured, remembered, written] of [
      [[], off, []], [[{ record_id: 308, value: "3" }], off, []],
      [[{ record_id: 308, value: "3" }], [], [expect.objectContaining({ record_id: 308, active: null, value: "3" })]],
    ]) {
      cleanup();
      held.set(1, { active: false, value: null });
      held.set(309, { active: false, value: "7" });
      onApplied.mockClear();
      renderCheatModal({
        inspection: { ...inspect, total_entries: 3, controls } as any, onSaveConfiguredValues, onApplied,
        rememberedPreferences: remembered, configuredValues: configured,
      });
      await press(309, 1);
      const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
      expect(sent.map((item: any) => item.record_id)).toEqual(expect.arrayContaining([1, 309]));
      expect(sent.filter((item: any) => item.record_id === 308)).toEqual(written);
    }
  });

  it("does not offer a cheat frozen at the off number typed for it, and keeps it so", async () => {
    // Freezing a flag at 0 is how such a cheat was kept off while its record had
    // a field. Offered as one left on, Apply of anything else switched it on
    // and took the number's place in what is remembered.
    const flag = (id: number, name: string) => ({ ...storedSwitch("code", [], "1", "0"), id, description: name, path: [name], structure: [name] });
    const results = [320, 321].map((record_id) => ({ generation: 1, record_id, ok: true, active: false, value: "0", error: null }));
    const live = liveRuntime();
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
    const open = (value: string | null, configured: string, onApplied = vi.fn().mockResolvedValue(undefined)) => {
      renderCheatModal({
        onApplied, rememberedPreferences: [{ record_id: 320, active: true, value }], configuredValues: [{ record_id: 320, value: configured }],
        inspection: { ...inspect, total_entries: 2, controls: [flag(320, "God"), flag(321, "Ammo")] } as any,
      });
      return onApplied;
    };
    const press = async (id: number) => fireEvent.click(within(await screen.findByTestId(`cheat-row-${id}`)).getByTestId("toggle"));
    const apply = async (onApplied: any) => {
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
      return runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
    };

    // Remembered as Cheat Engine read it back, which pads and points a number.
    for (const value of ["0", null, "00000000", "0.0"]) {
      const onApplied = open(value, "0");
      await press(321);
      expect(screen.queryByTestId("cheats-remembered-offered")).toBeNull();
      expect(await apply(onApplied)).toEqual([expect.objectContaining({ record_id: 321, active: true })]);
      expect(onApplied.mock.calls[0][0]).toContainEqual({ record_id: 320, active: true, value });
      cleanup();
    }
    // Its own toggle is the later answer.
    const used = open("0", "0");
    await press(320);
    expect(await apply(used)).toEqual([expect.objectContaining({ record_id: 320, active: true, switch_values: { on: "1", off: "0" } })]);
    cleanup();
    // Left on by its toggle, or typed on, it is offered like any other.
    for (const [value, configured] of [["1", "0"], ["1", "1"], [null, "1"], ["00000001", "0"]] as [string | null, string][]) {
      open(value, configured);
      await screen.findByTestId("cheats-remembered-offered");
      cleanup();
    }
  });

  const storedSwitch = (source: string, values: [string, string][], on: string, off: string) => ({
    id: 320, description: "God", path: ["God"], structure: ["God"], variable_type: "4 Bytes",
    kind: values.length > 0 ? "dropdown" : "value", group_header: false, has_assembler_script: false,
    dropdown_values: values, dropdown_read_only: false, declared_default: null,
    switch_on_value: on, switch_off_value: off, switch_source: source,
  });
  const inverted: [string, string][] = [["1", "Disabled"], ["0", "Enabled"]];

  it.each([
    ["list", inverted, "0", "1"], ["link", inverted, "0", "1"], ["bit", [], "1", "0"], ["code", [], "1", "0"],
  ] as [string, [string, string][], string, string][])(
    "remembers the key of a %s switch set with nothing running", async (source, values, on, off) => {
      for (const [remembered, configured] of [
        [[], []],
        [[{ record_id: 320, active: false, value: off }], []],
        // Typed while the record still had a field.
        [[{ record_id: 320, active: false, value: off }], [{ record_id: 320, value: off }]],
      ]) {
        const onApplied = vi.fn().mockResolvedValue(undefined);
        renderCheatModal({
          live: false, onApplied, rememberedPreferences: remembered, configuredValues: configured,
          inspection: { ...inspect, total_entries: 1, controls: [storedSwitch(source, values, on, off)] } as any,
        });
        const toggle = () => within(screen.getByTestId("cheat-row-320")).getByTestId("toggle");
        await screen.findByTestId("cheat-row-320");
        fireEvent.click(toggle());
        fireEvent.click(screen.getByRole("button", { name: "Apply" }));
        await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
        expect(onApplied.mock.calls[0][0]).toEqual([{ record_id: 320, active: true, value: on }]);

        fireEvent.click(toggle());
        fireEvent.click(screen.getByRole("button", { name: "Apply" }));
        await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(2));
        expect(onApplied.mock.calls[1][0]).toEqual([{ record_id: 320, active: false, value: off }]);
        cleanup();
      }
    });

  it("drops every field cleared in one Apply, not only the first one changed", async () => {
    const field = (id: number) => ({
      id, description: `Stat ${id}`, path: [`Stat ${id}`], structure: [`Stat ${id}`], variable_type: "4 Bytes",
      kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false,
    });
    const apply = async (typed: Record<number, string>) => {
      const onSaveConfiguredValues = vi.fn().mockResolvedValue(undefined);
      renderCheatModal({
        live: false, onSaveConfiguredValues,
        configuredValues: [331, 332, 333].map((record_id) => ({ record_id, value: "5" })),
        inspection: { ...inspect, total_entries: 3, controls: [331, 332, 333].map(field) } as any,
      });
      for (const [id, value] of Object.entries(typed)) {
        fireEvent.click(within(await screen.findByTestId(`cheat-row-${id}`)).getByRole("button", { name: "More" }));
        fireEvent.change(screen.getByLabelText("Value"), { target: { value } });
      }
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      await waitFor(() => expect(onSaveConfiguredValues).toHaveBeenCalledTimes(1));
      cleanup();
      return onSaveConfiguredValues.mock.calls[0][0];
    };

    expect(await apply({ 331: "", 332: "" })).toEqual([{ record_id: 333, value: "5" }]);
    expect(await apply({ 331: "7", 332: "" })).toEqual([{ record_id: 331, value: "7" }, { record_id: 333, value: "5" }]);
  });

  it.each(["Configure cheats", "the panel"])(
    "holds off a default from %s whose typed value is never written, and writes one that is", async (where) => {
      const script = {
        id: 500, description: "Enable", path: ["Enable"], structure: ["Enable"], variable_type: "Auto Assembler Script",
        kind: "script", group_header: false, has_assembler_script: true,
        dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
      };
      const flag = (id: number, structure: string[], more: Record<string, unknown> = {}) => ({
        id, description: structure.at(-1), path: structure, structure, variable_type: "4 Bytes",
        kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false,
        switch_on_value: "1", switch_off_value: "0", switch_source: "code",
        declared_default: "1", switch_off_is_safe: true, owner_script_id: 500, ...more,
      });
      const pair: [string, string][] = [["0", "Disabled"], ["1", "Enabled"]];
      const controls = [
        script,
        // Beside its script, where nothing typed is written whatever it says.
        flag(501, ["bBeside"]), flag(502, ["bRisky"], { switch_off_is_safe: false }),
        // A value its list no longer takes, and one it does.
        flag(503, ["Enable", "bObsolete"], { kind: "dropdown", dropdown_values: pair, dropdown_read_only: true, switch_source: "link" }),
        flag(504, ["Enable", "bTyped"]),
      ];
      const configured = [
        { record_id: 501, value: "0" }, { record_id: 502, value: "0" }, { record_id: 503, value: "7" }, { record_id: 504, value: "1" },
      ];
      const results = controls.map(({ id }) => ({ generation: 1, record_id: id, ok: true, active: false, value: id === 500 ? null : "1", error: null }));
      const live = liveRuntime();
      live.status.results = results;
      api.getRuntimeStatus.mockResolvedValue(live);
      api.setRememberedCheats.mockResolvedValue({});
      runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
      runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
      runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
      const inspection = { ...inspect, total_entries: 5, controls };
      if (where === "the panel") {
        const snapshot = status(true);
        snapshot.profiles[0].pinned = [500];
        snapshot.profiles[0].configured_values = configured;
        api.getStatus.mockResolvedValue(snapshot);
        api.inspectTableSha.mockResolvedValue(inspection);
        renderContent();
        fireEvent.click(within(await screen.findByTestId("pinned-cheat-500")).getByTestId("toggle"));
      } else {
        renderCheatModal({ inspection: inspection as any, configuredValues: configured });
        fireEvent.click(within(await screen.findByTestId("show-scripts")).getByTestId("toggle"));
        fireEvent.click(within(await screen.findByTestId("cheat-row-500")).getByTestId("toggle"));
        fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      }

      await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
      const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
      expect(sent.map((state: any) => [state.record_id, state.value, state.held_off === true]).sort()).toEqual([
        [500, null, false], [501, "0", true], [503, "0", true], [504, "1", false],
      ]);
    });

  it("draws a flag the code proves as a switch, and says what the game holds", async () => {
    // Four records of this shape each drew a number field, and a script that
    // starts with them on left every row reading off over a running cheat.
    const flag = {
      id: 310, description: "Enable/Disable (1/0)", path: ["Enable/Disable (1/0)"], structure: ["Enable/Disable (1/0)"],
      variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false,
      dropdown_values: [], dropdown_read_only: false, declared_default: "1", switch_off_is_safe: true,
      switch_on_value: "1", switch_off_value: "0", switch_source: "code",
    };
    const live = liveRuntime();
    const results = [{ generation: 1, record_id: 310, ok: true, active: false, value: "1", error: null }];
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
    renderCheatModal({ inspection: { ...inspect, total_entries: 1, controls: [flag] } as any });

    const row = await screen.findByTestId("cheat-row-310");
    expect(row.textContent).toContain("on in the game");
    fireEvent.click(within(row).getByRole("button", { name: "More" }));
    expect(screen.queryByLabelText("Value")).toBeNull();
    // An edit waiting for Apply is expected to differ from the game.
    fireEvent.click(within(row).getAllByTestId("toggle")[0]);
    expect(screen.getByTestId("cheat-row-310").textContent).not.toContain("in the game");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    expect(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1]).toEqual([
      expect.objectContaining({ record_id: 310, active: true, switch_values: { on: "1", off: "0" } }),
    ]);
  });

  it("says a saved value a read-only list does not declare is never written", async () => {
    // Saved before the read-only mark was read, when every list took a typed
    // value. The field it was typed into is gone, so the row says why the value
    // does nothing, and choosing one of the list's own replaces it.
    const state = {
      id: 309, description: "State", path: ["State"], structure: ["State"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["-1", "Default"], ["0", "Unlocked"], ["1", "Locked"]], dropdown_read_only: true,
    };
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(), results: [{ record_id: 309, ok: true, active: false, value: "0" }], unavailable: [],
    });
    renderCheatModal({
      inspection: { ...inspect, total_entries: 1, controls: [state] } as any,
      configuredValues: [{ record_id: 309, value: "5" }],
    });

    fireEvent.click(await screen.findByRole("button", { name: "More" }));
    expect(screen.getByText("Saved value \u201c5\u201d is not one this list offers, so it is never written. Choosing one replaces it.")).toBeTruthy();
    expect(screen.queryByLabelText("Custom value")).toBeNull();
    // The row stands for what the game holds rather than for a value that is
    // never written.
    expect((screen.getByLabelText("Value") as HTMLSelectElement).value).toBe("0");
  });

  it("switches on a read-only list whose saved value it does not declare without writing what the game holds", async () => {
    // The saved 7 is not used, so the row stands for the game's 5, which the
    // list does not declare either; writing it back was refused, and with it
    // the whole Apply.
    const state = {
      id: 309, description: "State", path: ["State"], structure: ["State"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["-1", "Default"], ["0", "Unlocked"], ["1", "Locked"]], dropdown_read_only: true,
    };
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(), results: [{ record_id: 309, ok: true, active: false, value: "5" }], unavailable: [],
    });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    renderCheatModal({
      inspection: { ...inspect, total_entries: 1, controls: [state] } as any,
      configuredValues: [{ record_id: 309, value: "7" }],
    });

    fireEvent.click(within(await screen.findByTestId("cheat-row-309")).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1]).toEqual([
      expect.objectContaining({ record_id: 309, active: true, value: null }),
    ]);
  });

  it("keeps a value the list does not offer in front of the reader", async () => {
    // A record that allows free entry is for exactly this, and hiding what the
    // reader already set behind a press would hide their own answer.
    const picker = {
      id: 307, description: "Ammo", path: ["Ammo"], structure: ["Ammo"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Empty"], ["1", "Full"]], dropdown_read_only: false,
    };
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(), results: [{ record_id: 307, ok: true, active: false, value: "999" }], unavailable: [],
    });
    renderCheatModal({ inspection: { ...inspect, total_entries: 1, controls: [picker] } as any });

    fireEvent.click(await screen.findByRole("button", { name: "More" }));
    expect((screen.getByLabelText("Custom value") as HTMLInputElement).value).toBe("999");

    // And clearing it does not take the field away mid-edit: the reader is
    // typing in it, which is the same as having asked for it.
    fireEvent.change(screen.getByLabelText("Custom value"), { target: { value: "" } });
    expect(screen.getByLabelText("Custom value")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Custom value"), { target: { value: "5" } });
    expect((screen.getByLabelText("Custom value") as HTMLInputElement).value).toBe("5");
  });

  it("leaves a value list that fits the panel exactly as it was", async () => {
    const picker = {
      id: 301, description: "Difficulty", path: ["Difficulty"], structure: ["Difficulty"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Easy"], ["1", "Hard"]], dropdown_read_only: true,
    };
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(), results: [{ record_id: 301, ok: true, active: false, value: "0" }], unavailable: [],
    });
    renderCheatModal({ inspection: { ...inspect, total_entries: 1, controls: [picker] } as any });

    fireEvent.click(await screen.findByRole("button", { name: "More" }));
    expect((screen.getByLabelText("Value") as HTMLSelectElement).options.length).toBe(2);
    expect(screen.queryByLabelText("Find a value")).toBeNull();
  });

  it("waits in the header beside the Scripts toggle rather than in a row of its own", async () => {
    // The header exists before the controls do and has spare width on its
    // right. A spinner in a row under it moved the whole dialog down for the
    // length of the read and then let it jump back up.
    let settle: (value: any) => void = () => undefined;
    runtimeClient.queryRuntimeControlsPartial.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    renderCheatModal();

    const spinner = await screen.findByTestId("cheats-loading");
    expect(spinner.parentElement).toBe(screen.getByTestId("show-scripts").parentElement);
    await act(async () => {
      settle({ envelope: liveRuntime(), results: [], unavailable: [] });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByTestId("cheats-loading")).toBeNull());
  });

  it("hands a refused Apply to the panel, from the runtime path that produces it", async () => {
    // The hook belongs on the mutation that activates cheats. Wired to the pin
    // write instead - which only stores durable metadata and never activates
    // anything - the whole flow is dead code that no amount of prop-level
    // testing notices.
    const onTableRefused = vi.fn().mockResolvedValue(undefined);
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(),
      results: [{ generation: 1, record_id: 100, ok: true, active: false, value: null, error: null }],
      unavailable: [],
    });
    const refusal: any = new Error("“Cheat 0” did not switch on: Cheat Engine ran it and it went straight back off.");
    refusal.tableRefused = true;
    runtimeClient.applyRuntimeSelection.mockRejectedValue(refusal);
    renderCheatModal({ onTableRefused });

    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/).length).toBeGreaterThan(0));
    const row = screen.getByTestId("cheat-row-100");
    fireEvent.click(within(row).getByTestId("toggle"));
    // A value record is not finished by being switched on, and Apply refuses
    // one with nothing in it before it reaches the runtime at all. The subject
    // here is what the runtime does with a complete request.
    fireEvent.change(within(row).getByLabelText("Value"), { target: { value: "500" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onTableRefused).toHaveBeenCalledTimes(1));
    expect(onTableRefused.mock.calls[0][0]).toMatch(/did not switch on/);
  });

  it("fits the 800p viewport by paging six single-row cheat blocks", async () => {
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ ...{ envelope: liveRuntime(), results: [] }, unavailable: [] });
    renderCheatModal();

    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));
    // A collapsed record is one row: no Active/Value/Pinned rows of its own and
    // no raw record ID on the primary surface.
    expect(screen.queryByLabelText("Pinned")).toBeNull();
    expect(screen.queryByLabelText("Value")).toBeNull();
    expect(screen.queryByText("ID 100", { exact: false })).toBeNull();
    expect(screen.getAllByRole("button", { name: "More" })).toHaveLength(CONTROL_PAGE_SIZE);
    // Paging and the modal actions share one compact footer, in their visual
    // order: list navigation first, commit and exit together on the right.
    const footer = screen.getByTestId("cheat-footer");
    const focusRows = new Set<Element>();
    for (const name of ["\u2039 Previous", "Next \u203a", "Apply", "Cancel"]) {
      const button = within(footer).getByRole("button", { name });
      expect(button).toBeTruthy();
      const focusRow = button.closest('[data-flow-children="row"]');
      expect(focusRow).toBeTruthy();
      focusRows.add(focusRow!);
    }
    expect(focusRows.size).toBe(1);
    // Reported from the device: Apply and Cancel were stuck together. The right
    // hand slot of the footer holds more than one control on this screen, and a
    // box with no gap in it is two buttons drawn as one wide one.
    const apply = within(footer).getByRole("button", { name: "Apply" });
    expect((apply.parentElement as HTMLElement).style.gap).toBe("8px");
    expect(within(footer).getByRole("button", { name: "Cancel" }).closest("div")?.parentElement)
      .toBe(apply.parentElement);
    const next = within(footer).getByRole("button", { name: "Next \u203a" });
    expect(next.closest('[data-flow-children="row"]')?.getAttribute("data-nav-entry")).toBe("4");
    expect(next.getAttribute("data-preferred-focus")).toBe("true");
    expect(screen.getByText("1 / 2")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Next \u203a" }));
    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(4));
    expect(screen.getByText("2 / 2")).toBeTruthy();
  });

  it("keeps the ring on the pager the reader is using, through both ends of the list", async () => {
    // Pressing Next onto the last page disables Next under the thumb that was
    // on it, and Previous onto the first page does the same at the other end.
    // Either way the ring is dropped and the window is left with nothing
    // focused, which is the same defect the code window already carries a fix
    // for.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ ...{ envelope: liveRuntime(), results: [] }, unavailable: [] });
    renderCheatModal();
    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));

    const footer = screen.getByTestId("cheat-footer");
    const pager = (name: "Previous" | "Next") => within(footer)
      .getByRole("button", { name: name === "Next" ? "Next \u203a" : "\u2039 Previous" });
    fireEvent.click(pager("Next"));
    await waitFor(() => expect(screen.getByText("2 / 2")).toBeTruthy());
    // The last page, so Next has just disabled itself and the ring moves to the
    // control beside it rather than off the window.
    expect((pager("Next") as HTMLButtonElement).disabled).toBe(true);
    expect(document.activeElement).toBe(pager("Previous"));

    fireEvent.click(pager("Previous"));
    await waitFor(() => expect(screen.getByText("1 / 2")).toBeTruthy());
    expect((pager("Previous") as HTMLButtonElement).disabled).toBe(true);
    expect(document.activeElement).toBe(pager("Next"));
  });

  it("leaves focus alone when narrowing the list puts it back to its first page", async () => {
    // The page also moves without a press. Focus is on the control that
    // narrowed the list by then, and pulling it down to the footer would move
    // the user off the thing they are using.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ ...{ envelope: liveRuntime(), results: [] }, unavailable: [] });
    renderCheatModal();
    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));
    fireEvent.click(within(screen.getByTestId("cheat-footer")).getByRole("button", { name: "Next \u203a" }));
    await waitFor(() => expect(screen.getByText("2 / 2")).toBeTruthy());

    const search = screen.getByLabelText("Filter") as HTMLInputElement;
    search.focus();
    fireEvent.change(search, { target: { value: "Cheat 1" } });
    await waitFor(() => expect(screen.getByText("1 / 1")).toBeTruthy());
    expect(document.activeElement).toBe(search);
  });

  it("keeps value editing, pinning and the record ID behind that record's More", async () => {
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ ...{ envelope: liveRuntime(), results: [] }, unavailable: [] });
    renderCheatModal();
    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));

    const row = screen.getByTestId("cheat-row-100");
    expect(row.classList.contains("ce-decky-open")).toBe(false);
    fireEvent.click(within(row).getByRole("button", { name: "More" }));
    // Only an open row is marked, so only its heading is lifted above the rows
    // it revealed.
    expect(row.classList.contains("ce-decky-open")).toBe(true);
    expect(within(row).getByLabelText("Value")).toBeTruthy();
    expect(within(row).getByLabelText("Pinned")).toBeTruthy();
    expect(row.textContent).toContain("ID 100");
    // Only one record expands at a time, so the page cannot grow without bound.
    expect(screen.getAllByRole("button", { name: "Less" })).toHaveLength(1);

    const other = screen.getByTestId("cheat-row-101");
    fireEvent.click(within(other).getByRole("button", { name: "More" }));
    expect(within(row).queryByLabelText("Value")).toBeNull();
    // A script record has no typed value, only pinning and identity.
    expect(within(other).queryByLabelText("Value")).toBeNull();
    expect(within(other).getByLabelText("Pinned")).toBeTruthy();

    fireEvent.click(within(other).getByRole("button", { name: "Less" }));
    expect(screen.queryByLabelText("Pinned")).toBeNull();
  });

  it("refuses to apply a cheat switched on with the value it needs left empty", async () => {
    // Switching one of these on without a value is not a cheat that does
    // nothing: Cheat Engine freezes whatever the game happens to hold at that
    // address. Apply took it, wrote it into this table's startup state and
    // reported success, so the next session switched it on the same way.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(),
      unavailable: [],
      results: manyControls.map((control) => ({
        generation: 1, record_id: control.id, ok: true, active: false, value: null, error: null,
      })),
    });
    const onSaveConfiguredValues = vi.fn().mockResolvedValue(undefined);
    const onValidateStartupPlan = vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true });
    const onApplied = vi.fn().mockResolvedValue(undefined);
    renderCheatModal({ onSaveConfiguredValues, onValidateStartupPlan, onApplied });
    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));

    // Record 100 is a value record: switching it on is the whole of the input.
    fireEvent.click(within(screen.getByTestId("cheat-row-100")).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    const failure = await screen.findByTestId("cheat-apply-error");
    expect(failure.textContent).toContain("Cheat 0");
    expect(failure.textContent).toContain("needs a value");
    // Nothing durable, nothing live, and nothing validated: the refusal comes
    // before any of it, so the press costs one message and no round trip.
    expect(onSaveConfiguredValues).not.toHaveBeenCalled();
    expect(onValidateStartupPlan).not.toHaveBeenCalled();
    expect(onApplied).not.toHaveBeenCalled();
    expect(runtimeClient.applyRuntimeSelection).not.toHaveBeenCalled();

    // And it applies once the value is there.
    fireEvent.change(within(screen.getByTestId("cheat-row-100")).getByLabelText("Value"), { target: { value: "500" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onValidateStartupPlan).toHaveBeenCalledTimes(1));
  });

  it("reports a pinned cheat with no value when Apply is pressed, not when it is pinned", async () => {
    // Pinning is committed on its own and is only metadata about which cheats
    // the panel shows, so it behaves like the Active switch: it works, and
    // Apply is the one place on this screen that reports a missing value. What
    // it prevents is a switch on the panel with nowhere to type, which could
    // only ever be switched on empty.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(),
      unavailable: [],
      results: manyControls.map((control) => ({
        generation: 1, record_id: control.id, ok: true, active: false, value: null, error: null,
      })),
    });
    const onTogglePin = vi.fn().mockResolvedValue([100]);
    renderCheatModal({ onTogglePin });
    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));

    const row = screen.getByTestId("cheat-row-100");
    fireEvent.click(within(row).getByRole("button", { name: "More" }));
    fireEvent.click(within(row).getByLabelText("Pinned"));

    // The pin goes through and says nothing, exactly as switching a cheat on
    // says nothing until Apply.
    await waitFor(() => expect(onTogglePin).toHaveBeenCalledWith(100, true));
    expect(screen.queryByTestId("cheat-apply-error")).toBeNull();

    // Switched on as well as pinned, so it is in both answers and must still
    // be named once.
    fireEvent.click(within(row).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    const failure = await screen.findByTestId("cheat-apply-error");
    expect(failure.textContent).toContain("needs a value");
    expect(failure.textContent?.match(/Cheat 0/g)).toHaveLength(1);
  });

  it("does not offer to discard a form put back the way it opened", async () => {
    // The count was of records the reader had touched, so switching a cheat on
    // and off again still said one unapplied change and asked what to do about
    // it - a prompt about nothing, which teaches people to dismiss the one
    // that matters.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(),
      unavailable: [],
      results: manyControls.map((control) => ({
        generation: 1, record_id: control.id, ok: true, active: false, value: null, error: null,
      })),
    });
    const onCancel = vi.fn();
    renderCheatModal({ onCancel });
    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));

    const toggle = () => within(screen.getByTestId("cheat-row-100")).getByTestId("toggle");
    fireEvent.click(toggle());
    fireEvent.click(toggle());

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("unsaved-prompt")).toBeNull();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("holds a short last page open so the window keeps its height", async () => {
    // Ten controls over pages of six leaves four on the last one, and without
    // this the window shrank on reaching it, taking Apply and the way out of
    // the screen somewhere new. The height is measured off a full page rather
    // than multiplied out of a pixel constant, because that constant is a copy
    // of what the stylesheet does and was already out by a couple of pixels.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ ...{ envelope: liveRuntime(), results: [] }, unavailable: [] });
    // jsdom measures nothing, so the list and its rows are given heights to be
    // read: six rows of 44 in a box of 264, which is the shape the arithmetic
    // is about. A mock that answered the same height for a row and for the
    // whole list made a short page estimate six full lists.
    const measured = vi.spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: Element) {
        const height = (this as HTMLElement).dataset?.testid === "cheat-list" ? 264 : 44;
        return { height, top: 0, bottom: 0, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      });
    try {
      renderCheatModal();
      await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));
      await waitFor(() => expect(screen.getByTestId("cheat-list").style.minHeight).toBe("264px"));

      fireEvent.click(screen.getByRole("button", { name: "Next \u203a" }));
      await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(4));
      // Still the height the full page had, so nothing below the list moved.
      expect(screen.getByTestId("cheat-list").style.minHeight).toBe("264px");
    } finally {
      measured.mockRestore();
    }
  });

  it("sizes its page to the screen it is drawn on, footer and Steam's own padding included", async () => {
    // The layout this window settled on, read off a Steam Deck with
    // `scripts/target_panel_read.py --metrics`: 233 pixels down the page to the
    // list, a 48 pixel footer under it, and a 534 pixel page whose last 41 are
    // Steam's own bar with 26 of Steam's modal padding above that. Four cheats
    // fit. The fifth is the one that used to be offered, and it was drawn
    // behind the bar.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: [], unavailable: [] });
    const page = Object.getOwnPropertyDescriptor(window, "innerHeight");
    Object.defineProperty(window, "innerHeight", { value: 534, configurable: true });
    const rect = (top: number, height: number) => ({
      top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}),
    } as DOMRect);
    const measured = vi.spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: Element) {
        if ((this as HTMLElement).dataset?.testid === "cheat-list") return rect(233, 172);
        // The box below the list carries no test id of its own: an id there
        // would make the footer's own rows nest under one, and the panel reader
        // reports a nested row once, by its outer one. It is found by what it
        // holds instead. It ends at 453, and 453 plus the 67 a window may not
        // use is inside the page, which is the layout that fits.
        const first = this.firstElementChild as HTMLElement | null;
        if (first?.dataset?.testid === "cheat-footer") return rect(405, 48);
        return rect(0, 43);
      });
    try {
      renderCheatModal();
      await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(4));
    } finally {
      measured.mockRestore();
      if (page) Object.defineProperty(window, "innerHeight", page);
    }
  });

  it("gives up a row when what it drew still ends behind Steam's bar", async () => {
    // The arithmetic is on measurements taken while the screen was being laid
    // out, and those can be of a layout the reader never settles on. So the
    // same statement is checked against where the screen actually ended up:
    // here the footer ends at 497 on a 534 pixel page, which is 30 past the 67
    // a window may not use, and 30 is one row of 43.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: [], unavailable: [] });
    const page = Object.getOwnPropertyDescriptor(window, "innerHeight");
    Object.defineProperty(window, "innerHeight", { value: 534, configurable: true });
    const rect = (top: number, height: number) => ({
      top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}),
    } as DOMRect);
    const measured = vi.spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: Element) {
        if ((this as HTMLElement).dataset?.testid === "cheat-list") return rect(233, 216);
        const first = this.firstElementChild as HTMLElement | null;
        if (first?.dataset?.testid === "cheat-footer") return rect(449, 48);
        return rect(0, 43);
      });
    try {
      renderCheatModal();
      // Shrinking is bounded rather than spent once, because one row is not
      // always enough. This double cannot shrink its own window, so the layout
      // goes on reporting the same overflow and the rule spends its whole
      // allowance - which is the bound doing its job, and the point of having
      // one: a screen whose own chrome is taller than the display cannot be
      // paged out of that, and without a bound this would take the list away.
      await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(2);
    } finally {
      measured.mockRestore();
      if (page) Object.defineProperty(window, "innerHeight", page);
    }
  });

  it("takes a row back when what it drew ended well above Steam's bar", async () => {
    // The same transient cuts both ways. A screen that measured its chrome
    // before part of it was drawn asks for too many rows; one that measured it
    // while a status row was still up asks for too few, and a Steam Deck left
    // 54 pixels of room under one of these lists. Room is only taken in whole
    // rows, and only while there is anything left in the list to put there.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: [], unavailable: [] });
    const page = Object.getOwnPropertyDescriptor(window, "innerHeight");
    Object.defineProperty(window, "innerHeight", { value: 534, configurable: true });
    const rect = (top: number, height: number) => ({
      top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}),
    } as DOMRect);
    const measured = vi.spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: Element) {
        if ((this as HTMLElement).dataset?.testid === "cheat-list") return rect(233, 129);
        const first = this.firstElementChild as HTMLElement | null;
        // Ends at 410, which is 57 short of the 467 this page allows: one row
        // of 43 with 14 left over, so exactly one row is taken.
        if (first?.dataset?.testid === "cheat-footer") return rect(362, 48);
        return rect(0, 43);
      });
    try {
      renderCheatModal();
      // The arithmetic asked for four; the room under the window is another
      // row, and this list has six in it.
      await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(5));
      // And it takes it once. The double cannot shrink its own window, so the
      // room is still there to be read the next time round, and a rule that
      // took it again would go on taking it until it hit the page the screen
      // was built with.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(5);
    } finally {
      measured.mockRestore();
      if (page) Object.defineProperty(window, "innerHeight", page);
    }
  });

  it("says the same thing in fewer lines on a handheld, and the same thing on a television", async () => {
    // Fitting a screen is not giving its page a row fewer. The counts and the
    // sentence under the status row are what a second line is spent on here,
    // and on a Steam Deck a second line is a cheat: the counts move onto the
    // line above and the sentence behind the question mark the row already
    // carries. Nothing is dropped, and a television keeps both where they were.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: [], unavailable: [] });
    const page = Object.getOwnPropertyDescriptor(window, "innerHeight");
    try {
      Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
      const tall = renderCheatModal({ live: false });
      await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));
      const onTelevision = screen.getByTestId("cheats-stored-only");
      expect(onTelevision.textContent).toContain("Apply");
      tall.unmount();

      Object.defineProperty(window, "innerHeight", { value: 534, configurable: true });
      renderCheatModal({ live: false });
      await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));
      const onAHandheld = screen.getByTestId("cheats-stored-only");
      expect(onAHandheld.textContent).not.toContain("Apply");
      // Still one press away, and still the same words.
      fireEvent.click(within(onAHandheld).getByRole("button", { name: "?" }));
      expect(onAHandheld.parentElement?.textContent).toContain("Apply");
    } finally {
      if (page) Object.defineProperty(window, "innerHeight", page);
    }
  });

  it("puts the two controls that narrow the list in one row where height is scarce, and a row each where it is not", async () => {
    // A row each is what Steam's own components do, and on a Steam Deck it cost
    // this screen 80 of 534 pixels for two controls holding one word between
    // them. On a television the trade is the wrong way round: a row halved is a
    // control halved, and Steam sets a dropdown's label beside its value, so
    // `All supported controls` came out as `All su...`.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: [], unavailable: [] });
    const page = Object.getOwnPropertyDescriptor(window, "innerHeight");
    try {
      Object.defineProperty(window, "innerHeight", { value: 534, configurable: true });
      const short = renderCheatModal();
      const paired = await screen.findByTestId("cheats-filters");
      expect(within(paired).getByLabelText("Section")).toBeTruthy();
      expect(within(paired).getByLabelText("Filter")).toBeTruthy();
      // Side by side they are one navigation container, so the controller
      // moves across rather than down between them.
      expect(paired.getAttribute("data-flow-children")).toBe("row");
      short.unmount();

      Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
      renderCheatModal();
      const stacked = await screen.findByTestId("cheats-filters");
      // Both still here, and neither is sharing a row with the other.
      expect(within(stacked).getByLabelText("Section")).toBeTruthy();
      expect(within(stacked).getByLabelText("Filter")).toBeTruthy();
      expect(stacked.getAttribute("data-flow-children")).toBeNull();
    } finally {
      if (page) Object.defineProperty(window, "innerHeight", page);
    }
  });

  it("keeps the tip on a screen with room for it and spends that row on a cheat otherwise", async () => {
    // The tip is read once and then costs a row of the list on every visit
    // after it. A television has the room; a handheld is choosing between the
    // tip and a cheat.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: [], unavailable: [] });
    const page = Object.getOwnPropertyDescriptor(window, "innerHeight");
    try {
      Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
      const tall = renderCheatModal();
      await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));
      expect(screen.getByText(/can pin it onto the CE Decky panel/)).toBeTruthy();
      tall.unmount();

      Object.defineProperty(window, "innerHeight", { value: 534, configurable: true });
      renderCheatModal();
      await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));
      expect(screen.queryByText(/can pin it onto the CE Decky panel/)).toBeNull();
    } finally {
      if (page) Object.defineProperty(window, "innerHeight", page);
    }
  });

  it("drops a refusal as soon as the reader does anything else", async () => {
    // A refusal describes one press against the state at that moment. Paging
    // away leaves it on screen about a press nobody is still making, and there
    // was no way to get rid of it short of a successful Apply.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: liveRuntime(),
      unavailable: [],
      results: manyControls.map((control) => ({
        generation: 1, record_id: control.id, ok: true, active: false, value: null, error: null,
      })),
    });
    renderCheatModal();
    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));

    fireEvent.click(within(screen.getByTestId("cheat-row-100")).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await screen.findByTestId("cheat-apply-error");

    fireEvent.click(screen.getByRole("button", { name: "Next \u203a" }));
    await waitFor(() => expect(screen.queryByTestId("cheat-apply-error")).toBeNull());
  });

  it("keeps a closed cheat to two lines and shows the whole of it when opened", async () => {
    // A Cheat Engine record is named in the field its author also writes notes
    // in, so a real table's names run to a paragraph. Those wrapped, one record
    // could be five lines tall, and a page of six could not be read without
    // scrolling the window. Closed rows now scroll their own text under the
    // ring instead of growing; `More` is the press that says show me all of it.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ ...{ envelope: liveRuntime(), results: [] }, unavailable: [] });
    renderCheatModal();
    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));

    const row = screen.getByTestId("cheat-row-100");
    // Both lines are clamped, and the row is marked as the one whose focus
    // drives its own reveal.
    expect(row.classList.contains("ce-decky-focusscroll")).toBe(true);
    expect(row.classList.contains("ce-decky-cheatrow")).toBe(true);
    expect(row.querySelectorAll(".ce-decky-marquee").length).toBe(2);

    fireEvent.click(within(row).getByRole("button", { name: "More" }));
    // Opened, nothing is cut: the name wraps rather than scrolling, and the
    // record's full group opens the block.
    expect(row.querySelectorAll(".ce-decky-marquee").length).toBe(0);
    expect(row.querySelectorAll(".ce-decky-wrap").length).toBeGreaterThan(0);
    expect(row.textContent).toContain("Enable 1.0 \u203a Cheat 0");
    // And the group is not repeated on the identity row at the end of it.
    expect(row.textContent).toContain("ID 100");
    expect(row.textContent?.match(/Enable 1\.0/g)).toHaveLength(1);
  });

  it("reveals the value editor as soon as a cheat that needs one is switched on", async () => {
    runtimeClient.queryRuntimeControls.mockResolvedValue({
      envelope: liveRuntime(),
      results: manyControls.map((control) => ({
        generation: 1, record_id: control.id, ok: true, active: false, value: null, error: null,
      })),
    });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ ...{
      envelope: liveRuntime(),
      results: manyControls.map((control) => ({
        generation: 1, record_id: control.id, ok: true, active: false, value: null, error: null,
      })),
    }, unavailable: [] });
    renderCheatModal();
    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(CONTROL_PAGE_SIZE));

    // A script record is complete once it is active, so nothing opens.
    const script = screen.getByTestId("cheat-row-101");
    fireEvent.click(within(script).getByTestId("toggle"));
    expect(within(script).queryByLabelText("Value")).toBeNull();

    // A value record does nothing until a value is written, so the press that
    // switches it on with no value opens the field it is about to need.
    const value = screen.getByTestId("cheat-row-100");
    expect(within(value).queryByLabelText("Value")).toBeNull();
    fireEvent.click(within(value).getByTestId("toggle"));
    expect(within(value).getByLabelText("Value")).toBeTruthy();
    // Opened, not held open: Less closes it with the cheat still on, and More
    // opens it again. The row used to stay open with Less disabled for as long
    // as the cheat was on.
    fireEvent.click(within(value).getByRole("button", { name: "Less" }));
    expect(within(value).queryByLabelText("Value")).toBeNull();
    expect((within(value).getByTestId("toggle") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(value).getByRole("button", { name: "More" }));
    expect(within(value).getByLabelText("Value")).toBeTruthy();
  });

  it("keeps Cheat Engine's unreadable placeholder out of the compact row", async () => {
    runtimeClient.queryRuntimeControls.mockResolvedValue({
      envelope: liveRuntime(),
      results: [{ generation: 1, record_id: 100, ok: true, active: false, value: "??", error: null }],
    });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ ...{
      envelope: liveRuntime(),
      results: [{ generation: 1, record_id: 100, ok: true, active: false, value: "??", error: null }],
    }, unavailable: [] });
    renderCheatModal();

    const row = await screen.findByTestId("cheat-row-100");
    expect(row.textContent).toContain("Cheat 0");
    expect(row.textContent).not.toContain("??");
  });

  it("shows the breadcrumb as context and keeps the leaf name as the row label", async () => {
    runtimeClient.queryRuntimeControls.mockResolvedValue({
      envelope: liveRuntime(),
      results: [{ generation: 1, record_id: 100, ok: true, active: false, value: "42", error: null }],
    });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ ...{
      envelope: liveRuntime(),
      results: [{ generation: 1, record_id: 100, ok: true, active: false, value: "42", error: null }],
    }, unavailable: [] });
    renderCheatModal();

    const row = await screen.findByTestId("cheat-row-100");
    expect(row.textContent).toContain("Cheat 0");
    expect(row.textContent).toContain("Enable 1.0");
    expect(row.textContent).toContain("= 42");
  });
});

describe("Launching the selected table", () => {
  function withoutAutoload() {
    const snapshot = status(true);
    snapshot.profiles[0].autoload_enabled = false;
    return snapshot;
  }

  it("stops asking once the backend says Auto-load is off", onFastClock(async () => {
    // A panel that has not seen Auto-load switched off still believes it on,
    // and the backend refuses that Auto-load. The panel reads its status again
    // on that failure and stops there, rather than asking on every retry of its
    // backoff. The refusal arrives after the panel's one catch-up read, so it
    // is the refusal and not that read that has to teach it.
    let armed = true;
    api.getStatus.mockImplementation(async () => (armed ? status(true) : withoutAutoload()));
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    api.launchCEForGame.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1600));
      armed = false;
      throw new Error("Auto-load is switched off for this game or this table, so it does not start Cheat Engine. Start it yourself, or switch Auto-load on.");
    });
    renderContent();
    await waitFor(() => expect(api.launchCEForGame).toHaveBeenCalledTimes(1), { timeout: 6000 });
    // Well past the first retry of the backoff, which comes 4 s after the
    // refusal, so a slow runner cannot hide a second attempt.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 9000)); });
    expect(api.launchCEForGame).toHaveBeenCalledTimes(1);
  }), 20000);

  it("starts the table when Auto-load is switched on in a game already running", onFastClock(async () => {
    // Auto-load starts the table whenever the game runs without it. Switched on
    // from the panel with nothing holding it, it found the panel busy with the
    // switch itself, and nothing it waits on changed once that finished: on the
    // device it started nothing until the panel was closed and opened again.
    let armed = false;
    api.getStatus.mockImplementation(async () => (armed ? status(true) : withoutAutoload()));
    api.setAutoload.mockImplementation(async () => { armed = true; return status(true).profiles[0]; });
    // A real launch-state read takes a moment, and the switch waits for one
    // after its status read: that moment is when Auto-load sees it on.
    api.getCELaunchCapability.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return launch;
    });
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    api.launchCEForGame.mockResolvedValue({
      operation_id: "op", app_id: 10, mode: "attached", state: "connected",
      session_id: "session", message: "connected", error: null,
    });
    renderContent();
    await screen.findByText("Game.CT");
    // Past everything the panel loads when it opens, so only the switch can
    // wake Auto-load.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 4000)); });
    expect(api.launchCEForGame).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByLabelText("Load last table & cheats"));
    await waitFor(() => expect(api.setAutoload).toHaveBeenCalledWith(10, SHA, true));
    await waitFor(() => expect(api.launchCEForGame).toHaveBeenCalled(), { timeout: 5000 });
    expect(api.launchCEForGame.mock.calls[0][2]).toBe(true);
  }), 20000);

  it("names the cheats a start left on that nobody chose", async () => {
    // A script startup started brings its author's defaults, and the ones whose
    // code was not read as surviving being written off stay on beside the cheat
    // that was chosen. "Table loaded" is about the chosen ones, so these are
    // named after it rather than left for the reader to find in the game.
    const drain = {
      ...inspect.controls[0], id: 77, description: "Vitals drain", path: ["Script", "Vitals drain"], structure: ["Script", "Vitals drain"],
      kind: "dropdown", dropdown_values: [["0", "Off"], ["1", "On"]], switch_on_value: "1",
      declared_default: "1", switch_off_is_safe: false,
    };
    api.inspectTableSha.mockResolvedValue({ ...inspect, controls: [...inspect.controls, drain] });
    api.startupLeftOn.mockResolvedValue({ table_sha256: SHA, record_ids: [77] });
    api.getStatus.mockResolvedValue(withoutAutoload());
    api.getRuntimeStatus.mockResolvedValueOnce(noRuntime()).mockResolvedValue(liveRuntime());
    api.launchCEForGame.mockResolvedValue({
      operation_id: "op", app_id: 10, mode: "attached", state: "connected",
      session_id: "session", message: "connected", error: null,
    });
    renderContent();

    const start = await screen.findByRole("button", { name: "Load table & start CE" });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining("One more cheat from this table is on: Vitals drain") }),
    ), { timeout: 4000 });
    expect(api.startupLeftOn).toHaveBeenCalledWith(10);
  });

  it("does not say the table loaded when Cheat Engine exits while its startup is waited for", onFastClock(async () => {
    // Attached and answering is not a start that worked: the bridge can exit
    // while the startup plan runs, and the panel then knows it did.
    api.getStatus.mockResolvedValue(withoutAutoload());
    let launched = false;
    let readsSinceLaunch = 0;
    const starting = () => {
      const envelope: any = liveRuntime();
      envelope.status = { ...envelope.status, startup_state: "pending", table_load_state: "loaded" };
      return envelope;
    };
    api.getRuntimeStatus.mockImplementation(async () => {
      if (!launched) return noRuntime();
      readsSinceLaunch += 1;
      if (readsSinceLaunch === 1) return starting();
      return { ...starting(), connected: false, status_fresh: false, terminal_reason: "owned_bridge_process_exited" };
    });
    api.launchCEForGame.mockImplementation(async () => {
      launched = true;
      return { operation_id: "op", app_id: 10, mode: "attached", state: "connected", session_id: "session", message: "connected", error: null };
    });
    renderContent();

    const start = await screen.findByRole("button", { name: "Load table & start CE" });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(readsSinceLaunch).toBeGreaterThanOrEqual(2), { timeout: 4000 });
    await waitFor(() => expect(screen.getAllByText(/Cheat Engine stopped before the table finished starting\./).length).toBeGreaterThan(0), { timeout: 4000 });
    expect(decky.toast).not.toHaveBeenCalledWith(expect.objectContaining({ body: "Table loaded and Cheat Engine connected." }));
    expect(api.startupLeftOn).not.toHaveBeenCalled();
  }));

  it("still says the table loaded when only the compatibility reread after its startup fails", async () => {
    api.getStatus.mockResolvedValue(withoutAutoload());
    let launched = false;
    api.getRuntimeStatus.mockImplementation(async () => (launched ? liveRuntime() : noRuntime()));
    api.launchCEForGame.mockImplementation(async () => {
      launched = true;
      // Every status read from here on fails, the one after the startup included.
      api.getStatus.mockRejectedValue(new Error("advisory status unavailable"));
      return { operation_id: "op", app_id: 10, mode: "attached", state: "connected", session_id: "session", message: "connected", error: null };
    });
    renderContent();

    const start = await screen.findByRole("button", { name: "Load table & start CE" });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Table loaded and Cheat Engine connected." }),
    ), { timeout: 4000 });
  });

  it("does not start the table again after Stop, with Auto-load on", onFastClock(async () => {
    // Auto-load starts the table whenever the game runs without it, and a Stop
    // is exactly that state: without this, pressing Stop brought Cheat Engine
    // straight back, and pressing it again did the same. The Stop asks the
    // backend to hold Auto-load for this run, and Auto-load reads that hold.
    let capability: any = { ...launch, operations: [{ operation_id: "live", app_id: 10, state: "connected" }] };
    api.getCELaunchCapability.mockImplementation(async () => capability);
    api.getRuntimeStatus.mockImplementation(async () => (capability.operations.length ? liveRuntime() : noRuntime()));
    api.stopCEForGame.mockImplementation(async () => {
      capability = { ...launch, operations: [], run_holds: { dirty: null, autoload_held: true } };
      return {
        stopped: true, recovered: false,
        quiesce: { asked: true, answered: true, reason: null, cleanup_confirmed: true, records_put_down: 1, records_unsettled: [] },
      };
    });
    api.launchCEForGame.mockResolvedValue({
      operation_id: "op", app_id: 10, mode: "attached", state: "connected",
      session_id: "session", message: "connected", error: null,
    });
    renderContent();
    const stop = await screen.findByRole("button", { name: "Stop CE" });
    await waitFor(() => expect((stop as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(stop);
    await waitFor(() => expect(api.stopCEForGame).toHaveBeenCalledWith(10, null, true));
    // Long enough for the Auto-load that used to follow a Stop to have started.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); });
    expect(api.launchCEForGame).not.toHaveBeenCalled();
    // The switch still reads on, so the reader is told why nothing started.
    expect(decky.toast).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining("Auto-load will not start it again until this game is restarted."),
    }));

    // The next run of the game is what Auto-load is for, once the backend has
    // proven this one over.
    capability = { ...launch, operations: [], run_holds: { dirty: null, autoload_held: false } };
    await waitFor(() => expect(api.launchCEForGame).toHaveBeenCalled(), { timeout: 8000 });
    // Said to the backend as Auto-load, which is what refuses it there while a
    // Stop holds the game, whatever this panel read a moment before.
    expect(api.launchCEForGame.mock.calls[0][2]).toBe(true);
  }), 15000);

  it("does not start the table again in a game a stop left unconfirmed", async () => {
    // The table's own `[ENABLE]` run over the patches it left would miss its
    // scans, fail its startup and have that failure recorded against a table
    // that works. The stop warned; the start is what is held.
    api.getStatus.mockResolvedValue(withoutAutoload());
    let capability: any = { ...launch, operations: [{ operation_id: "live", app_id: 10, state: "connected" }] };
    api.getCELaunchCapability.mockImplementation(async () => capability);
    api.getRuntimeStatus.mockImplementation(async () => (capability.operations.length ? liveRuntime() : noRuntime()));
    api.stopCEForGame.mockImplementation(async () => {
      capability = { ...launch, operations: [], run_holds: { dirty: { since: 1, unsettled: 1 }, autoload_held: true } };
      return {
        stopped: true, recovered: false,
        quiesce: { asked: true, answered: true, reason: null, cleanup_confirmed: false, records_put_down: 1, records_unsettled: ["6"] },
      };
    });
    renderContent();
    const stop = await screen.findByRole("button", { name: "Stop CE" });
    await waitFor(() => expect((stop as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(stop);
    await waitFor(() => expect(api.stopCEForGame).toHaveBeenCalledOnce());

    const start = await screen.findByRole("button", { name: "Load table & start CE" });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);
    expect(await screen.findByText(/Restart the game before starting a table in it/)).toBeTruthy();
    expect(api.launchCEForGame).not.toHaveBeenCalled();
  });

  it("starts Cheat Engine for the table this game already authorized", async () => {
    api.getStatus.mockResolvedValue(withoutAutoload());
    api.getRuntimeStatus.mockResolvedValueOnce(noRuntime()).mockResolvedValue(liveRuntime());
    api.prepareSession.mockResolvedValue({});
    api.launchCEForGame.mockResolvedValue({
      operation_id: "op", app_id: 10, mode: "attached", state: "connected",
      session_id: "session", message: "connected", error: null,
    });
    renderContent();

    const start = await screen.findByRole("button", { name: "Load table & start CE" });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);

    // The backend launch transaction prepares the session; the controller must
    // not prepare a second one whose table snapshot Cheat Engine never opens.
    await waitFor(() => expect(api.launchCEForGame).toHaveBeenCalled());
    // A press is a start by hand, which is what answers a Stop's hold.
    expect(api.launchCEForGame.mock.calls[0][2]).toBe(false);
    expect(api.prepareSession).not.toHaveBeenCalled();
    // The already authorized table is reused; nothing is re-imported or re-consented.
    expect(api.importTable).not.toHaveBeenCalled();
    expect(api.setExecutionConsent).not.toHaveBeenCalled();
  });

  it("shows the compatibility a manual start proved, without waiting for another action", onFastClock(async () => {
    // Startup applies one record at a time and can settle seconds after the
    // bridge answers, and the backend persists positive proof only when a
    // status read observes startup terminal. A manual start that stopped at the
    // first live read left that proof unconsumed, and where it did land, Search
    // and Manage kept showing the snapshot from before it.
    const evidence = {
      app_id: 10, table_sha256: SHA, target_process: "game.exe", pe_version: "1",
      steam_build_id: null, last_working_at: 1, invalidated: false, state: "matching",
    };
    let proved = false;
    const startingUp = (state: string) => {
      const runtime = liveRuntime();
      (runtime.status as any).startup_state = state;
      (runtime.status as any).startup_completed = state === "applied" ? 1 : 0;
      (runtime.status as any).startup_total = 1;
      return runtime;
    };
    api.getStatus.mockImplementation(async () => ({
      ...withoutAutoload(),
      table_compatibility: { schema: 2, reason: null, entries: proved ? [evidence] : [] },
    }));
    let reads = 0;
    api.getRuntimeStatus.mockImplementation(async () => {
      reads += 1;
      if (reads === 1) return noRuntime();
      if (reads === 2) return startingUp("pending");
      // The read that observes startup terminal is the one that lets the
      // backend persist the proof.
      proved = true;
      return startingUp("applied");
    });
    api.launchCEForGame.mockResolvedValue({
      operation_id: "op", app_id: 10, mode: "attached", state: "connected",
      session_id: "session", message: "connected", error: null,
    });
    renderContent();

    const start = await screen.findByRole("button", { name: "Load table & start CE" });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Table loaded and Cheat Engine connected." }),
    ), { timeout: 4000 });

    for (const name of ["Search", "Manage"]) {
      fireEvent.click(await screen.findByRole("button", { name, exact: true }));
      expect(modalState.nodes.at(-1).props.compatibility).toEqual([evidence]);
      await act(async () => {
        const props = modalState.nodes.at(-1).props;
        (props.onCancel ?? props.onClose)();
      });
    }
  }));

  it("does not report a table Cheat Engine never opened as loaded", async () => {
    // The bridge attaches and reports itself ready whether or not it got the
    // table in, so a connected session proves nothing about the table this
    // press is about. Home tells the user to stop it and start it again, which
    // is this very button, so saying "Table loaded and Cheat Engine connected"
    // here is the answer they would act on.
    const failed = () => {
      const runtime = liveRuntime();
      runtime.status.table_load_state = "failed";
      runtime.status.table_load_route = "prompted";
      runtime.status.table_load_error = "Cheat Engine refused to open the table";
      return runtime;
    };
    api.getStatus.mockResolvedValue(withoutAutoload());
    api.getRuntimeStatus.mockResolvedValueOnce(noRuntime()).mockResolvedValue(failed());
    api.launchCEForGame.mockResolvedValue({
      operation_id: "op", app_id: 10, mode: "attached", state: "connected",
      session_id: "session", message: "connected", error: null,
    });
    renderContent();

    const start = await screen.findByRole("button", { name: "Load table & start CE" });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);

    await waitFor(() => expect(api.launchCEForGame).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId("runtime-row").textContent).toContain("Cheat Engine refused to open the table"));
    expect(decky.toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ body: "Table loaded and Cheat Engine connected." }),
    );
  });

  it("follows the game that actually started instead of a manual preparation choice", onFastClock(async () => {
    // Choosing a game with nothing running is a preparation screen. It must not
    // survive a different game starting, or Home keeps showing, searching and
    // configuring the game the user is not playing.
    const other = { appId: 11, name: "Other", sortAs: "Other", isShortcut: false };
    let running: any[] = [];
    steam.listRunningGames.mockImplementation(async () => ({ available: true, games: running }));
    steam.listInstalledGames.mockResolvedValue([game, other]);
    steam.readAppDetails.mockImplementation(async (appId: number) => ({
      ...details, appId, displayName: appId === 11 ? "Other" : "Game",
    }));
    renderContent();

    await waitFor(() => expect((screen.getByRole("button", { name: "Choose" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    await act(async () => { await modalState.nodes[0].props.onPick(game); });
    await waitFor(() => expect(screen.getByTestId("game-row").textContent).toContain("Game"));

    // A different game starts. The manual pick was a preparation choice, not an
    // override for the game now running.
    running = [other];
    await waitFor(() => expect(screen.getByTestId("game-row").textContent).toContain("Other"), { timeout: 6000 });
  }), 10000);

  it("blocks auto-load and names the repair when the selected table file is gone", async () => {
    // Start already required the exact table to be present. Auto-load did not,
    // so it stayed armed and every attempt failed in session preparation.
    const snapshot = status(true);
    snapshot.tables = [];
    api.getStatus.mockResolvedValue(snapshot);
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    renderContent();

    expect(await screen.findByText(/table file is missing/)).toBeTruthy();
    await waitFor(() => expect(api.launchCEForGame).not.toHaveBeenCalled());
  });

  it("names the game that still owns Cheat Engine instead of only disabling setup", async () => {
    api.getCELaunchCapability.mockResolvedValue({
      ...launch,
      owned_launch_owners: [{ app_id: 11, state: "connected", recovered: false }],
    });
    steam.listInstalledGames.mockResolvedValue([game, { appId: 11, name: "Other", sortAs: "Other", isShortcut: false }]);
    renderContent();

    const row = await screen.findByTestId("ce-owned-elsewhere");
    // The library entry's name is used once it is loaded; until then the exact
    // AppID is still a next step, which a disabled button was not.
    expect(row.textContent).toMatch(/Other|AppID 11/);
    expect(row.textContent).toContain("stop it first");
  });

  it("keeps the workflow usable when the optional managed setup status cannot be read", async () => {
    // Managed setup is optional: the backend keeps the import fallback alive
    // when it cannot offer a download. A null capability used to block game
    // selection, search, Advanced and the runtime actions of an already valid
    // imported Cheat Engine for the lifetime of the panel.
    api.getManagedCECapability.mockRejectedValueOnce(new Error("managed release manifest is unreadable"));
    renderContent();

    expect(await screen.findByText("Setup status unavailable")).toBeTruthy();
    const change = await screen.findByRole("button", { name: "Change" });
    // Change is refused here for a reason of its own: this profile's game is
    // running. What this case is about is everything the unreadable capability
    // must not block.
    await waitFor(() => expect((change as HTMLButtonElement).disabled).toBe(true));
    expect((screen.getByRole("button", { name: "Search" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Advanced…" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText("Setup status unavailable")).toBeNull());
  });

  it("retries auto-load after a transient startup failure instead of latching it for the session", async () => {
    // A failed Auto-load used to store its attempt key and never clear it, so a
    // game whose target process appeared a moment late never auto-loaded again
    // until the panel was remounted.
    vi.useFakeTimers();
    try {
      api.getRuntimeStatus.mockResolvedValue(noRuntime());
      api.prepareSession.mockResolvedValue({});
      api.launchCEForGame
        .mockRejectedValueOnce(new Error("the game process is not observable yet"))
        .mockResolvedValue({
          operation_id: "op", app_id: 10, mode: "attached", state: "connected",
          session_id: "session", message: "connected", error: null,
        });
      renderContent();

      await vi.waitFor(() => expect(api.launchCEForGame).toHaveBeenCalledTimes(1));
      // Not before its backoff: the end of the failed attempt wakes Auto-load
      // too, and that is not a reason to ask again at once.
      await vi.advanceTimersByTimeAsync(1000);
      expect(api.launchCEForGame).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4000);
      await vi.waitFor(() => expect(api.launchCEForGame).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a game that has just started time to load before auto-loading into it", async () => {
    // Auto-load fired on the first sight of the target, when the game had not
    // loaded what the table scans for, and a failure there is recorded against
    // the table. It now waits ten seconds from the program's own start, and
    // says on its row how long is left.
    vi.useFakeTimers();
    try {
      const startedAt = Date.now() / 1000 - 3;
      api.getCELaunchCapability.mockImplementation(async () => ({
        ...launch, game: { ...launch.game, windows_executable_started: { "game.exe": startedAt } },
      }));
      api.getRuntimeStatus.mockResolvedValue(noRuntime());
      api.prepareSession.mockResolvedValue({});
      api.launchCEForGame.mockResolvedValue({
        operation_id: "op", app_id: 10, mode: "attached", state: "connected",
        session_id: "session", message: "connected", error: null,
      });
      renderContent();

      await vi.waitFor(() => expect(screen.getByText(/Auto-load starts in 7 s/)).toBeTruthy());
      expect(api.launchCEForGame).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2000);
      expect(screen.getByText(/Auto-load starts in 5 s/)).toBeTruthy();
      await vi.advanceTimersByTimeAsync(4000);
      expect(api.launchCEForGame).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1500);
      await vi.waitFor(() => expect(api.launchCEForGame).toHaveBeenCalledTimes(1));
      expect(screen.queryByText(/Auto-load starts in/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on auto-load after a bounded number of retries rather than looping", async () => {
    vi.useFakeTimers();
    try {
      api.getRuntimeStatus.mockResolvedValue(noRuntime());
      api.prepareSession.mockResolvedValue({});
      api.launchCEForGame.mockRejectedValue(new Error("the game process is not observable yet"));
      renderContent();

      await vi.waitFor(() => expect(api.launchCEForGame).toHaveBeenCalledTimes(1));
      for (const delay of [4000, 10000, 25000]) {
        await vi.advanceTimersByTimeAsync(delay + 1000);
      }
      await vi.advanceTimersByTimeAsync(120000);
      expect(api.launchCEForGame.mock.calls.length).toBeLessThanOrEqual(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the exact blocker instead of only disabling the start action", async () => {
    const snapshot = withoutAutoload();
    snapshot.profiles[0].execution_consent_sha256 = null;
    api.getStatus.mockResolvedValue(snapshot);
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    renderContent();

    const start = await screen.findByRole("button", { name: "Load table & start CE" });
    expect((start as HTMLButtonElement).disabled).toBe(true);
    expect(await screen.findByText(/not authorized yet/)).toBeTruthy();
    expect(api.launchCEForGame).not.toHaveBeenCalled();
  });
});
