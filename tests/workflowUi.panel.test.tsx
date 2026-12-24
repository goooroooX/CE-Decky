// Pinned rows and Advanced. The shared mocks, fixtures and helpers are in `workflowUi.harness.tsx`, imported first, and the doubles they answer with in `workflowUi.doubles.ts`.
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

describe("Pinned live controls", () => {
  function pinnedStatus() {
    const snapshot = status(true);
    snapshot.profiles[0].pinned = [7];
    return snapshot;
  }

  it("offers a pinned cheat its scripts have not created yet, and switches them on first", async () => {
    // Outer script -> inner script -> cheat, with the inner two missing while
    // the outer one is off. The row used to be dropped with nothing said, and
    // the inner script, read as unknown, was never switched on to reach it.
    const script = (id: number, structure: string[]) => ({
      id, description: structure.at(-1), path: structure, structure, variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false,
    });
    const nested = {
      ...inspect,
      total_entries: 4,
      controls: [
        script(30, ["Outer"]),
        script(31, ["Outer", "Inner"]),
        script(32, ["Outer", "Inner", "Fly"]),
        { id: 33, description: "Gold", path: ["Gold"], structure: ["Gold"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
      ],
    };
    const snapshot = status(true);
    snapshot.profiles[0].pinned = [32, 33];
    api.getStatus.mockResolvedValue(snapshot);
    api.inspectTableSha.mockResolvedValue(nested);
    const missing = (recordId: number) => ({ generation: 2, record_id: recordId, ok: false, active: null, value: null, error: "MemoryRecord missing", error_code: "record_missing" });
    const results = [{ generation: 1, record_id: 30, ok: true, active: false, value: null, error: null }];
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: live, results, unavailable: [missing(31), missing(32), missing(33)],
    });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();

    const row = await screen.findByTestId("pinned-cheat-32");
    expect(row.textContent).toContain("its script has not run yet");
    // Missing with no stopped script around it: no row, and said rather than
    // dropped, without telling a connected user to connect.
    expect(screen.queryByTestId("pinned-cheat-33")).toBeNull();
    expect(screen.getByTestId("pinned-status").textContent).toContain("1 pinned not found in the running table.");
    expect(screen.queryByText(/connect Cheat Engine to use them/)).toBeNull();

    fireEvent.click(within(row).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
    expect(sent.filter((state: any) => state.active === true).map((state: any) => state.record_id)).toEqual([30, 31, 32]);
  });

  it("switches on a pinned read-only list without writing back a value the list does not declare", async () => {
    // The row stands for what the game holds, and the game can move between
    // the read and the press; a write of an undeclared value is refused.
    const list = {
      id: 40, description: "State", path: ["State"], structure: ["State"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["-1", "Default"], ["0", "Unlocked"], ["1", "Locked"]], dropdown_read_only: true,
    };
    const snapshot = status(true);
    snapshot.profiles[0].pinned = [40];
    snapshot.profiles[0].remembered = [{ record_id: 40, active: false, value: "7" }];
    api.getStatus.mockResolvedValue(snapshot);
    api.inspectTableSha.mockResolvedValue({ ...inspect, total_entries: 1, controls: [list] });
    const results = [{ generation: 1, record_id: 40, ok: true, active: false, value: "5", error: null }];
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-40")).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    expect(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1]).toEqual([
      expect.objectContaining({ record_id: 40, active: true, value: null }),
    ]);
  });

  it("holds off from a pinned script a flag it allocates though the table files it beside it", async () => {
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
    api.setRememberedCheats.mockResolvedValue({});
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    const snapshot = status(true);
    snapshot.profiles[0].pinned = [500];
    api.getStatus.mockResolvedValue(snapshot);
    api.inspectTableSha.mockResolvedValue({ ...inspect, total_entries: 4, controls });
    renderContent();

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-500")).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const byId = new Map(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1].map((state: any) => [state.record_id, state]));
    expect(byId.get(500)).toMatchObject({ active: true });
    expect(byId.get(502)).toMatchObject({ active: null, value: "0", held_off: true, after: [500] });
    expect(byId.has(511)).toBe(false);
    // What a later report is read from names the pressed script, and what it did not manage to put down.
    const held = () => readSupportLog().entries.filter((entry) => entry.event === "runtime.flags_held_off").map((entry) => entry.fields);
    await waitFor(() => expect(held()).toMatchObject([{ script_record_id: "500", written: "1", failed: "1" }]));
  });

  it("does not switch a pinned cheat off through another record of the same flag", async () => {
    const script = {
      id: 400, description: "Enable", path: ["Enable"], structure: ["Enable"], variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    };
    const flag = (id: number) => ({
      id, description: `Flag ${id}`, path: ["Enable", `Flag ${id}`], structure: ["Enable", `Flag ${id}`], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: "1", switch_off_is_safe: true, storage: ["bgod", 0, 31],
    });
    const controls = [script, flag(402), flag(403)];
    const results = [400, 402, 403].map((record_id) => ({ generation: 1, record_id, ok: true, active: false, value: record_id === 400 ? null : "0", error: null }));
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    api.setRememberedCheats.mockResolvedValue({});
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    const snapshot = status(true);
    snapshot.profiles[0].pinned = [403];
    api.getStatus.mockResolvedValue(snapshot);
    api.inspectTableSha.mockResolvedValue({ ...inspect, total_entries: 3, controls });
    renderContent();

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-403")).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const byId = new Map(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1].map((state: any) => [state.record_id, state]));
    expect(byId.get(403)).toMatchObject({ active: true });
    expect(byId.has(402)).toBe(false);
  });

  it.each([[true, undefined], [false, { on: "1", off: "0" }]])(
    "switches a pinned cheat off without its off key only while another record of the flag is on: %s", async (otherOn, keys) => {
      const flag = (id: number) => ({
        id, description: `Flag ${id}`, path: [`Flag ${id}`], structure: [`Flag ${id}`], variable_type: "4 Bytes",
        kind: "dropdown", group_header: false, has_assembler_script: false,
        dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
        switch_on_value: "1", declared_default: "1", switch_off_is_safe: true, storage: ["bgod", 0, 31],
      });
      const read = (active: boolean) => [
        { generation: 1, record_id: 402, ok: true, active: otherOn, value: "1", error: null },
        { generation: 1, record_id: 403, ok: true, active, value: "1", error: null },
      ];
      const live = liveRuntime();
      live.status.results = read(true);
      api.getRuntimeStatus.mockResolvedValue(live);
      api.setRememberedCheats.mockResolvedValue({});
      runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results: read(true) });
      runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: read(true), unavailable: [] });
      runtimeClient.applyRuntimeSelection.mockImplementation(async () => {
        const results = read(false);
        runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
        return { envelope: live, results };
      });
      const snapshot = status(true);
      snapshot.profiles[0].pinned = [403];
      snapshot.profiles[0].remembered = [{ record_id: 402, active: otherOn, value: "1" }, { record_id: 403, active: true, value: "1" }];
      api.getStatus.mockResolvedValue(snapshot);
      api.inspectTableSha.mockResolvedValue({ ...inspect, total_entries: 2, controls: [flag(402), flag(403)] });
      renderContent();

      fireEvent.click(within(await screen.findByTestId("pinned-cheat-403")).getByTestId("toggle"));

      await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
      const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
      expect(sent.map((state: any) => [state.record_id, state.active])).toEqual([[403, false]]);
      expect(sent[0].switch_values).toEqual(keys);
      // The on key it reads is the other record's, so none is remembered for it.
      if (otherOn) {
        expect(api.setRememberedCheats.mock.calls.at(-1)![2].find((item: any) => item.record_id === 403)).toEqual(
          { record_id: 403, active: false, value: null });
      }
    });

  it("starts the script that allocates a pinned cheat filed outside it", async () => {
    const script = {
      id: 500, description: "Allocate", path: ["Allocate"], structure: ["Allocate"], variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true,
      dropdown_values: [], dropdown_read_only: false, switch_on_value: null,
    };
    const owned = {
      id: 502, description: "bGod", path: ["bGod"], structure: ["bGod"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: "0", switch_off_is_safe: true, owner_script_id: 500,
    };
    const results = [500, 502].map((record_id) => ({ generation: 1, record_id, ok: true, active: false, value: record_id === 502 ? "??" : null, error: null }));
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    api.setRememberedCheats.mockResolvedValue({});
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    const snapshot = status(true);
    snapshot.profiles[0].pinned = [502];
    api.getStatus.mockResolvedValue(snapshot);
    api.inspectTableSha.mockResolvedValue({ ...inspect, total_entries: 2, controls: [script, owned] });
    renderContent();

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-502")).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
    expect(sent.filter((state: any) => state.active === true).map((state: any) => state.record_id)).toEqual([500, 502]);
    expect(sent.find((state: any) => state.record_id === 502)).toMatchObject({ after: [500] });
  });

  it("writes the value last typed for a pinned cheat waiting for its script, not an older read-back", async () => {
    // Remembered 100 from an earlier session, configured 200 since, and no
    // record to read while its script is off. The row showed 100 and the
    // switch wrote it, while Configure cheats showed 200.
    const nested = {
      ...inspect,
      total_entries: 2,
      controls: [
        { id: 30, description: "Enable", path: ["Enable"], structure: ["Enable"], variable_type: "Auto Assembler Script", kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false },
        { id: 32, description: "Speed", path: ["Enable", "Speed"], structure: ["Enable", "Speed"], variable_type: "Float", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
      ],
    };
    const snapshot = status(true);
    snapshot.profiles[0].pinned = [32];
    snapshot.profiles[0].remembered = [{ record_id: 32, active: false, value: "100" }];
    snapshot.profiles[0].configured_values = [{ record_id: 32, value: "200" }];
    api.getStatus.mockResolvedValue(snapshot);
    api.inspectTableSha.mockResolvedValue(nested);
    const results = [{ generation: 1, record_id: 30, ok: true, active: false, value: null, error: null }];
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: live, results,
      unavailable: [{ generation: 2, record_id: 32, ok: false, active: null, value: null, error: "MemoryRecord missing", error_code: "record_missing" }],
    });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results });
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();

    const row = await screen.findByTestId("pinned-cheat-32");
    expect(row.textContent).toContain("= 200");
    expect(row.textContent).not.toContain("100");
    fireEvent.click(within(row).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const sent = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
    expect(sent.find((state: any) => state.record_id === 32)).toMatchObject({ active: true, value: "200" });
  });

  it("records a refused enable from the Home pinned toggle, not only from Apply", async () => {
    // The panel's own toggle is `applyRuntimeSelection` too, so it can produce
    // the refusal; wiring only the picker left it able to produce one and
    // unable to record it.
    api.getStatus.mockResolvedValue(pinnedStatus());
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] });
    const refusal: any = new Error("“Health” did not switch on: Cheat Engine ran it and it went straight back off.");
    refusal.tableRefused = true;
    runtimeClient.applyRuntimeSelection.mockRejectedValue(refusal);
    renderContent();

    const row = await screen.findByTestId("pinned-cheat-7");
    fireEvent.click(within(row).getByTestId("toggle"));

    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });
    expect(confirm.props.strDescription).toContain("“Health” did not switch on");
  });

  it("shows a stopped table gone from a panel that was not there when it was stopped", async () => {
    // The answer closes Configure cheats, which takes the quick access panel
    // with it, and then makes five durable writes - the last of them clearing
    // the selection. Steam builds a new panel when the user looks again, and
    // that panel reads the authority once on its way up, which is a read racing
    // a chain of writes it knows nothing about. It won: the table the user had
    // just stopped using was still on the panel with its Load and Configure
    // rows. The answer says when it has finished instead.
    api.getStatus.mockResolvedValue(pinnedStatus());
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] });
    api.blockTable.mockResolvedValue({});
    api.setExecutionConsent.mockResolvedValue({});
    const refusal: any = new Error("“Health” did not switch on: Cheat Engine ran it and it went straight back off.");
    refusal.tableRefused = true;
    runtimeClient.applyRuntimeSelection.mockRejectedValue(refusal);
    const asking = renderContent();

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-7")).getByTestId("toggle"));
    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });

    // The panel that asked is gone, and a new one is already showing the table -
    // and a live read that failed while it was hydrating.
    asking.unmount();
    runtimeClient.queryRuntimeControlsPartial.mockRejectedValue(new Error("Resident bridge is disconnected"));
    const watching = renderContent();
    expect(await watching.findByText("Game.CT")).toBeTruthy();
    expect(await watching.findByText(/Live cheat state could not be refreshed/)).toBeTruthy();

    // Every read from here answers with the table cleared, which is what the
    // writes below are doing while the new panel is not looking.
    const cleared: any = status();
    cleared.profiles[0].table_sha256 = null;
    cleared.profiles[0].execution_consent_sha256 = null;
    cleared.tables = [];
    api.getStatus.mockResolvedValue(cleared);

    await act(async () => { confirm.props.onOK(); });

    await waitFor(() => expect(watching.queryByText("Game.CT")).toBeNull());
    // And the read failure from the session that table had goes with it: it is
    // about the live state of a selected table, so with no table it cannot be
    // true of anything, and nothing re-hydrates a game whose table was taken
    // away under it.
    expect(watching.queryByText("Attention")).toBeNull();
    expect(watching.queryByText(/Live cheat state could not be refreshed/)).toBeNull();
  });

  it("asks even when closing the picker took the panel with it", async () => {
    // The question is a window this panel opens after closing another one, and
    // closing that one is itself a way for the panel to go. Dropping the
    // question when the panel has gone therefore dropped it into the gap it had
    // just made: the notification arrived, the window did not, and the table
    // went on applying. The window is Steam's and outlives the panel.
    api.getStatus.mockResolvedValue(pinnedStatus());
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results });
    // Held open, so the operation that raised the question still owns the
    // panel's latch and the question is still waiting on it when the panel goes.
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] })
      .mockReturnValue(new Promise(() => undefined));
    const refusal: any = new Error("“Health” did not switch on: Cheat Engine ran it and it went straight back off.");
    refusal.tableRefused = true;
    runtimeClient.applyRuntimeSelection.mockRejectedValue(refusal);
    const view = renderContent();

    const row = await screen.findByTestId("pinned-cheat-7");
    fireEvent.click(within(row).getByTestId("toggle"));
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(expect.objectContaining({
      body: "This table did not work.",
    })));
    expect(modalState.nodes.find((item: any) => item.type === DeckyConfirmModal)).toBeUndefined();

    // The panel goes while the question is still waiting, which is exactly what
    // closing the picker does on the device.
    await act(async () => { view.unmount(); });

    const confirm = modalState.nodes.find((item: any) => item.type === DeckyConfirmModal);
    expect(confirm?.props?.strTitle).toBe("This table did not work");
  });

  it("asks even when the latch it waits for is never released", async () => {
    // The wait is right: two callers raise this from inside their own action,
    // which owns the panel's latch until that action returns, and an answer
    // given while it is held is refused. Waiting forever is not: the question
    // is the only thing that gets a refused table out of the way, so a latch
    // that never comes free must not take it with it. The table went on
    // applying, and nothing anywhere said why.
    api.getStatus.mockResolvedValue(pinnedStatus());
    api.setExecutionConsent.mockResolvedValue({});
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results });
    // The reconciliation the catch runs after the refusal, never answered, so
    // the operation that started it owns the latch for good.
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] })
      .mockReturnValue(new Promise(() => undefined));
    const refusal: any = new Error("“Health” did not switch on: Cheat Engine ran it and it went straight back off.");
    refusal.tableRefused = true;
    runtimeClient.applyRuntimeSelection.mockRejectedValue(refusal);
    vi.useFakeTimers();
    try {
      renderContent();
      const row = await vi.waitFor(() => screen.getByTestId("pinned-cheat-7"));
      fireEvent.click(within(row).getByTestId("toggle"));
      await vi.waitFor(() => expect(decky.toast).toHaveBeenCalledWith(expect.objectContaining({
        body: "This table did not work.",
      })));
      expect(modalState.nodes.find((item: any) => item.type === DeckyConfirmModal)).toBeUndefined();

      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      const confirm = modalState.nodes.find((item: any) => item.type === DeckyConfirmModal);
      expect(confirm?.props?.strTitle).toBe("This table did not work");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not accept Stop using it and then drop it on the latch it waited for", async () => {
    // The wait above gives up on a latch that never comes free, so the question
    // is put while an operation still holds it. The answer then makes five
    // durable writes, and `runAction` refuses on the spot while that latch is
    // held: the dialog had already closed itself, so the press was accepted,
    // discarded, and reported as an operation the user never started, over a
    // table that went on applying.
    api.getStatus.mockResolvedValue(pinnedStatus());
    api.setExecutionConsent.mockResolvedValue({});
    api.blockTable.mockResolvedValue({});
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results });
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] })
      .mockReturnValue(new Promise(() => undefined));
    const refusal: any = new Error("“Health” did not switch on: Cheat Engine ran it and it went straight back off.");
    refusal.tableRefused = true;
    runtimeClient.applyRuntimeSelection.mockRejectedValue(refusal);
    vi.useFakeTimers();
    try {
      renderContent();
      const row = await vi.waitFor(() => screen.getByTestId("pinned-cheat-7"));
      fireEvent.click(within(row).getByTestId("toggle"));
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      const confirm = modalState.nodes.find((item: any) => item.type === DeckyConfirmModal);
      expect(confirm?.props?.strTitle).toBe("This table did not work");

      decky.toast.mockClear();
      await act(async () => { confirm.props.onOK(); });
      // Still held, so nothing durable may run yet, and nothing may claim it did.
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(api.blockTable).not.toHaveBeenCalled();
      // What the user is told is about their own table and what to do about it,
      // not about an operation they did not start.
      const bodies = decky.toast.mock.calls.map((call: any) => call[0]?.body);
      expect(bodies.some((body: string) => /still busy(.|\n)*not stopped/.test(body ?? ""))).toBe(true);
      expect(bodies).not.toContain("Another CE Decky operation is still running.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a busy latch and then stops using the table", async () => {
    resetSupportLog();
    // The other half: the operation holding the latch finishes shortly after
    // the press, and the answer the user gave is the one that happens.
    api.getStatus.mockResolvedValue(pinnedStatus());
    api.setExecutionConsent.mockResolvedValue({});
    api.blockTable.mockResolvedValue({});
    api.listBlockedTables.mockResolvedValue({ tables: [], reason: null });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results });
    let releaseReconcile: (value: any) => void = () => undefined;
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] })
      .mockReturnValue(new Promise((resolve) => { releaseReconcile = resolve; }));
    const refusal: any = new Error("“Health” did not switch on: Cheat Engine ran it and it went straight back off.");
    refusal.tableRefused = true;
    runtimeClient.applyRuntimeSelection.mockRejectedValue(refusal);
    vi.useFakeTimers();
    try {
      renderContent();
      const row = await vi.waitFor(() => screen.getByTestId("pinned-cheat-7"));
      fireEvent.click(within(row).getByTestId("toggle"));
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      const confirm = modalState.nodes.find((item: any) => item.type === DeckyConfirmModal);
      expect(confirm?.props?.strTitle).toBe("This table did not work");

      await act(async () => { confirm.props.onOK(); });
      expect(api.blockTable).not.toHaveBeenCalled();
      const press = readSupportLog().entries.find((entry) => entry.event === "ui.action" && entry.fields.action === "panel.table_refusal.stop");
      expect(press?.fields.interaction).toBeTruthy();
      // The operation that owned the latch finishes, within the answer's wait.
      await act(async () => {
        releaseReconcile({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] });
        await vi.advanceTimersByTimeAsync(100);
      });
      await vi.waitFor(() => expect(api.blockTable).toHaveBeenCalled());
      await vi.waitFor(() => expect(api.revokeTable).toHaveBeenCalledWith(10, SHA));
      await vi.waitFor(() => {
        const events = readSupportLog().entries.filter((entry) => entry.fields.interaction === press?.fields.interaction && entry.event.startsWith("panel.action_"));
        expect(events.map((entry) => entry.event)).toEqual(["panel.action_started", "panel.action_completed"]);
        expect(events.every((entry) => entry.fields.action === "panel.table_refusal.stop")).toBe(true);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a deletion that happened when the read after it fails", async () => {
    // The read is reconciliation. A deletion that succeeded is committed
    // whatever the read does, and reporting it as failed would leave the row
    // saying the press did not work while the retry meets a table that is no
    // longer there.
    api.getStatus.mockResolvedValue(status());
    api.deleteTable.mockResolvedValue({ sha256: SHA, size: 100 });
    renderContent();
    await screen.findByText("Game.CT");

    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    const picker = [...modalState.nodes].reverse().find((node: any) => node?.props?.onDelete);
    expect(picker).toBeTruthy();

    // The delete lands; the read after it does not.
    api.getStatus.mockRejectedValueOnce(new Error("the backend did not answer"));
    await act(async () => { await picker.props.onDelete(SHA); });

    expect(api.deleteTable).toHaveBeenCalledWith(SHA);
    // No failure was reported for a press that worked.
    const bodies = decky.toast.mock.calls.map((call: any) => call[0]?.body ?? "");
    expect(bodies.some((body: string) => /did not answer/.test(body))).toBe(false);
  });

  it("does not hold a committed deletion behind the read that follows it", async () => {
    // The read is reconciliation. Awaiting it left the row on screen, the
    // window's latch held and the way out blocked, for a table the backend had
    // already destroyed, for as long as an unrelated read took to answer.
    api.getStatus.mockResolvedValue(status());
    api.deleteTable.mockResolvedValue({ sha256: SHA, size: 100 });
    renderContent();
    await screen.findByText("Game.CT");

    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    const picker = [...modalState.nodes].reverse().find((node: any) => node?.props?.onDelete);
    expect(picker).toBeTruthy();

    // A read that never answers at all.
    api.getStatus.mockReturnValueOnce(new Promise(() => undefined));
    let settled = false;
    await act(async () => {
      void picker.props.onDelete(SHA).then(() => { settled = true; });
    });
    expect(settled).toBe(true);
    expect(api.deleteTable).toHaveBeenCalledWith(SHA);
  });

  it("asks again about a table whose question could not be put the first time", async () => {
    // The guard that keeps one question to one table used to be taken when it
    // was decided to ask, several awaits before the window opens. Anything that
    // stopped the wait in between left the table recorded as asked about with
    // nothing having been asked, and every later refusal returned at that
    // guard: a table that refused every cheat could be applied for as long as
    // the user cared to press, and the one question that would have retired it
    // was never put again.
    api.getStatus.mockResolvedValue(pinnedStatus());
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] });
    const refusal: any = new Error("“Health” did not switch on: Cheat Engine ran it and it went straight back off.");
    refusal.tableRefused = true;
    runtimeClient.applyRuntimeSelection.mockRejectedValue(refusal);
    renderContent();

    const toggle = async () => {
      const row = await screen.findByTestId("pinned-cheat-7");
      fireEvent.click(within(row).getByTestId("toggle"));
    };

    // The first question cannot be put at all.
    modalState.failTitle = "This table did not work";
    await toggle();
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(expect.objectContaining({
      body: "This table did not work.",
    })));
    expect(modalState.nodes.find((item: any) => item.type === DeckyConfirmModal)).toBeUndefined();

    // The next press is asked, because nothing was ever asked before it.
    await toggle();
    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });
    expect(confirm.props.strTitle).toBe("This table did not work");
  });

  it("waits for the latch its own toggle holds before asking what to do", async () => {
    // The dialog is raised from inside the toggle's `runAction`, which owns the
    // global latch until that call returns - and the reconciliation after the
    // refusal is several round trips. Asking while the latch was held closed
    // the dialog and had the answer rejected as "another operation is still
    // running": nothing happened, and nothing said so.
    api.getStatus.mockResolvedValue(pinnedStatus());
    api.setExecutionConsent.mockResolvedValue({});
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results });
    // The reconciliation the catch runs after the refusal, held open so the
    // originating operation still owns the latch.
    let releaseReconcile!: (value: any) => void;
    const reconciling = new Promise((resolve) => { releaseReconcile = resolve; });
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] })
      .mockReturnValue(reconciling);
    const refusal: any = new Error("“Health” did not switch on: Cheat Engine ran it and it went straight back off.");
    refusal.tableRefused = true;
    runtimeClient.applyRuntimeSelection.mockRejectedValue(refusal);
    renderContent();

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-7")).getByTestId("toggle"));
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(expect.objectContaining({
      body: "This table did not work.",
    })));

    // Reported already, but not yet asked: the latch is still held.
    expect(modalState.nodes.find((item: any) => item.type === DeckyConfirmModal)).toBeUndefined();

    // Long enough that any deadline worth picking would have fired: the wait is
    // on the latch being released, not on a clock.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });
    expect(modalState.nodes.find((item: any) => item.type === DeckyConfirmModal)).toBeUndefined();

    await act(async () => {
      releaseReconcile({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] });
      await Promise.resolve();
    });

    const dialog = await waitFor(() => {
      const node = modalState.nodes.find((item: any) => item.type === DeckyConfirmModal);
      expect(node).toBeTruthy();
      return node;
    });
    dialog.props.onOK();
    await waitFor(() => expect(api.revokeTable).toHaveBeenCalledWith(10, SHA));
  });

  it("controls a pinned cheat from home and persists the confirmed state", async () => {
    const confirmed = { generation: 2, record_id: 7, ok: true, active: false, value: "100", error: null };
    api.getStatus.mockResolvedValue(pinnedStatus());
    api.setRememberedCheats.mockResolvedValue({});
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results: [confirmed] });
    runtimeClient.queryRuntimeControls
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: liveRuntime().status.results })
      .mockResolvedValue({ envelope: liveRuntime(), results: [confirmed] });
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: liveRuntime().status.results , unavailable: [] })
      .mockResolvedValue({ envelope: liveRuntime(), results: [confirmed] , unavailable: [] });
    renderContent();

    const row = await screen.findByTestId("pinned-cheat-7");
    expect(row.textContent).toContain("Health");
    fireEvent.click(within(row).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledWith(10, [
      { record_id: 7, active: false, value: null, structure: ["Health"], label: "Health" },
    ]));
    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalledWith(10, SHA, [
      { record_id: 7, active: false, value: "100" },
    ]));
  });

  it("keeps pinned rows visible after a rejected runtime mutation", async () => {
    const live = liveRuntime();
    api.getStatus.mockResolvedValue(pinnedStatus());
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockRejectedValue(new Error("activation did not settle"));
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: live,
      results: live.status.results,
      unavailable: [],
    });
    renderContent();

    const row = await screen.findByTestId("pinned-cheat-7");
    fireEvent.click(within(row).getByTestId("toggle"));

    expect(await screen.findByText("activation did not settle")).toBeTruthy();
    expect(screen.getByTestId("pinned-cheat-7")).toBeTruthy();
  });

  it("refuses a pinned value cheat that has no value to switch on with", async () => {
    // Pin commits on its own press, so Cancel closes the picker without ever
    // reaching the Apply that refuses a value control with nothing in it. The
    // panel has nowhere to type one, so the switch could only ever have sent an
    // activation with no value, which freezes whatever the game held at that
    // instant.
    const snapshot = pinnedStatus();
    snapshot.profiles[0].remembered = [];
    const blank = liveRuntime();
    blank.status.results = [{ generation: 1, record_id: 7, ok: true, active: false, value: null, error: null }];
    api.getStatus.mockResolvedValue(snapshot);
    api.getRuntimeStatus.mockResolvedValue(blank);
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: blank, results: blank.status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: blank, results: blank.status.results, unavailable: [] });
    renderContent();

    const row = await screen.findByTestId("pinned-cheat-7");
    fireEvent.click(within(row).getByTestId("toggle"));

    expect(await screen.findByText(/Health needs a value before it can be switched on/)).toBeTruthy();
    expect(runtimeClient.applyRuntimeSelection).not.toHaveBeenCalled();
  });

  it("writes the value the row shows, rather than one nothing displayed", async () => {
    // Three resolutions of one number - the row's, the refusal's and the
    // command's - reading three different sources. A row showing what Cheat
    // Engine holds while the press sent what Configure stored is a switch that
    // does not mean what the row above it says.
    const snapshot = pinnedStatus();
    snapshot.profiles[0].remembered = [];
    (snapshot.profiles[0] as any).configured_values = [{ record_id: 7, value: "100" }];
    const live = liveRuntime();
    live.status.results = [{ generation: 1, record_id: 7, ok: true, active: false, value: "40", error: null }];
    api.getStatus.mockResolvedValue(snapshot);
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: live.status.results, unavailable: [] });
    renderContent();

    const row = await screen.findByTestId("pinned-cheat-7");
    expect(row.textContent).toContain("= 100");
    fireEvent.click(within(row).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledWith(10, [
      { record_id: 7, active: true, value: "100", structure: ["Health"], label: "Health" },
    ]));
  });

  it("switches a pinned value cheat on with the value it was proven to have", async () => {
    // Cheat Engine cannot read this record yet, so the row shows the choice
    // this table confirmed. The press used to send nothing at all, which
    // enables the record on whatever the game happens to hold - the exact state
    // the missing-value refusal exists to prevent, reached through the one
    // screen with nowhere to type a number.
    const snapshot = pinnedStatus();
    const live = liveRuntime();
    live.status.results = [{ generation: 1, record_id: 7, ok: true, active: false, value: null, error: null }];
    api.getStatus.mockResolvedValue(snapshot);
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results: live.status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: live.status.results, unavailable: [] });
    renderContent();

    const row = await screen.findByTestId("pinned-cheat-7");
    expect(row.textContent).toContain("= 100");
    fireEvent.click(within(row).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledWith(10, [
      { record_id: 7, active: true, value: "100", structure: ["Health"], label: "Health" },
    ]));
  });

  it("switches a pinned switch off at its own off key, not by releasing it", async () => {
    // Releasing a frozen record leaves it at the value it was frozen at, so a
    // pinned cheat switched off here read as off on the panel and went on
    // running in the game. Configure cheats has carried both keys all along.
    const binary = {
      ...inspect,
      controls: [{
        id: 7, description: "Godmode", path: ["Godmode"], structure: ["Godmode"], variable_type: "4 Bytes", kind: "dropdown",
        group_header: false, has_assembler_script: false,
        dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: true,
        switch_on_value: "1",
      }],
    };
    const live = liveRuntime();
    live.status.results = [{ generation: 1, record_id: 7, ok: true, active: true, value: "1", error: null }];
    const confirmed = [{ generation: 2, record_id: 7, ok: true, active: false, value: "0", error: null }];
    api.getStatus.mockResolvedValue(pinnedStatus());
    api.inspectTableSha.mockResolvedValue(binary);
    api.getRuntimeStatus.mockResolvedValue(live);
    api.setRememberedCheats.mockResolvedValue({});
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: confirmed });
    runtimeClient.queryRuntimeControls
      .mockResolvedValueOnce({ envelope: live, results: live.status.results })
      .mockResolvedValue({ envelope: live, results: confirmed });
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: live, results: live.status.results, unavailable: [] })
      .mockResolvedValue({ envelope: live, results: confirmed, unavailable: [] });
    renderContent();

    const row = await screen.findByTestId("pinned-cheat-7");
    fireEvent.click(within(row).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledWith(10, [
      {
        record_id: 7, active: false, value: null, switch_values: { on: "1", off: "0" },
        structure: ["Godmode"], label: "Godmode",
      },
    ]));
  });

  it("says which script holds the address of a pinned switch going off, with what is under it, and keeps no unwritten key", async () => {
    const flag = (id: number, structure: string[], more: Record<string, unknown> = {}) => ({
      id, description: structure.at(-1), path: structure, structure, variable_type: "4 Bytes", kind: "dropdown",
      group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false, switch_on_value: "1", ...more,
    });
    const script = (id: number, name: string) => ({
      ...flag(id, [name]), variable_type: "Auto Assembler Script", kind: "script", has_assembler_script: true, dropdown_values: [], switch_on_value: null });
    const controls = [script(400, "Allocate"), script(401, "Pinned"), flag(402, ["bGod"], { owner_script_id: 400 }),
      flag(403, ["Pinned", "bFly"], { owner_script_id: 400 })];
    const read = (active: boolean) => controls.map(({ id }) =>
      ({ generation: 1, record_id: id, ok: true, active: id === 400 ? false : active, value: id < 402 ? null : "1", error: null }));
    for (const [pinned, off] of [[402, [402]], [401, [403, 401]]] as [number, number[]][]) {
      const live = liveRuntime();
      live.status.results = read(true);
      api.getRuntimeStatus.mockResolvedValue(live);
      api.setRememberedCheats.mockClear();
      api.setRememberedCheats.mockResolvedValue({});
      runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results: read(true) });
      runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: read(true), unavailable: [] });
      runtimeClient.applyRuntimeSelection.mockImplementation(async () => {
        runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: read(false), unavailable: [] });
        return { envelope: live, results: read(false), offNotWritten: off.filter((id) => id > 401) };
      });
      const snapshot = status(true);
      snapshot.profiles[0].pinned = [pinned];
      api.getStatus.mockResolvedValue(snapshot);
      api.inspectTableSha.mockResolvedValue({ ...inspect, total_entries: 4, controls, script_switch_ids: [402, 403] });
      renderContent();

      fireEvent.click(within(await screen.findByTestId(`pinned-cheat-${pinned}`)).getByTestId("toggle"));

      await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
      const sent: any[] = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
      const flagSent = sent.find((state) => state.record_id === off[0]);
      expect(flagSent).toMatchObject({ active: false, stands_on: { scripts: off[0] === 403 ? [401, 400] : [400], any: false } });
      expect(api.setRememberedCheats.mock.calls.at(-1)![2].find((item: any) => item.record_id === off[0])).toEqual(
        { record_id: off[0], active: false, value: null });
      cleanup();
    }
  });

  it("refuses to control a record this exact table did not pin", async () => {
    api.getStatus.mockResolvedValue(status(true));
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();
    expect(screen.queryByTestId("pinned-cheat-7")).toBeNull();
    expect(runtimeClient.applyRuntimeSelection).not.toHaveBeenCalled();
  });

  it("switches on enclosing scripts before a pinned child cheat", async () => {
    const nested = {
      ...inspect,
      total_entries: 2,
      controls: [
        { id: 20, description: "Party Damage Reduction", path: ["Party Damage Reduction"], structure: ["Party Damage Reduction"], variable_type: "Auto Assembler Script", kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false },
        { id: 21, description: "Reduction %", path: ["Party Damage Reduction", "Reduction %"], structure: ["Party Damage Reduction", "Reduction %"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
      ],
    };
    const initial = [
      { generation: 1, record_id: 20, ok: true, active: false, value: null, error: null },
      { generation: 2, record_id: 21, ok: true, active: false, value: "40", error: null },
    ];
    const confirmed = initial.map((result) => ({ ...result, active: true }));
    const snapshot = pinnedStatus();
    snapshot.profiles[0].pinned = [21];
    snapshot.profiles[0].remembered = [];
    api.getStatus.mockResolvedValue(snapshot);
    api.inspectTableSha.mockResolvedValue(nested);
    const live = liveRuntime();
    live.status.results = initial;
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.queryRuntimeControls
      .mockResolvedValueOnce({ envelope: live, results: initial })
      .mockResolvedValue({ envelope: live, results: confirmed });
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: live, results: initial , unavailable: [] })
      .mockResolvedValue({ envelope: live, results: confirmed , unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: confirmed });
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();

    const row = await screen.findByTestId("pinned-cheat-21");
    fireEvent.click(within(row).getByTestId("toggle"));

    // The child carries the value its row shows rather than nothing: a switch
    // states the value it is turning on with, and what it reads before its
    // script runs is not what that script leaves in it, so it waits for the
    // script. The script above it takes no value, because it has none.
    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledWith(10, [
      { record_id: 20, active: true, value: null, structure: ["Party Damage Reduction"], label: "Party Damage Reduction" },
      { record_id: 21, active: true, value: "40", structure: ["Party Damage Reduction", "Reduction %"], label: "Reduction %", after: [20] },
    ]));
  });

  // A table whose cheat is a script with its setting under it, all inside the
  // script that installs the table's hooks: `Jump Height` is the user's switch,
  // `Multiplier` is its optional setting, `Activate` is machinery.
  const chained = {
    ...inspect,
    total_entries: 3,
    controls: [
      { id: 30, description: "Activate", path: ["Activate"], structure: ["Activate"], variable_type: "Auto Assembler Script", kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false },
      { id: 31, description: "Jump Height", path: ["Activate", "Jump Height"], structure: ["Activate", "Jump Height"], variable_type: "Auto Assembler Script", kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false },
      { id: 32, description: "Multiplier", path: ["Activate", "Jump Height", "Multiplier"], structure: ["Activate", "Jump Height", "Multiplier"], variable_type: "Float", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
    ],
  };

  function renderChained(pinned: number[], before: any[], after: any[], inspection: any = chained, remembered: any[] = [], configured: any[] = []) {
    const snapshot = pinnedStatus();
    snapshot.profiles[0].pinned = pinned;
    snapshot.profiles[0].remembered = remembered;
    snapshot.profiles[0].configured_values = configured;
    api.getStatus.mockResolvedValue(snapshot);
    api.inspectTableSha.mockResolvedValue(inspection);
    const live = liveRuntime();
    live.status.results = before;
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.queryRuntimeControls
      .mockResolvedValueOnce({ envelope: live, results: before })
      .mockResolvedValue({ envelope: live, results: after });
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: live, results: before, unavailable: [] })
      .mockResolvedValue({ envelope: live, results: after, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: live, results: after });
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();
  }

  it("switches a pinned script on with its setting off, and keeps it on", async () => {
    // Its setting is off, so judged from structure alone the script was
    // residue the moment it was switched on: the same request carried it on
    // and off, and the panel refused that as a duplicate MemoryRecord.
    renderChained([31], [
      { generation: 1, record_id: 30, ok: true, active: false, value: null, error: null },
      { generation: 1, record_id: 31, ok: true, active: false, value: null, error: null },
      { generation: 1, record_id: 32, ok: true, active: false, value: "2", error: null },
    ], [
      { generation: 2, record_id: 30, ok: true, active: true, value: null, error: null },
      { generation: 2, record_id: 31, ok: true, active: true, value: null, error: null },
      { generation: 2, record_id: 32, ok: true, active: false, value: "2", error: null },
    ]);

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-31")).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    const desired = runtimeClient.applyRuntimeSelection.mock.calls[0][1];
    expect(desired.map((item: any) => [item.record_id, item.active])).toEqual([[30, true], [31, true]]);
    // The script is the user's choice and is remembered as one; the script
    // around it is CE Decky's own, so it is not.
    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
    expect(api.setRememberedCheats.mock.calls[0][2]).toEqual([{ record_id: 31, active: true, value: null }]);
  });

  it("gives a pinned script the setting saved for it, once and unfrozen", async () => {
    renderChained([31], [
      { generation: 1, record_id: 30, ok: true, active: false, value: null, error: null },
      { generation: 1, record_id: 31, ok: true, active: false, value: null, error: null },
      { generation: 1, record_id: 32, ok: true, active: false, value: "2", error: null },
    ], [
      { generation: 2, record_id: 30, ok: true, active: true, value: null, error: null },
      { generation: 2, record_id: 31, ok: true, active: true, value: null, error: null },
      { generation: 2, record_id: 32, ok: true, active: false, value: "3", error: null },
    ], chained, [], [{ record_id: 32, value: "3" }]);

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-31")).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    const desired = runtimeClient.applyRuntimeSelection.mock.calls[0][1];
    expect(desired.map((item: any) => [item.record_id, item.active, item.value])).toEqual([[30, true, null], [31, true, null], [32, null, "3"]]);
  });

  it("leaves a script switched on earlier alone when another pinned cheat is pressed", async () => {
    // On the device: `Infinite Health` was on with its setting off, and
    // switching the jump cheat on switched it off as residue. Nothing was
    // switched off by that press, so nothing can have become residue.
    const withHealth = {
      ...chained,
      total_entries: 5,
      controls: [
        ...chained.controls,
        { id: 33, description: "Infinite Health", path: ["Activate", "Infinite Health"], structure: ["Activate", "Infinite Health"], variable_type: "Auto Assembler Script", kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false },
        { id: 34, description: "Health %", path: ["Activate", "Infinite Health", "Health %"], structure: ["Activate", "Infinite Health", "Health %"], variable_type: "Float", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
      ],
    };
    const state = (active: Record<number, boolean>, generation: number) => [30, 31, 32, 33, 34].map((id) => ({
      generation, record_id: id, ok: true, active: active[id] ?? false, value: id === 32 || id === 34 ? "2" : null, error: null,
    }));
    renderChained([31], state({ 30: true, 33: true }, 1), state({ 30: true, 31: true, 33: true }, 2), withHealth);

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-31")).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    const desired = runtimeClient.applyRuntimeSelection.mock.calls[0][1];
    expect(desired.map((item: any) => [item.record_id, item.active])).toEqual([[31, true]]);
  });

  it("counts a script by its shape, and a pinned one as a cheat whatever its shape", async () => {
    // On the device, with only `Infinite Health` on, the panel said "0 active
    // (2 scripts)" above its own switch reading on. A script holding only its
    // settings counts as a cheat; one holding scripts is machinery, unless the
    // user pinned it, because a table carries no mark that tells them apart.
    const on = [
      { generation: 1, record_id: 30, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 31, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 32, ok: true, active: false, value: "2", error: null },
    ];
    renderChained([31], on, on);
    expect(await screen.findByText("1 active (1 script)")).toBeTruthy();
    cleanup();

    renderChained([30, 31], on, on);
    expect(await screen.findByText("2 active")).toBeTruthy();
  });

  it("switches what is on under a pinned script off with it, and remembers it off", async () => {
    // On the device the jump script went off and its `Multiplier` stayed on:
    // frozen, doing nothing, and remembered on, so the next auto-load switched
    // the script back on for it.
    renderChained([31], [
      { generation: 1, record_id: 30, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 31, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 32, ok: true, active: true, value: "2", error: null },
    ], [
      { generation: 2, record_id: 30, ok: true, active: false, value: null, error: null },
    ]);

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-31")).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    const desired = runtimeClient.applyRuntimeSelection.mock.calls[0][1];
    expect(desired.map((item: any) => [item.record_id, item.active])).toEqual([[31, false], [32, false], [30, false]]);
    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
    expect(api.setRememberedCheats.mock.calls[0][2]).toEqual([
      { record_id: 31, active: false, value: null },
      { record_id: 32, active: false, value: null },
    ]);
  });

  it("keeps a script chosen earlier on and remembered when the last cheat under it is switched off", async () => {
    // `Jump Height` was switched on by hand and is remembered on. Switching
    // off `Multiplier` under it released it as residue, because only a choice
    // made in the same press counted, and the next press anywhere cleared its
    // remembered entry because every enclosing script was treated as CE
    // Decky's own.
    const state = (on: number[], generation: number) => [30, 31, 32].map((id) => ({
      generation, record_id: id, ok: true, active: on.includes(id), value: id === 32 ? "2" : null, error: null,
    }));
    renderChained([32], state([30, 31, 32], 1), state([30, 31], 2), chained, [
      { record_id: 31, active: true, value: null },
      { record_id: 32, active: true, value: "2" },
    ]);

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-32")).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1].map((item: any) => [item.record_id, item.active])).toEqual([[32, false]]);
    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
    expect(api.setRememberedCheats.mock.calls[0][2]).toEqual([
      { record_id: 31, active: true, value: null },
      { record_id: 32, active: false, value: "2" },
    ]);
  });

  it("switches a pinned value off alone when values sit under it, or it under one", async () => {
    // A value record holding others creates none of them. Switching the
    // parent off took the child with it, and switching the last child off
    // unfroze the parent as though it were a script left with nothing to do.
    const values = {
      ...chained,
      total_entries: 2,
      controls: [
        { id: 40, description: "Player", path: ["Player"], structure: ["Player"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
        { id: 41, description: "Health", path: ["Player", "Health"], structure: ["Player", "Health"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
      ],
    };
    const state = (on: number[], generation: number) => [40, 41].map((id) => ({
      generation, record_id: id, ok: true, active: on.includes(id), value: "100", error: null,
    }));

    renderChained([40, 41], state([40, 41], 1), state([40], 2), values);
    fireEvent.click(within(await screen.findByTestId("pinned-cheat-41")).getByTestId("toggle"));
    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1].map((item: any) => [item.record_id, item.active])).toEqual([[41, false]]);
    cleanup();
    runtimeClient.applyRuntimeSelection.mockClear();

    renderChained([40, 41], state([40, 41], 1), state([41], 2), values);
    fireEvent.click(within(await screen.findByTestId("pinned-cheat-40")).getByTestId("toggle"));
    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1].map((item: any) => [item.record_id, item.active])).toEqual([[40, false]]);
  });

  it("only releases a flag under it whose off key is not known to be safe", async () => {
    // Writing a table's own flag off is what killed a game minutes later, so a
    // flag the hook reader did not prove safe keeps its key, and is remembered
    // off with no value rather than beside its on key.
    const withFlag = {
      ...chained,
      total_entries: 4,
      controls: [
        ...chained.controls,
        {
          id: 33, description: "bJump", path: ["Activate", "Jump Height", "bJump"], structure: ["Activate", "Jump Height", "bJump"],
          variable_type: "Byte", kind: "dropdown", group_header: false, has_assembler_script: false,
          dropdown_values: [["0", "Off"], ["1", "On"]], dropdown_read_only: false,
          switch_on_value: "1", declared_default: "1", switch_off_is_safe: false,
        },
      ],
    };
    const before = [30, 31, 33].map((id) => ({ generation: 1, record_id: id, ok: true, active: true, value: id === 33 ? "1" : null, error: null }));
    const after = [
      { generation: 2, record_id: 30, ok: true, active: false, value: null, error: null },
      { generation: 2, record_id: 33, ok: true, active: false, value: "1", error: null },
    ];
    renderChained([31], before, after, withFlag);

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-31")).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    const flag = runtimeClient.applyRuntimeSelection.mock.calls[0][1].find((item: any) => item.record_id === 33);
    expect(flag).toMatchObject({ active: false, value: null });
    expect(flag.switch_values).toBeUndefined();
    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
    expect(api.setRememberedCheats.mock.calls[0][2]).toContainEqual({ record_id: 33, active: false, value: null });
  });

  it("still releases the scripts a pinned cheat needed once it is switched off", async () => {
    // What the user chose is spared; what CE Decky switched on to reach it is
    // not. With the last cheat under them off, both scripts are residue.
    renderChained([32], [
      { generation: 1, record_id: 30, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 31, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 32, ok: true, active: true, value: "2", error: null },
    ], [
      { generation: 2, record_id: 30, ok: true, active: false, value: null, error: null },
    ]);

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-32")).getByTestId("toggle"));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    const desired = runtimeClient.applyRuntimeSelection.mock.calls[0][1];
    expect(desired.map((item: any) => [item.record_id, item.active])).toEqual([[32, false], [31, false], [30, false]]);
  });

  it("disables nested children before the scripts that create them", async () => {
    const nested = {
      ...inspect,
      total_entries: 2,
      controls: [
        { id: 20, description: "Parent", path: ["Parent"], structure: ["Parent"], variable_type: "Auto Assembler Script", kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false },
        { id: 21, description: "Child", path: ["Parent", "Child"], structure: ["Parent", "Child"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
      ],
    };
    const results = [
      { generation: 1, record_id: 20, ok: true, active: true, value: null, error: null },
      { generation: 2, record_id: 21, ok: true, active: true, value: "40", error: null },
    ];
    api.inspectTableSha.mockResolvedValue(nested);
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ ...{ envelope: live, results }, unavailable: [] });
    runtimeClient.deactivateAllActiveControls.mockResolvedValue({ queried: 2, active: 2, deactivated: 2, deactivatedIds: [21, 20], corrected: 0, correctedIds: [], writtenOffIds: [], envelope: live });
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();

    // Two records are on, and the script holds only the value under it, so by
    // its shape it is a cheat with its setting rather than machinery and both
    // count. Machinery is a script holding another script.
    await screen.findByText("2 active");
    const disable = await screen.findByRole("button", { name: "Disable all" });
    fireEvent.click(disable);

    await waitFor(() => expect(runtimeClient.deactivateAllActiveControls).toHaveBeenCalledWith(
      10, [21, 20], new Map(), new Map(), { scripts: new Set([20]), behind: new Map() }));
  });

  it("remembers only the cheats Disable all actually switched off", async () => {
    // Marking the whole table as touched wrote an explicit "off" for records
    // that were never on, for the enclosing script that is CE Decky's own
    // machinery, and for children that ceased to exist when it went off - and
    // the next Auto-load then waited for MemoryRecords that could not appear.
    const nested = {
      ...inspect,
      total_entries: 3,
      controls: [
        { id: 20, description: "Parent", path: ["Parent"], structure: ["Parent"], variable_type: "Auto Assembler Script", kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false },
        { id: 21, description: "Child", path: ["Parent", "Child"], structure: ["Parent", "Child"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
        { id: 22, description: "Other", path: ["Parent", "Other"], structure: ["Parent", "Other"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
      ],
    };
    const results = [
      { generation: 1, record_id: 20, ok: true, active: true, value: null, error: null },
      { generation: 2, record_id: 21, ok: true, active: true, value: "40", error: null },
      { generation: 3, record_id: 22, ok: true, active: false, value: "7", error: null },
    ];
    api.inspectTableSha.mockResolvedValue(nested);
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    const after = [
      { generation: 4, record_id: 20, ok: true, active: false, value: null, error: null },
      { generation: 5, record_id: 22, ok: true, active: false, value: "7", error: null },
    ];
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: live, results, unavailable: [] })
      .mockResolvedValue({ envelope: live, results: after, unavailable: [{ generation: 6, record_id: 21, ok: false, active: null, value: null, error: "MemoryRecord missing", error_code: "record_missing" }] });
    // Only the child and its script were active, so only they were switched off.
    runtimeClient.deactivateAllActiveControls.mockResolvedValue({
      queried: 3, active: 2, deactivated: 2, deactivatedIds: [21, 20], corrected: 0, correctedIds: [], writtenOffIds: [], envelope: live,
    });
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();

    await screen.findByText("2 active");
    fireEvent.click(await screen.findByRole("button", { name: "Disable all" }));

    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
    const [, , remembered] = api.setRememberedCheats.mock.calls[0];
    const ids = remembered.map((item: any) => item.record_id);
    expect(ids).not.toContain(20);
    expect(ids).not.toContain(22);
    expect(remembered.find((item: any) => item.record_id === 21)).toEqual({ record_id: 21, active: false, value: null });
  });

  it("keeps the values of what Disable all switched off, and forgets only a switch's key", async () => {
    // A value is what the user set and is kept: Auto-load writes none for a
    // record whose script stays off. A switch's key is the table's, and the on
    // key replayed beside off under a running script is the cheat on.
    const nested = {
      ...inspect,
      total_entries: 3,
      controls: [
        { id: 20, description: "Parent", path: ["Parent"], structure: ["Parent"], variable_type: "Auto Assembler Script", kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false },
        { id: 21, description: "Child", path: ["Parent", "Child"], structure: ["Parent", "Child"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
        { id: 23, description: "Gold", path: ["Gold"], structure: ["Gold"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
        { id: 24, description: "bFlag", path: ["Parent", "bFlag"], structure: ["Parent", "bFlag"], variable_type: "Byte", kind: "dropdown", group_header: false, has_assembler_script: false, dropdown_values: [["0", "Off"], ["1", "On"]], dropdown_read_only: false, switch_on_value: "1" },
      ],
    };
    const snapshot = status(true);
    snapshot.profiles[0].remembered = [
      { record_id: 21, active: true, value: "40" },
      { record_id: 23, active: true, value: "500" },
      { record_id: 24, active: true, value: "1" },
    ];
    api.getStatus.mockResolvedValue(snapshot);
    const results = [
      { generation: 1, record_id: 20, ok: true, active: true, value: null, error: null },
      { generation: 2, record_id: 21, ok: true, active: true, value: "40", error: null },
      { generation: 3, record_id: 23, ok: true, active: true, value: "500", error: null },
      { generation: 3, record_id: 24, ok: true, active: true, value: "1", error: null },
    ];
    api.inspectTableSha.mockResolvedValue(nested);
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    const after = [
      { generation: 4, record_id: 20, ok: true, active: false, value: null, error: null },
      { generation: 5, record_id: 23, ok: true, active: false, value: "500", error: null },
      { generation: 5, record_id: 24, ok: true, active: false, value: "1", error: null },
    ];
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: live, results, unavailable: [] })
      .mockResolvedValue({ envelope: live, results: after, unavailable: [{ generation: 6, record_id: 21, ok: false, active: null, value: null, error: "MemoryRecord missing", error_code: "record_missing" }] });
    runtimeClient.deactivateAllActiveControls.mockResolvedValue({
      queried: 4, active: 4, deactivated: 4, deactivatedIds: [21, 24, 23, 20], corrected: 0, correctedIds: [], writtenOffIds: [], envelope: live,
    });
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();

    await screen.findByText(/^\d+ active/);
    fireEvent.click(await screen.findByRole("button", { name: "Disable all" }));

    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
    const [, , remembered] = api.setRememberedCheats.mock.calls[0];
    expect(remembered.find((item: any) => item.record_id === 21)).toEqual({ record_id: 21, active: false, value: "40" });
    expect(remembered.find((item: any) => item.record_id === 23)).toEqual({ record_id: 23, active: false, value: "500" });
    expect(remembered.find((item: any) => item.record_id === 24)).toEqual({ record_id: 24, active: false, value: null });
  });

  it("forgets a cheat remembered on that Disable all found gone with its script", async () => {
    // Already missing because its script was off, so the call counted it off
    // without sending it anything, and it stayed remembered on: the next
    // Auto-load switched it back on. A record missing with no stopped script
    // around it proves nothing and keeps what was remembered.
    const nested = {
      ...inspect,
      total_entries: 4,
      controls: [
        { id: 20, description: "Parent", path: ["Parent"], structure: ["Parent"], variable_type: "Auto Assembler Script", kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false },
        { id: 21, description: "Child", path: ["Parent", "Child"], structure: ["Parent", "Child"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
        { id: 23, description: "Gold", path: ["Gold"], structure: ["Gold"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
        { id: 25, description: "Ghost", path: ["Ghost"], structure: ["Ghost"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
      ],
    };
    const snapshot = status(true);
    snapshot.profiles[0].remembered = [
      { record_id: 21, active: true, value: "40" },
      { record_id: 23, active: true, value: "500" },
      { record_id: 25, active: true, value: "9" },
    ];
    api.getStatus.mockResolvedValue(snapshot);
    const missing = (recordId: number) => ({ generation: 6, record_id: recordId, ok: false, active: null, value: null, error: "MemoryRecord missing", error_code: "record_missing" });
    const results = [
      { generation: 1, record_id: 20, ok: true, active: false, value: null, error: null },
      { generation: 3, record_id: 23, ok: true, active: true, value: "500", error: null },
    ];
    api.inspectTableSha.mockResolvedValue(nested);
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    const after = [
      { generation: 4, record_id: 20, ok: true, active: false, value: null, error: null },
      { generation: 5, record_id: 23, ok: true, active: false, value: "500", error: null },
    ];
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: live, results, unavailable: [missing(21), missing(25)] })
      .mockResolvedValue({ envelope: live, results: after, unavailable: [missing(21), missing(25)] });
    runtimeClient.deactivateAllActiveControls.mockResolvedValue({
      queried: 4, active: 1, deactivated: 1, deactivatedIds: [23], corrected: 0, correctedIds: [], writtenOffIds: [], envelope: live,
    });
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();

    await screen.findByText(/^\d+ active/);
    fireEvent.click(await screen.findByRole("button", { name: "Disable all" }));

    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
    const [, , remembered] = api.setRememberedCheats.mock.calls[0];
    expect(remembered.find((item: any) => item.record_id === 21)).toEqual({ record_id: 21, active: false, value: "40" });
    expect(remembered.find((item: any) => item.record_id === 23)).toEqual({ record_id: 23, active: false, value: "500" });
    expect(remembered.find((item: any) => item.record_id === 25)).toEqual({ record_id: 25, active: true, value: "9" });
  });

  it("writes the only entry of a read-only list from a pinned press, and remembers it", async () => {
    const single = {
      id: 308, description: "Mode", path: ["Mode"], structure: ["Mode"], variable_type: "4 Bytes", kind: "dropdown",
      group_header: false, has_assembler_script: false, dropdown_values: [["3", "Hardcore"]], dropdown_read_only: true,
    };
    const snapshot = status(true);
    snapshot.profiles[0].pinned = [308];
    api.getStatus.mockResolvedValue(snapshot);
    api.inspectTableSha.mockResolvedValue({ ...inspect, total_entries: 1, controls: [single] });
    // Nothing readable and nothing saved, which is a refusal for any other value.
    const results = [{ generation: 1, record_id: 308, ok: true, active: false, value: "??", error: null }];
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockImplementation(async () => {
      runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
        envelope: live, results: [{ ...results[0], active: true, value: "3" }], unavailable: [],
      });
      return { envelope: live, results };
    });
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();

    fireEvent.click(within(await screen.findByTestId("pinned-cheat-308")).getByTestId("toggle"));

    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
    expect(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1]).toEqual([
      expect.objectContaining({ record_id: 308, active: true, value: "3" }),
    ]);
    expect(api.setRememberedCheats.mock.calls[0][2]).toEqual([{ record_id: 308, active: true, value: "3" }]);
  });

  it("remembers off what Disable all found already off, and writes only the backend's off keys", async () => {
    // Remembered on and reading off already, so the call sent it nothing and
    // it stayed remembered on for the next Auto-load. And every switch's own
    // off key was written, including a flag whose off write is not proven safe,
    // which the backend leaves out of the keys it hands over.
    const flag = (id: number, name: string, structure: string[]) => ({
      id, description: name, path: structure, structure, variable_type: "Byte", kind: "dropdown", group_header: false,
      has_assembler_script: false, dropdown_values: [["0", "Off"], ["1", "On"]], dropdown_read_only: false, switch_on_value: "1",
    });
    const nested = {
      ...inspect,
      total_entries: 7,
      // 28 is the game's own memory, which nobody here has answered for; 29 a
      // flag the script allocates; 30 remembered; 31 typed on as a field.
      switch_off_values: [[26, "0"], [28, "0"], [29, "0"], [30, "0"], [31, "0"]],
      script_switch_ids: [29],
      controls: [
        { id: 20, description: "Parent", path: ["Parent"], structure: ["Parent"], variable_type: "Auto Assembler Script", kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false },
        { id: 23, description: "Gold", path: ["Gold"], structure: ["Gold"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
        flag(26, "No clip", ["No clip"]),
        flag(27, "bEnableDrain", ["Parent", "bEnableDrain"]),
        flag(28, "Chapter done", ["Chapter done"]),
        flag(29, "bEnableFly", ["bEnableFly"]),
        flag(30, "Map open", ["Map open"]),
        { ...flag(31, "Stealth", ["Stealth"]), kind: "value", dropdown_values: [], switch_off_value: "0", switch_source: "bit" },
      ],
    };
    const snapshot = status(true);
    snapshot.profiles[0].remembered = [
      { record_id: 23, active: true, value: "500" }, { record_id: 30, active: false, value: "0" },
    ];
    snapshot.profiles[0].configured_values = [{ record_id: 31, value: "1" }];
    api.getStatus.mockResolvedValue(snapshot);
    const results = [
      { generation: 1, record_id: 20, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 23, ok: true, active: false, value: "500", error: null },
      { generation: 1, record_id: 26, ok: true, active: true, value: "1", error: null },
      { generation: 1, record_id: 27, ok: true, active: true, value: "1", error: null },
      ...[28, 29, 30, 31].map((record_id) => ({ generation: 1, record_id, ok: true, active: false, value: "1", error: null })),
    ];
    api.inspectTableSha.mockResolvedValue(nested);
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    const after = results.map((state) => ({ ...state, generation: 2, active: false }));
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: live, results, unavailable: [] })
      .mockResolvedValue({ envelope: live, results: after, unavailable: [] });
    runtimeClient.deactivateAllActiveControls.mockResolvedValue({
      queried: 8, active: 3, deactivated: 3, deactivatedIds: [27, 26, 20], corrected: 3, correctedIds: [29, 30, 31], writtenOffIds: [], envelope: live,
    });
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();

    await screen.findByText(/^\d+ active/);
    fireEvent.click(await screen.findByRole("button", { name: "Disable all" }));

    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
    expect(runtimeClient.deactivateAllActiveControls).toHaveBeenCalledWith(
      10, expect.any(Array),
      new Map([[26, "0"], [28, "0"], [29, "0"], [30, "0"], [31, "0"]]),
      new Map([[29, "1"], [30, "1"], [31, "1"]]),
      // The one flag a script allocates, and no script here is known to be it.
      { scripts: new Set([20]), behind: new Map([[29, []]]) },
    );
    const [, , remembered] = api.setRememberedCheats.mock.calls[0];
    expect(remembered.find((item: any) => item.record_id === 23)).toEqual({ record_id: 23, active: false, value: "500" });
    // The typed on key is its only answer, so off has to be remembered over it.
    expect(remembered.find((item: any) => item.record_id === 31)).toMatchObject({ active: false });
    expect(remembered.find((item: any) => item.record_id === 29)).toBeUndefined();
  });

  it("switches every script off after every other record in Disable all, however shallow the record", async () => {
    // A flag filed beside the deeper script that allocates it went off after
    // that script, at an address that had gone with it.
    const script = (id: number, structure: string[]) => ({
      id, description: structure.at(-1), path: structure, structure, variable_type: "Auto Assembler Script",
      kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false,
    });
    const owned = {
      id: 22, description: "bGod", path: ["bGod"], structure: ["bGod"], variable_type: "4 Bytes", kind: "dropdown",
      group_header: false, has_assembler_script: false, dropdown_values: [["0", "Off"], ["1", "On"]], dropdown_read_only: false,
      switch_on_value: "1", owner_script_id: 21,
    };
    const results = [20, 21, 22].map((record_id) => ({ generation: 1, record_id, ok: true, active: true, value: record_id === 22 ? "1" : null, error: null }));
    api.getStatus.mockResolvedValue(status(true));
    api.inspectTableSha.mockResolvedValue({ ...inspect, total_entries: 3, controls: [script(20, ["Setup"]), script(21, ["Setup", "Allocate"]), owned] });
    const live = liveRuntime();
    live.status.results = results;
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: live, results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results, unavailable: [] });
    runtimeClient.deactivateAllActiveControls.mockResolvedValue({
      queried: 3, active: 3, deactivated: 3, deactivatedIds: [22, 21, 20], corrected: 0, correctedIds: [], writtenOffIds: [], envelope: live,
    });
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();

    await screen.findByText(/^\d+ active/);
    fireEvent.click(await screen.findByRole("button", { name: "Disable all" }));

    await waitFor(() => expect(runtimeClient.deactivateAllActiveControls).toHaveBeenCalled());
    expect(runtimeClient.deactivateAllActiveControls.mock.calls[0][1]).toEqual([22, 21, 20]);
  });

  it("says the game may still be changed when a failed Apply already mutated it", async () => {
    // The low-level helper does not roll back commands it already had
    // acknowledged, so the form used to keep showing the user's intent while
    // the game held something else - and Discard then reset the form without
    // restoring anything.
    const before = { generation: 1, record_id: 7, ok: true, active: false, value: "100", error: null };
    const after = { generation: 2, record_id: 7, ok: true, active: true, value: "100", error: null };
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [before], unavailable: [] })
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [after], unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockRejectedValueOnce(new Error("MemoryRecord 7 did not acknowledge"));
    const onApplied = vi.fn().mockResolvedValue(undefined);

    render(<CheatSelectionModal
      appId={10}
      inspection={inspect as any}
      live
      autoloadEnabled={false}
      pinned={[]}
      startupPreferences={[]}
      rememberedPreferences={[]}
      configuredValues={[]}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])}
      onApplied={onApplied}
      onCancel={vi.fn()}
    />);

    await screen.findAllByTestId(/^cheat-row-/);
    const row = screen.getByTestId("cheat-row-7");
    const toggle = within(row).getByTestId("toggle") as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    expect(await screen.findByText(/Partly applied/)).toBeTruthy();
    // The row now reports what Cheat Engine actually holds, not the intent.
    await waitFor(() => expect((within(screen.getByTestId("cheat-row-7")).getByTestId("toggle") as HTMLInputElement).checked).toBe(true));
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("discloses a configured value already saved when the runtime half changed nothing", async () => {
    // Configured values are committed before any runtime write on purpose, so a
    // runtime Apply that fails without touching the game still leaves durable
    // state behind - and reconciliation, which only looks at the live delta,
    // saw nothing and let Discard look ordinary.
    const before = { generation: 1, record_id: 7, ok: true, active: false, value: "100", error: null };
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [before], unavailable: [] })
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [before], unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockRejectedValueOnce(new Error("bridge went away"));
    const onSaveConfiguredValues = vi.fn().mockResolvedValue(undefined);

    render(<CheatSelectionModal
      appId={10}
      inspection={inspect as any}
      live
      autoloadEnabled={false}
      pinned={[]}
      startupPreferences={[]}
      rememberedPreferences={[]}
      configuredValues={[]}
      onSaveConfiguredValues={onSaveConfiguredValues}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])}
      onApplied={vi.fn().mockResolvedValue(undefined)}
      onCancel={vi.fn()}
    />);

    await screen.findAllByTestId(/^cheat-row-/);
    await revealDetails();
    fireEvent.change(await screen.findByLabelText("Value"), { target: { value: "250" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onSaveConfiguredValues).toHaveBeenCalled());
    expect(await screen.findByText(/saved configuration was written/)).toBeTruthy();
  });

  it("names both the game and the saved configuration when one Apply changed both", async () => {
    // The two are independent: an Apply can commit this table's configuration
    // and then change Cheat Engine before a later step fails. Describing only
    // the live half left a configured value that survives into the next
    // Auto-load with no disclosure at all.
    const before = { generation: 1, record_id: 7, ok: true, active: true, value: "100", error: null };
    const after = { generation: 2, record_id: 7, ok: true, active: true, value: "250", error: null };
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [before], unavailable: [] })
      .mockResolvedValue({ envelope: liveRuntime(), results: [after], unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results: [after] });
    const onSaveConfiguredValues = vi.fn().mockResolvedValue(undefined);
    // The durable half of the transaction is what fails, after the game has
    // already been changed.
    const onApplied = vi.fn().mockRejectedValue(new Error("profile write rejected"));

    render(<CheatSelectionModal
      appId={10}
      inspection={inspect as any}
      live
      autoloadEnabled={false}
      pinned={[]}
      startupPreferences={[]}
      rememberedPreferences={[]}
      configuredValues={[]}
      onSaveConfiguredValues={onSaveConfiguredValues}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])}
      onApplied={onApplied}
      onCancel={vi.fn()}
    />);

    await screen.findAllByTestId(/^cheat-row-/);
    await revealDetails();
    fireEvent.change(await screen.findByLabelText("Value"), { target: { value: "250" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onApplied).toHaveBeenCalled());
    const partial = await screen.findByText(/Closing does not undo any of it/);
    expect(partial.textContent).toMatch(/commands were already accepted/);
    expect(partial.textContent).toMatch(/saved configuration was written/);
  });

  it("asks before closing over a partial Apply even with nothing left staged", async () => {
    const before = { generation: 1, record_id: 7, ok: true, active: false, value: "100", error: null };
    const after = { generation: 2, record_id: 7, ok: true, active: true, value: "100", error: null };
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [before], unavailable: [] })
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [after], unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockRejectedValueOnce(new Error("MemoryRecord 7 did not acknowledge"));
    const onCancel = vi.fn();

    render(<CheatSelectionModal
      appId={10}
      inspection={inspect as any}
      live
      autoloadEnabled={false}
      pinned={[]}
      startupPreferences={[]}
      rememberedPreferences={[]}
      configuredValues={[]}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])}
      onApplied={vi.fn().mockResolvedValue(undefined)}
      onCancel={onCancel}
    />);

    await screen.findAllByTestId(/^cheat-row-/);
    fireEvent.click(within(screen.getByTestId("cheat-row-7")).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(await screen.findByText(/Closing does not undo any of it/)).toBeTruthy();

    // Reconciliation cleared the dirty sets, so the count alone would have let
    // this close silently over state that was already committed.
    fireEvent.click(screen.getByRole("button", { name: "Controller Back" }));
    expect(onCancel).not.toHaveBeenCalled();
    expect(await screen.findByTestId("unsaved-prompt")).toBeTruthy();
  });

  it("keeps a table beyond the live-control budget connected instead of failing it", async () => {
    // The limit is a live-control budget, not a launch precondition: the design
    // says such a table stays usable for inspection and Auto-load while only
    // picker/snapshot/bulk operations degrade. Awaiting the snapshot as part of
    // the success transaction reported a connected, attached session as failed.
    const controls = Array.from({ length: 513 }, (_, index) => ({
      id: 1000 + index, description: `Cheat ${index}`, path: [`Cheat ${index}`], structure: [`Cheat ${index}`],
      variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false,
      dropdown_values: [], dropdown_read_only: false,
    }));
    api.inspectTableSha.mockResolvedValue({ ...inspect, total_entries: controls.length, controls });
    const live = liveRuntime();
    live.status.results = [];
    api.getRuntimeStatus.mockResolvedValue(live);
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    expect(await screen.findByText(/Live controls are unavailable for a table this size/)).toBeTruthy();
    // The snapshot is skipped outright rather than attempted and failed.
    expect(runtimeClient.queryRuntimeControlsPartial).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "Disable all" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("remembers no off key for a switch Disable all did not read at it", async () => {
    // 41 is allocated by 40 from elsewhere in the table and is not proven safe
    // to switch off, so it was only released: remembered with an off key, the
    // next Auto-load that ran 40 for another cheat made that very write.
    const flag = (id: number, name: string) => ({
      id, description: name, path: [name], structure: [name], variable_type: "Byte", kind: "dropdown", group_header: false,
      has_assembler_script: false, dropdown_values: [["0", "Off"], ["1", "On"]], dropdown_read_only: false, switch_on_value: "1",
    });
    api.inspectTableSha.mockResolvedValue({
      ...inspect, total_entries: 5, script_switch_ids: [41, 42], switch_off_values: [[42, "0"], [43, "0"], [44, "0"]],
      controls: [
        { ...flag(40, "Allocate"), variable_type: "Auto Assembler Script", kind: "script", has_assembler_script: true, dropdown_values: [], switch_on_value: null },
        { ...flag(41, "bUnsafe"), owner_script_id: 40 }, { ...flag(42, "bSafe"), owner_script_id: 40 }, flag(43, "Own"), flag(44, "Unread"),
      ],
    });
    const live = liveRuntime();
    const reads = (values: (string | null)[], active: boolean) => [40, 41, 42, 43, 44].map((record_id, at) =>
      ({ generation: 1, record_id, ok: true, active, value: values[at], error: null }));
    live.status.results = reads([null, "1", "1", "1", "1"], true);
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: live, results: live.status.results, unavailable: [] })
      // 42 still reads what was left in memory its script gave back.
      .mockResolvedValue({ envelope: live, results: reads([null, "??", "0", "0", "??"], false), unavailable: [] });
    runtimeClient.deactivateAllActiveControls.mockResolvedValue({
      queried: 5, active: 5, deactivated: 5, deactivatedIds: [41, 42, 43, 44, 40], corrected: 0, correctedIds: [], writtenOffIds: [], envelope: live,
    });
    api.setRememberedCheats.mockClear();
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();

    await screen.findByText(/^\d+ active/);
    fireEvent.click(await screen.findByRole("button", { name: "Disable all" }));

    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
    const kept = new Map(api.setRememberedCheats.mock.calls.at(-1)![2].map((item: any) => [item.record_id, [item.active, item.value]]));
    expect([41, 42, 43, 44].map((id) => kept.get(id))).toEqual([[false, null], [false, null], [false, "0"], [false, null]]);
  });

  it("says which cheat the game put back on after Disable all wrote it off, once the rest is remembered", async () => {
    const flag = (id: number, name: string, more: Record<string, unknown> = {}) => ({
      ...inspect.controls[0], id, description: name, path: [name], structure: [name], kind: "dropdown",
      dropdown_values: [["0", "Off"], ["1", "On"]], switch_on_value: "1", ...more });
    const controls = [flag(7, "Fly"), flag(8, "Quest done"), flag(9, "bGod"), flag(10, "Speed")];
    api.inspectTableSha.mockResolvedValue({ ...inspect, controls, script_switch_ids: [9], switch_off_values: controls.map(({ id }) => [id, "0"]) });
    const live = liveRuntime();
    const reads = (active: boolean, values: string[]) => controls.map(({ id }, at) =>
      ({ generation: 9, record_id: id, ok: true, active: active && id !== 8, value: values[at], error: null }));
    for (const [values, said] of [
      // 8 is the game's own and nothing was written to it; 9 is in memory its
      // script gave back; 10 has no address any more.
      [["1", "1", "1", "??"], /did not keep the off value of \u201cFly\u201d, so that cheat may/],
      [["7", "1", "1", "5"], /did not keep the off value of \u201cFly\u201d, \u201cSpeed\u201d, so those cheats may/],
      [["00", "1", "1", "0"], null],
    ] as [string[], RegExp | null][]) {
      live.status.results = reads(true, ["1", "1", "1", "1"]);
      api.getRuntimeStatus.mockResolvedValue(live);
      api.setRememberedCheats.mockClear();
      api.setRememberedCheats.mockResolvedValue({});
      decky.toast.mockClear();
      runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: live.status.results, unavailable: [] });
      runtimeClient.deactivateAllActiveControls.mockImplementation(async () => {
        runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: live, results: reads(false, values), unavailable: [] });
        return { queried: 4, active: 3, deactivated: 3, deactivatedIds: [7, 9, 10], corrected: 0, correctedIds: [], writtenOffIds: [7, 9, 10], envelope: live };
      });
      renderContent();
      await screen.findByText(/^\d+ active/);
      fireEvent.click(await screen.findByRole("button", { name: "Disable all" }));

      await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
      expect(api.setRememberedCheats.mock.calls.at(-1)![2]).toContainEqual({ record_id: 7, active: false, value: values[0] === "00" ? "0" : null });
      if (said) await waitFor(() => expect(failureShown()).toMatch(said));
      else await waitFor(() => expect(decky.toast).toHaveBeenCalled());
      cleanup();
    }
  });

  it("remembers what Disable all switched off although one cheat did not take its off key", async () => {
    // Thrown before it was remembered, every cheat that had gone off came back
    // with the next Auto-load, for one the game would not let go of.
    const flag = { ...inspect.controls[0], id: 7, kind: "dropdown", dropdown_values: [["0", "Off"], ["1", "On"]], switch_on_value: "1" };
    api.inspectTableSha.mockResolvedValue({ ...inspect, controls: [flag] });
    api.setRememberedCheats.mockClear();
    api.setRememberedCheats.mockResolvedValue({});
    const live = liveRuntime();
    runtimeClient.deactivateAllActiveControls.mockResolvedValue({
      queried: 1, active: 1, deactivated: 1, deactivatedIds: [7], corrected: 0, correctedIds: [], writtenOffIds: [], envelope: live,
      notPutBack: { recordIds: [7], error: new Error("one could not be put back to its off value") },
    });
    renderContent();

    await screen.findByText("1 active");
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({
      envelope: live, results: [{ generation: 9, record_id: 7, ok: true, active: false, value: "1", error: null }], unavailable: [] });
    fireEvent.click(await screen.findByRole("button", { name: "Disable all" }));

    await waitFor(() => expect(failureShown()).toMatch(/could not be put back to its off value/));
    // Off, and without the key it still reads, which would switch it back on.
    expect(api.setRememberedCheats.mock.calls.at(-1)![2]).toContainEqual({ record_id: 7, active: false, value: null });
  });

  it("does not rewrite remembered cheats when Disable all loses the target", async () => {
    api.setRememberedCheats.mockClear();
    runtimeClient.deactivateAllActiveControls.mockRejectedValue(new Error("target process is not attached"));
    renderContent();

    await screen.findByText("1 active");
    fireEvent.click(await screen.findByRole("button", { name: "Disable all" }));

    await waitFor(() => expect(runtimeClient.deactivateAllActiveControls).toHaveBeenCalled());
    expect(api.setRememberedCheats).not.toHaveBeenCalled();
  });
});

describe("Advanced diagnostics", () => {
  function renderAdvanced(overrides: Record<string, any> = {}) {
    return render(<AdvancedModal
      status={status(true)}
      games={[game]}
      selectedGame={game}
      appDetails={details}
      inspection={null}
      targetProcess="game.exe"
      ceLaunch={launch}
      launchProtonToolId=""
      runtime={noRuntime()}
      selfTest={null}
      busy={false}
      onRefreshGames={vi.fn()}
      onSaveTargetProcess={vi.fn()}
      onPickCE={vi.fn()}
      onClearCEImport={vi.fn()}
      onRunSelfTest={vi.fn()}
      onLaunchProtonChange={vi.fn()}
      onRunCELaunchSelfTest={vi.fn()}
      onRefreshRuntime={vi.fn()}
      onRefreshProcesses={vi.fn()}
      onRetryAttach={vi.fn()}
      onRepairSessionState={vi.fn()}
      onRepairOwnedLaunchState={vi.fn()}
      onRepairProfileState={vi.fn()}
      onClearStartup={vi.fn()}
      onRevokeConsent={vi.fn()}
      onCheckRemoval={vi.fn()}
      onLoadDiagnostics={vi.fn().mockResolvedValue(diagnostics)}
      onRefreshAll={vi.fn()}
      onClose={vi.fn()}
      {...overrides}
    />);
  }

  it("says a self-test that only a non-blocking check failed is a warning, and names it", async () => {
    // The backend's `ok` is about blockers alone, and the checks that answer
    // whether a later bug report will have any evidence in it are deliberately
    // not blockers. This screen used to render `ok` as PASS and display the
    // failure nowhere at all, so the diagnostic detected exactly the condition
    // it was added for and told the user everything was fine.
    const mixed = {
      ok: true,
      checks: [
        { name: "settings", ok: true, detail: "/settings", blocking: true },
        { name: "system_journal", ok: false, detail: "OPENSSL_3.4.0 not found in libcrypto", blocking: false },
      ],
    };
    const view = renderAdvanced({ onRunSelfTest: vi.fn().mockResolvedValue(mixed) });

    fireEvent.click(within(view.container).getByRole("button", { name: "Self-test" }));

    await within(view.container).findByText("Self-test WARN");
    expect(within(view.container).queryByText("Self-test PASS")).toBeNull();
    const failure = await within(view.container).findByTestId("self-test-failure-system_journal");
    expect(failure.textContent).toContain("System journal (warning)");
    expect(failure.textContent).toContain("OPENSSL_3.4.0 not found in libcrypto");
    // And the count that used to be the only hint is still there.
    expect(within(view.container).getByText("1/2 checks")).toBeTruthy();
  });

  it("keeps an all-green self-test an unqualified PASS with nothing listed under it", async () => {
    const view = renderAdvanced({
      onRunSelfTest: vi.fn().mockResolvedValue({
        ok: true, checks: [{ name: "settings", ok: true, detail: "/settings", blocking: true }],
      }),
    });

    fireEvent.click(within(view.container).getByRole("button", { name: "Self-test" }));

    await within(view.container).findByText("Self-test PASS");
    expect(within(view.container).queryByTestId("self-test-failure-settings")).toBeNull();
  });

  it("keeps a blocking failure a FAIL and shows the blocker's reason", async () => {
    const view = renderAdvanced({
      onRunSelfTest: vi.fn().mockResolvedValue({
        ok: false,
        checks: [
          { name: "managed_root", ok: false, detail: "read-only file system", blocking: true },
          { name: "host_7zip", ok: false, detail: "7z not found", blocking: false },
        ],
      }),
    });

    fireEvent.click(within(view.container).getByRole("button", { name: "Self-test" }));

    await within(view.container).findByText("Self-test FAIL");
    const blocker = within(view.container).getByTestId("self-test-failure-managed_root");
    expect(blocker.textContent).toContain("Managed root (blocker)");
    expect(blocker.textContent).toContain("read-only file system");
    // The warning beside it is not hidden by the blocker.
    expect(within(view.container).getByTestId("self-test-failure-host_7zip").textContent).toContain("7z not found");
  });

  it("tells the release a table was downloaded as apart from Cheat Engine's table format", () => {
    // Search offers a FearLess revision as v1.0.6; Advanced described the same
    // file as "version 52", which is the CT format number the file declares.
    // Two different numbers under one word read as a contradiction.
    const withOrigin = status(true);
    withOrigin.tables = [{
      ...table,
      origins: [{
        provider: "fearless", artifact_id: "topic-1:attachment-2", topic_id: "1",
        source_page: "https://fearlessrevolution.com/viewtopic.php?t=1",
        original_filename: "Game.CT", retrieved_at: "2026-08-31T00:00:00Z",
        advertised_sha256: null, version: "1.0.6",
      }],
    }];
    renderAdvanced({ status: withOrigin });

    expect(screen.getByText(/v1\.0\.6 · CE table 45/)).toBeTruthy();
    expect(screen.queryByText(/version 45/)).toBeNull();
  });

  it("shows no release for a table imported before one was recorded", () => {
    renderAdvanced();

    expect(screen.getByText(/CE table 45/).textContent).not.toMatch(/v\d/);
  });

  it("says what Cheat Engine asked when a dialog was answered for the user", () => {
    // Over a running game a Cheat Engine dialog cannot be read or answered, and
    // on this hardware it takes the screen from the game, so CE Decky closes
    // it. Closing is an answer, and an answer nobody gave has to be visible.
    const withDialog = liveRuntime();
    withDialog.status = { ...withDialog.status, dialogs_dismissed: 2, last_dialog: "Confirmation" } as any;
    renderAdvanced({ runtime: withDialog });

    const row = screen.getByTestId("dialogs-dismissed");
    expect(row.textContent).toContain("2 Cheat Engine dialog(s) dismissed");
    expect(row.textContent).toContain("Confirmation");
  });

  it("stays quiet about dialogs while none has been dismissed", () => {
    renderAdvanced({ runtime: liveRuntime() });

    expect(screen.queryByTestId("dialogs-dismissed")).toBeNull();
  });

  it("says a window is over the game when the sweep could not take it down", () => {
    // A table can build a window of its own now that its Lua script runs, and
    // Cheat Engine does not always let that one be hidden. It is the only case
    // where the game is losing its screen at this moment rather than having
    // lost it, so it is said outright and above the count that worked.
    const stuck = liveRuntime();
    stuck.status = {
      ...stuck.status, window_suppressions: 3, unsuppressed_sweeps: 12, window_over_game: true,
    } as any;
    renderAdvanced({ runtime: stuck });

    const row = screen.getByTestId("window-over-game");
    expect(row.textContent).toContain("A Cheat Engine window could not be hidden");
    expect(row.textContent).toContain("Stop Cheat Engine");
    // The sweep runs on a timer, so twelve failed attempts are one window and
    // not twelve of them. Nothing here claims a number of windows.
    expect(row.textContent).not.toContain("12");
    expect(screen.queryByTestId("unsuppressed-sweeps")).toBeNull();
    // The one that worked is still reported, and separately.
    expect(screen.getByTestId("window-suppressions").textContent).toContain("3 Cheat Engine window(s) hidden");
  });

  it("says the screen came back once the window went down", () => {
    // The count only climbs, so it cannot be what tells the user the game is
    // covered: a window that eventually went down used to leave the panel
    // saying the screen was still lost for the rest of the session.
    const recovered = liveRuntime();
    recovered.status = {
      ...recovered.status, window_suppressions: 1, unsuppressed_sweeps: 12, window_over_game: false,
    } as any;
    renderAdvanced({ runtime: recovered });

    expect(screen.queryByTestId("window-over-game")).toBeNull();
    const row = screen.getByTestId("unsuppressed-sweeps");
    expect(row.textContent).toContain("12 attempt(s) to hide a Cheat Engine window failed");
  });

  it("stays quiet about unhidden windows while every sweep worked", () => {
    const clean = liveRuntime();
    clean.status = { ...clean.status, window_suppressions: 2 } as any;
    renderAdvanced({ runtime: clean });

    expect(screen.queryByTestId("window-over-game")).toBeNull();
    expect(screen.queryByTestId("unsuppressed-sweeps")).toBeNull();
    expect(screen.getByTestId("window-suppressions")).toBeTruthy();
  });

  it("offers the game's own processes when no Cheat Engine can be asked for PIDs", async () => {
    // Processes exists to recover from an attachment that chose the wrong
    // program, which is very often the same situation in which Cheat Engine
    // will not start at all - so disabling it there disabled it in exactly the
    // case it was written for. Without a session it now reads the game's own
    // Windows processes from this machine instead of refusing.
    const observed = { ...launch, game: { ...launch.game, windows_executables: ["Game-Win64-Shipping.exe", "explorer.exe"] } };
    const onRefreshAll = vi.fn().mockResolvedValue({
      status: status(true), ceLaunch: observed, runtime: { ...noRuntime(), prepared: liveRuntime().prepared },
      appDetails: details, inspection: null, targetProcess: "game.exe",
    });
    renderAdvanced({ runtime: { ...noRuntime(), prepared: liveRuntime().prepared }, ceLaunch: observed, onRefreshAll });

    const processes = screen.getByRole("button", { name: "Processes" }) as HTMLButtonElement;
    expect(processes.disabled).toBe(false);
    fireEvent.click(processes);

    await waitFor(() => expect(onRefreshAll).toHaveBeenCalledTimes(1));
    const row = await screen.findByTestId("observed-targets");
    expect(row.textContent).toContain("2 process(es) observed in the game");
    expect(row.textContent).toContain("Cheat Engine is not running for this game");
  });

  it("saves a process chosen from the game's own processes as the target", async () => {
    const observed = { ...launch, game: { ...launch.game, windows_executables: ["Game-Win64-Shipping.exe"] } };
    const onSaveTargetProcess = vi.fn().mockResolvedValue(undefined);
    const onRefreshAll = vi.fn().mockResolvedValue({
      status: status(true), ceLaunch: observed, runtime: noRuntime(),
      appDetails: details, inspection: null, targetProcess: "game.exe",
    });
    renderAdvanced({ ceLaunch: observed, onRefreshAll, onSaveTargetProcess });

    fireEvent.click(screen.getByRole("button", { name: "Processes" }));
    await screen.findByTestId("observed-targets");

    fireEvent.change(screen.getByLabelText("Target from observed processes"), {
      target: { value: "Game-Win64-Shipping.exe" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save as target" }));

    await waitFor(() => expect(onSaveTargetProcess).toHaveBeenCalledWith("Game-Win64-Shipping.exe"));
  });

  it("asks the running Cheat Engine for exact PIDs while the session is live", async () => {
    const onRefreshProcesses = vi.fn().mockResolvedValue(liveRuntime());
    renderAdvanced({ runtime: liveRuntime(), onRefreshProcesses });

    expect((screen.getByRole("button", { name: "Processes" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Processes" }));

    await waitFor(() => expect(onRefreshProcesses).toHaveBeenCalledTimes(1));
    // The exact-PID list is the answer here, so the machine-side fallback with
    // no PIDs in it must not also be on screen.
    expect(screen.queryByTestId("observed-targets")).toBeNull();
  });

  it("toasts a self-test whose only failure was non-blocking as a warning rather than as passed", async () => {
    // The toast is what a user reads when the modal is already closing, so
    // "passed" for a result carrying a failed check is the same defect as the
    // summary row: it names the opposite of what the diagnostic found.
    api.runSelfTest.mockResolvedValueOnce({
      ok: true,
      checks: [
        { name: "settings", ok: true, detail: "/settings", blocking: true },
        { name: "panel_journal", ok: false, detail: "state root is not writable", blocking: false },
      ],
    });
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Advanced…" }));
    const advanced = await waitFor(() => {
      const node = modalState.nodes.find((item: any) => item.type === AdvancedModal);
      expect(node).toBeTruthy();
      return node;
    });
    const view = render(advanced);

    fireEvent.click(within(view.container).getByRole("button", { name: "Self-test" }));

    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Plugin self-test found 1 warning." }),
    ));
    expect(decky.toast).not.toHaveBeenCalledWith(expect.objectContaining({ body: "Plugin self-test passed." }));
  });

  it("sends actual UI actions and failures through the panel's Collect callback to the bundle RPC", async () => {
    const { resetSupportLog, readSupportLog } = await import("../src/supportLog");
    resetSupportLog();
    api.runSelfTest.mockRejectedValueOnce(new Error("self-test refused"));
    api.createSupportBundle.mockResolvedValue({
      schema: 1, path: "/user/support.zip", filename: "support.zip", size_bytes: 100,
      member_count: 1, uncompressed_bytes: 200, notes: [], removed_older_bundles: [],
    });
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Advanced…" }));
    const advanced = await waitFor(() => {
      const node = modalState.nodes.find((item: any) => item.type === AdvancedModal);
      expect(node).toBeTruthy();
      return node;
    });
    const view = render(advanced);
    fireEvent.click(within(view.container).getByRole("button", { name: "Self-test" }));
    await waitFor(() => expect(readSupportLog().entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "panel.action_failed", fields: expect.objectContaining({ action: "advanced_modal.self_test" }) }),
    ])));
    const collect = within(view.container).getByRole("button", { name: "Collect" });
    await waitFor(() => expect((collect as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(collect);
    await waitFor(() => expect(api.createSupportBundle).toHaveBeenCalledOnce());
    const [entries, dropped] = api.createSupportBundle.mock.calls[0];
    expect(dropped).toBe(0);
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "ui.action", fields: expect.objectContaining({ action: "home_panel.advanced", app_id: "10", table_sha: SHA }) }),
      expect.objectContaining({ event: "ui.action", fields: expect.objectContaining({ action: "advanced_modal.self_test" }) }),
      expect.objectContaining({ event: "ui.operation_failed", fields: expect.objectContaining({ operation: "advanced.invoke", message: "self-test refused" }) }),
      expect.objectContaining({ event: "ui.action", fields: expect.objectContaining({ action: "advanced_modal.collect" }) }),
    ]));
    await within(view.container).findByText("/user/support.zip");
  });

  it("writes a support bundle and shows the path in a dialog that has to be dismissed", async () => {
    // A user in Game Mode has to find this file afterwards from a desktop
    // session or a file transfer, so the path has to survive being read. A
    // toast that scrolls away with the path in it is the same as no path.
    const bundle = {
      schema: 1, path: "/home/deck/ce-decky-support-0.9.7-20260901-120000.zip",
      filename: "ce-decky-support-0.9.7-20260901-120000.zip",
      size_bytes: 1024 * 512, member_count: 31, uncompressed_bytes: 2_000_000,
      notes: [], removed_older_bundles: [],
    };
    const onCollectSupportBundle = vi.fn().mockResolvedValue(bundle);
    renderAdvanced({ onCollectSupportBundle });

    fireEvent.click(screen.getByRole("button", { name: "Collect" }));

    await waitFor(() => expect(onCollectSupportBundle).toHaveBeenCalledTimes(1));
    const dialog = await waitFor(() => {
      const found = modalState.nodes[modalState.nodes.length - 1];
      expect(found).toBeTruthy();
      return found;
    });
    const rendered = render(dialog);
    // Scoped to the dialog: the path is deliberately on the Advanced screen as
    // well, and an unscoped query would pass on either one alone.
    const inDialog = within(rendered.container);
    expect(inDialog.getByText("Support bundle saved")).toBeTruthy();
    expect(inDialog.getByText(bundle.path)).toBeTruthy();
    // Exactly one action: there is nothing to decide, only something to read.
    expect(inDialog.getByRole("button", { name: "OK" })).toBeTruthy();
    expect(inDialog.queryByRole("button", { name: "Cancel" })).toBeNull();
    // The path stays on the Advanced screen too, for a user who dismissed it.
    expect((await screen.findByTestId("support-bundle-path")).textContent).toContain(bundle.path);
    rendered.unmount();
  });

  it("says what could not be collected instead of implying the archive is complete", async () => {
    const onCollectSupportBundle = vi.fn().mockResolvedValue({
      schema: 1, path: "/home/deck/bundle.zip", filename: "bundle.zip",
      size_bytes: 2048, member_count: 4, uncompressed_bytes: 4096,
      notes: [{ member: "state/profiles.json", reason: "ValueError: path is a symlink", kind: "omitted" }],
      removed_older_bundles: [],
    });
    renderAdvanced({ onCollectSupportBundle });

    fireEvent.click(screen.getByRole("button", { name: "Collect" }));

    const notes = await screen.findByTestId("support-bundle-notes");
    expect(notes.textContent).toContain("1 item(s) not collected");
    expect(notes.textContent).toContain("state/profiles.json");
  });

  it("does not count nothing to collect as something it could not collect", async () => {
    // A Steam Deck that has never launched Cheat Engine has no launch logs, and
    // a plugin reloaded a moment ago has no log file yet. Both were reported as
    // items that could not be collected, on a device where nothing was wrong.
    const onCollectSupportBundle = vi.fn().mockResolvedValue({
      schema: 1, path: "/home/deck/bundle.zip", filename: "bundle.zip",
      size_bytes: 2048, member_count: 4, uncompressed_bytes: 4096,
      notes: [
        { member: "logs/plugin/", reason: "no plugin log files were found", kind: "absent" },
        { member: "logs/ce-launch/", reason: "no launch logs were found", kind: "absent" },
      ],
      removed_older_bundles: [],
    });
    renderAdvanced({ onCollectSupportBundle });

    fireEvent.click(screen.getByRole("button", { name: "Collect" }));

    // The path row proves the bundle was collected and the screen settled; the
    // notes row is the one that must not be there.
    await screen.findByTestId("support-bundle-path");
    expect(screen.queryByTestId("support-bundle-notes")).toBeNull();
  });

  it("does not count a member the archive carries as one it could not collect", async () => {
    // The count was written as everything that is not `truncated`, so `partial`,
    // added to the collector afterwards, was reported as a missing file on every
    // healthy bundle. Both of these are in the archive and both read.
    const onCollectSupportBundle = vi.fn().mockResolvedValue({
      schema: 1, path: "/home/deck/bundle.zip", filename: "bundle.zip",
      size_bytes: 2048, member_count: 4, uncompressed_bytes: 4096,
      notes: [
        { member: "logs/journal.txt", reason: "included, truncated to its size limit", kind: "truncated" },
        { member: "logs/plugin/one.log", reason: "only its newest part is here", kind: "partial" },
      ],
      removed_older_bundles: [],
    });
    renderAdvanced({ onCollectSupportBundle });

    fireEvent.click(screen.getByRole("button", { name: "Collect" }));

    const shortened = await screen.findByTestId("support-bundle-shortened");
    expect(shortened.textContent).toContain("2 item(s) shortened");
    expect(screen.queryByTestId("support-bundle-notes")).toBeNull();
  });

  it("reports a failed collection in place rather than leaving the row unchanged", async () => {
    // Collecting is read-only and reported here rather than through the
    // parent's toast, so without this the press looked like it did nothing.
    const onCollectSupportBundle = vi.fn().mockRejectedValue(new Error("no space left on device"));
    renderAdvanced({ onCollectSupportBundle });

    fireEvent.click(screen.getByRole("button", { name: "Collect" }));

    expect(await screen.findByText("no space left on device")).toBeTruthy();
  });

  it("says why diagnostics could not be read instead of rendering an empty screen", async () => {
    // This callback is the one Advanced invokes directly rather than through
    // the parent's action wrapper, so nothing else reported its failure and the
    // screen was neither loading, nor an error, nor a snapshot.
    const onLoadDiagnostics = vi.fn().mockRejectedValue(new Error("diagnostics unavailable"));
    renderAdvanced({ onLoadDiagnostics });

    fireEvent.click(screen.getByRole("button", { name: "Debug" }));
    await waitFor(() => expect(onLoadDiagnostics).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("diagnostics unavailable")).toBeTruthy();
  });

  it("refreshes the detached repair screen after authority moved but sync failed", async () => {
    const corrupt = status(true);
    corrupt.profile_state_reason = "profiles state has an unsupported or corrupt schema";
    const onRepairProfileState = vi.fn().mockRejectedValue(new Error("profile authority was quarantined; durability unknown"));
    const onRefreshAll = vi.fn().mockResolvedValue({
      status: status(true), ceLaunch: launch, runtime: noRuntime(), appDetails: details,
      inspection: null, targetProcess: "game.exe",
    });
    renderAdvanced({ status: corrupt, onRepairProfileState, onRefreshAll });
    fireEvent.click(within(screen.getByTestId("profile-state-repair")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(onRefreshAll).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId("profile-state-repair")).toBeNull());
  });

  it("offers a controller repair when the game settings file cannot be read", async () => {
    const onRepairProfileState = vi.fn().mockResolvedValue(undefined);
    const corrupt = status(true);
    corrupt.profile_state_reason = "profiles state has an unsupported or corrupt schema";
    renderAdvanced({ status: corrupt, onRepairProfileState });

    expect(screen.getByTestId("profile-state-repair").textContent).toContain("corrupt schema");
    fireEvent.click(within(screen.getByTestId("profile-state-repair")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(onRepairProfileState).toHaveBeenCalledTimes(1));
  });

  it("counts what a provider published that could not be read, apart from what it cost", async () => {
    // A source that quietly stops being readable otherwise looks like a game
    // with no tables. An unreadable page is the critical one - nothing on it is
    // downloadable - and dropped description is not, so they are not one number.
    const withParseIssues = {
      ...diagnostics,
      providers: {
        fearless: {
          ...diagnostics.providers.fearless,
          counters: { ...diagnostics.providers.fearless.counters, parse_degraded: 4, parse_failed: 2 },
        },
      },
    };
    renderAdvanced({ onLoadDiagnostics: vi.fn().mockResolvedValue(withParseIssues) });

    fireEvent.click(screen.getByRole("button", { name: "Debug" }));
    const row = await screen.findByTestId("debug-provider-fearless");
    expect(row.textContent).toContain("2 unreadable page(s)");
    expect(row.textContent).toContain("4 partly read");
  });

  it("marks diagnostics from a removed provider as historical", async () => {
    const withRetiredProvider = {
      ...diagnostics,
      providers: {
        ...diagnostics.providers,
        opencheattables: { ...diagnostics.providers.fearless, retired: true },
      },
    };
    renderAdvanced({ onLoadDiagnostics: vi.fn().mockResolvedValue(withRetiredProvider) });

    fireEvent.click(screen.getByRole("button", { name: "Debug" }));
    const row = await screen.findByTestId("debug-provider-opencheattables");
    expect(row.textContent).toContain("opencheattables (retired)");
    expect(row.textContent).toContain("historical provider");
  });

  it("names each app's sessions, pages them, and keeps them last on the screen", async () => {
    // Every game this device has ever prepared a session for keeps a row here,
    // so this is the one list on Debug that grows on its own: it sat between
    // the storage totals and the providers, and the rows below it were reached
    // by paging past however many games the device happens to hold. A row also
    // said `AppID 1971870` and nothing else, which is the one thing on this
    // screen a reader cannot look up without leaving it.
    const many = {
      ...diagnostics,
      sessions: {
        total_sessions: 16,
        errors: [],
        apps: [
          { app_id: 10, session_count: 2, current_session_id: "abcdef1234", current_error: null, corrupt_entries: 0 },
          ...Array.from({ length: 7 }, (_, index) => ({
            app_id: 500 + index, session_count: 2, current_session_id: null,
            current_error: null, corrupt_entries: 0,
          })),
          { app_id: 900, session_count: 1, current_session_id: null, current_error: null, corrupt_entries: 3 },
        ],
      },
    };
    renderAdvanced({ onLoadDiagnostics: vi.fn().mockResolvedValue(many) });
    fireEvent.click(screen.getByRole("button", { name: "Debug" }));

    // The library names the game this device still holds; the rest keep the
    // number, which is what is known about them.
    expect((await screen.findByTestId("debug-session-10")).textContent).toContain("Game \u00b7 AppID 10");
    // Anything unreadable is first, so it is not behind a page of working games.
    expect(screen.getByTestId("debug-session-900").textContent).toContain("3 corrupt");
    const summary = screen.getByTestId("debug-sessions-summary");
    expect(summary.textContent).toContain("9 app(s)");
    expect(summary.textContent).toContain("1 with something to read");

    // Six at a time, and the rest behind the pager.
    expect(screen.getAllByTestId(/^debug-session-/)).toHaveLength(6);
    expect(screen.queryByTestId("debug-session-506")).toBeNull();
    fireEvent.click(within(screen.getByTestId("debug-sessions-pager")).getByRole("button", { name: "Next" }));
    expect(await screen.findByTestId("debug-session-506")).toBeTruthy();

    // And the section is the last one on the screen, so nothing a reader came
    // for is behind it.
    const sections = Array.from(document.querySelectorAll("section"));
    const sessions = sections.findIndex((node) => node.textContent?.includes("Sessions by app"));
    const capabilities = sections.findIndex((node) => node.textContent?.includes("Capabilities"));
    const providers = sections.findIndex((node) => node.textContent?.includes("Providers"));
    expect(sessions).toBeGreaterThan(providers);
    expect(sessions).toBeGreaterThan(capabilities);
  });

  it("says the saved process is not among what this game actually started", async () => {
    // The check that catches a target chosen before the game had ever run. A
    // table can be authorized against an executable read out of the game's own
    // installed folder, which is the only evidence there is while nothing is
    // running, and this is the first chance to check it: pressing start with
    // the wrong name attaches to nothing and looks exactly like Cheat Engine
    // failing.
    const running = {
      ...launch,
      game: {
        ...launch.game, app_id: 10, running: true, pids: [4321],
        windows_executables: ["Game-Win64-Shipping.exe", "explorer.exe"],
      },
    };
    renderAdvanced({ ceLaunch: running });
    const row = await screen.findByTestId("target-not-running");
    expect(row.textContent).toContain("game.exe is not running in this game");
    // What it did start, with the Wine machinery dropped: none of it ever owns
    // a game's memory, and a dozen of them turns a fix into a search.
    expect(row.textContent).toContain("Game-Win64-Shipping.exe");
    expect(row.textContent).not.toContain("explorer.exe");
    const onSaveTargetProcess = vi.fn();
    cleanup();
    renderAdvanced({ ceLaunch: running, onSaveTargetProcess });
    fireEvent.click(await screen.findByRole("button", { name: "Use Game-Win64-Shipping.exe" }));
    await waitFor(() => expect(onSaveTargetProcess).toHaveBeenCalledWith("Game-Win64-Shipping.exe"));
  });

  it("names several candidates without picking one of them", async () => {
    // One press writing a target stops the Cheat Engine running now, so it is
    // offered only where there is a single answer. With more than one this
    // cannot rank them, and guessing is what the row exists to catch.
    const two = {
      ...launch,
      game: {
        ...launch.game, app_id: 10, running: true, pids: [4321],
        windows_executables: ["Game-Win64-Shipping.exe", "GameLauncher.exe", "explorer.exe"],
      },
    };
    renderAdvanced({ ceLaunch: two });
    const row = await screen.findByTestId("target-not-running");
    expect(row.textContent).toContain("Game-Win64-Shipping.exe, GameLauncher.exe");
    // The `?` that opens the row's help is still there; what is not is a press
    // that writes one of the names.
    expect(within(row).queryByRole("button", { name: /^Use / })).toBeNull();
    expect(row.textContent).toContain("Set the one this table is for");
  });

  it("says nothing when all the game has running is Wine's own machinery", async () => {
    // `running` stays true while wineserver and the Proton chain still report
    // the AppID after the game has exited, so this is what a game that is gone
    // looks like as well as one that is starting. Offering explorer.exe as a
    // one-press repair there overwrites a working target for nothing.
    renderAdvanced({ ceLaunch: { ...launch, game: {
      ...launch.game, running: true, windows_executables: ["explorer.exe", "services.exe"],
    } } });
    await screen.findByLabelText("Target process");
    expect(screen.queryByTestId("target-not-running")).toBeNull();
  });

  it("says nothing about a target whose absence it cannot prove", async () => {
    // A warning a user cannot act on is worse than none. A game that is not
    // running started nothing, and an observation with no Windows process in it
    // is a prefix that has not got going yet.
    renderAdvanced({ ceLaunch: { ...launch, game: { ...launch.game, running: false } } });
    await screen.findByLabelText("Target process");
    expect(screen.queryByTestId("target-not-running")).toBeNull();

    cleanup();
    renderAdvanced({ ceLaunch: { ...launch, game: { ...launch.game, running: true, windows_executables: [] } } });
    await screen.findByLabelText("Target process");
    expect(screen.queryByTestId("target-not-running")).toBeNull();
  });

  it("shows the backend diagnostics snapshot that nothing else surfaces", async () => {
    const onLoadDiagnostics = vi.fn().mockResolvedValue(diagnostics);
    renderAdvanced({ onLoadDiagnostics });

    fireEvent.click(screen.getByRole("button", { name: "Debug" }));
    await waitFor(() => expect(onLoadDiagnostics).toHaveBeenCalledTimes(1));

    expect(await screen.findByText(/2 tables/)).toBeTruthy();
    expect(screen.getByTestId("debug-provider-fearless").textContent).toContain("1/2 downloads");
    expect(screen.getByTestId("debug-session-10").textContent).toContain("current abcdef12");
    expect(screen.getByTestId("debug-state-Tables").textContent).toContain("tables unreadable");
    // It is evidence, so the workflow controls must not be reachable from here.
    expect(screen.queryByRole("button", { name: "Verify" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("button", { name: "Verify" })).toBeTruthy();
  });

  it("names the observed Proton, the compatdata directory and the game's own prefix", () => {
    renderAdvanced({
      ceLaunch: {
        ...launch,
        observed_proton_tool: { tool_id: "p7", name: "GE-Proton", path: "/tools/ge", proton_sha256: "c".repeat(64), source: "library" },
        compat_data: { app_id: 10, state: "resolved", compat_data_path: "/compat/10", candidates: ["/compat/10"], unsafe_paths: [] },
        game: { ...launch.game, wine_prefix: "/compat/10/pfx", windows_executables: ["game.exe"], launch_executable: "game.exe" },
      },
    });

    expect(screen.getByText("GE-Proton")).toBeTruthy();
    expect(screen.getByText(`p7 · ${"c".repeat(8)} · library`)).toBeTruthy();
    expect(screen.getByText("Compatdata resolved")).toBeTruthy();
    expect(screen.getByText("/compat/10")).toBeTruthy();
    expect(screen.getByText("/compat/10/pfx")).toBeTruthy();
    expect(screen.getByText("game.exe · Steam launched game.exe")).toBeTruthy();
  });

  it("offers guarded repair for malformed durable launch ownership", async () => {
    const onRepairOwnedLaunchState = vi.fn().mockResolvedValue({
      status: status(true), ceLaunch: launch, runtime: noRuntime(), appDetails: details,
      inspection: null, targetProcess: "game.exe",
    });
    renderAdvanced({
      ceLaunch: {
        ...launch,
        recovery_error: "the owned Cheat Engine launch record is present but invalid",
        owned_launch_owners: [{ app_id: 10, state: "invalid", recovered: true }],
      },
      onRepairOwnedLaunchState,
    });

    expect(screen.getByTestId("launch-ownership-repair")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Repair" }));
    await waitFor(() => expect(onRepairOwnedLaunchState).toHaveBeenCalledTimes(1));
  });

  it("says why an attach cannot happen when no Proton identity was observed", () => {
    renderAdvanced({
      ceLaunch: { ...launch, observed_proton_tool: null, observed_proton_reason: "no running game", compat_data: null },
    });
    expect(screen.getByText("Proton not observed")).toBeTruthy();
    expect(screen.getByText("no running game")).toBeTruthy();
    expect(screen.getByText("Compatdata not resolved")).toBeTruthy();
  });

  it("details the exact table this game is configured to use", () => {
    renderAdvanced({
      inspection: inspect,
      status: {
        ...status(true),
        tables: [{ ...table, size: 4096, origins: [{ provider: "fearless", artifact_id: "a", topic_id: "t", source_page: "https://example/t", original_filename: "Game v45.CT", retrieved_at: "2026-08-20T10:00:00Z", advertised_sha256: SHA }] }],
      },
    });

    expect(screen.getByText("Game.CT")).toBeTruthy();
    expect(screen.getByText(`${SHA.slice(0, 12)} · 4.0 KiB · CE table 45 · 2026-08-20`)).toBeTruthy();
    expect(screen.getByText("From FearLess Cheat Engine")).toBeTruthy();
    expect(screen.getByText("https://example/t")).toBeTruthy();
    expect(screen.getByText("/managed/Game.CT")).toBeTruthy();
    expect(screen.getByText("Execution authorized")).toBeTruthy();
    expect(screen.getByText("0 pinned · 1 remembered · 1 table(s) imported for this game · auto-load on")).toBeTruthy();
    expect(screen.getByText("1 entries · 1 controls")).toBeTruthy();
  });

  it("reports the resolved library entry instead of offering a second game picker", () => {
    renderAdvanced({ selectedGame: null });
    // Choosing a game is the panel's job; Advanced would otherwise be a second
    // control for the same decision, one screen deeper than the first.
    expect(screen.queryByLabelText("Game")).toBeNull();
    expect(screen.getByText("Steam library")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh library" })).toBeTruthy();
  });
});
