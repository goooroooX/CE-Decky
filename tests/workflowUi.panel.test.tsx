// Pinned rows, Advanced, persistence, durable writes, setup and updates. The shared mocks, fixtures and helpers are in `workflowUi.harness.tsx`, imported first, and the doubles they answer with in `workflowUi.doubles.ts`.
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
    runtimeClient.deactivateAllActiveControls.mockResolvedValue({ queried: 2, active: 2, deactivated: 2, deactivatedIds: [21, 20], corrected: 0, correctedIds: [], envelope: live });
    api.setRememberedCheats.mockResolvedValue({});
    renderContent();

    // Two records are on, and the script holds only the value under it, so by
    // its shape it is a cheat with its setting rather than machinery and both
    // count. Machinery is a script holding another script.
    await screen.findByText("2 active");
    const disable = await screen.findByRole("button", { name: "Disable all" });
    fireEvent.click(disable);

    await waitFor(() => expect(runtimeClient.deactivateAllActiveControls).toHaveBeenCalledWith(10, [21, 20], new Map(), new Map()));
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
      queried: 3, active: 2, deactivated: 2, deactivatedIds: [21, 20], corrected: 0, correctedIds: [], envelope: live,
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
      queried: 4, active: 4, deactivated: 4, deactivatedIds: [21, 24, 23, 20], corrected: 0, correctedIds: [], envelope: live,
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
      queried: 4, active: 1, deactivated: 1, deactivatedIds: [23], corrected: 0, correctedIds: [], envelope: live,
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
      queried: 8, active: 3, deactivated: 3, deactivatedIds: [27, 26, 20], corrected: 3, correctedIds: [29, 30, 31], envelope: live,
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
      queried: 3, active: 3, deactivated: 3, deactivatedIds: [22, 21, 20], corrected: 0, correctedIds: [], envelope: live,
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

describe("Selection and staged-change persistence", () => {
  it("restores an explicit game choice after the panel is unmounted", async () => {
    // Opening any Decky modal closes the panel, so a manual pick that lives only
    // in React state disappears the moment the picker closes.
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    api.getStatus.mockResolvedValue(status(true));
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    const first = renderContent();
    // The loading panel renders the same button with an inert handler, so a
    // click that lands before hydration finishes is silently dropped.
    await screen.findByRole("button", { name: "Choose" });
    await waitFor(() => expect((screen.getByRole("button", { name: "Choose" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    await act(async () => { await modalState.nodes[0].props.onPick(game); });
    await waitFor(() => expect(screen.getByText(/Steam · game\.exe/)).toBeTruthy());

    first.unmount();
    cleanup();
    renderContent();
    expect(await screen.findByText(/Steam · game\.exe/)).toBeTruthy();
  });

  it("lets a running game supersede a game picked while nothing was running", async () => {
    const other = { appId: 11, name: "Other", sortAs: "Other", isShortcut: false };
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    steam.listInstalledGames.mockResolvedValue([game, other]);
    api.getStatus.mockResolvedValue(status(true));
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    const first = renderContent();
    // The loading panel renders the same button with an inert handler, so a
    // click that lands before hydration finishes is silently dropped.
    await screen.findByRole("button", { name: "Choose" });
    await waitFor(() => expect((screen.getByRole("button", { name: "Choose" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    await act(async () => { await modalState.nodes[0].props.onPick(game); });
    await waitFor(() => expect(screen.getByText(/Steam · game\.exe/)).toBeTruthy());

    // The user then starts a different game; that observation outranks the pick.
    first.unmount();
    cleanup();
    steam.listRunningGames.mockResolvedValue({ available: true, games: [other] });
    steam.readAppDetails.mockResolvedValue({ ...details, appId: other.appId, displayName: "Other" });
    renderContent();
    expect(await screen.findByText("Other")).toBeTruthy();

    // And the superseded pick must not come back on the next remount either.
    cleanup();
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    renderContent();
    expect(await screen.findByText("No game selected")).toBeTruthy();
  });

  it("cannot discard and close in the same turn that confirmed Apply starts", async () => {
    let fail!: (cause: Error) => void;
    const onValidateStartupPlan = vi.fn(() => new Promise<any>((_resolve, reject) => { fail = reject; }));
    const onCancel = vi.fn();
    render(<CheatSelectionModal appId={10} inspection={inspect as any} live pinned={[]}
      startupPreferences={[]} rememberedPreferences={[]} configuredValues={[]}
      onSaveConfiguredValues={vi.fn()} onValidateStartupPlan={onValidateStartupPlan}
      onTogglePin={vi.fn()} onApplied={vi.fn()} onCancel={onCancel} />);
    await screen.findAllByTestId(/^cheat-row-/);
    await revealDetails();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "250" } });
    fireEvent.click(screen.getByRole("button", { name: "Controller Back" }));
    const prompt = within(screen.getByTestId("unsaved-prompt"));
    const apply = prompt.getByRole("button", { name: "Apply" });
    const discard = prompt.getByRole("button", { name: "Discard" });
    act(() => { apply.click(); discard.click(); });
    expect(onValidateStartupPlan).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
    await act(async () => { fail(new Error("plan refused")); });
    expect((await screen.findAllByText("plan refused")).length).toBeGreaterThan(0);
  });

  it("offers to apply staged cheats instead of dropping them on Back", async () => {
    const onApplied = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn();
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results });
    render(<CheatSelectionModal
      appId={10}
      inspection={inspect as any}
      live
      pinned={[]}
      startupPreferences={[]}
      rememberedPreferences={[]}
      configuredValues={[]}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])}
      onApplied={onApplied}
      onCancel={onCancel}
    />);

    await screen.findAllByTestId(/^cheat-row-/);
    await revealDetails();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "250" } });
    expect(screen.getByText(/1 unapplied/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Controller Back" }));
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByTestId("unsaved-prompt")).toBeTruthy();

    fireEvent.click(within(screen.getByTestId("unsaved-prompt")).getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByTestId("unsaved-prompt")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Controller Back" }));
    fireEvent.click(within(screen.getByTestId("unsaved-prompt")).getByRole("button", { name: "Discard" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(runtimeClient.applyRuntimeSelection).not.toHaveBeenCalled();
  });

  const nestedInspection = {
    ...inspect,
    total_entries: 2,
    controls: [
      { id: 20, description: "Party Damage Reduction", path: ["Party Damage Reduction"], structure: ["Party Damage Reduction"], variable_type: "Auto Assembler Script", kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false },
      { id: 21, description: "Reduction %", path: ["Party Damage Reduction", "Reduction %"], structure: ["Party Damage Reduction", "Reduction %"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
    ],
  };

  function renderNested(results: any[], inspection: any = nestedInspection) {
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ ...{ envelope: liveRuntime(), results }, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results });
    const onApplied = vi.fn().mockResolvedValue(undefined);
    render(<CheatSelectionModal
      appId={10}
      inspection={inspection}
      live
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
    return onApplied;
  }

  it.each([
    ["reads ?? under its stopped script", false, "??", false, true],
    ["is not created yet under its stopped script", false, null, true, true],
    ["reads ?? under a script that runs", true, "??", false, false],
    ["reads a value under its stopped script", false, "40", false, false],
  ])("says under the list when a value %s, that Current cannot be read", async (_case, scriptActive, value, missing, shown) => {
    // A value whose address its script allocates reads `??` until that script
    // runs. The row keeps no Current, and the tip says why once.
    const script = { generation: 1, record_id: 20, ok: true, active: scriptActive, value: "<script>", error: null };
    const child = { generation: 1, record_id: 21, ok: true, active: false, value, error: null };
    const page = Object.getOwnPropertyDescriptor(window, "innerHeight");
    try {
      Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
      if (missing) {
        runtimeClient.queryRuntimeControlsPartial.mockResolvedValueOnce({
          envelope: liveRuntime(), results: [script],
          unavailable: [{ ...child, ok: false, value: null, error_code: "record_missing" }],
        });
      }
      renderNested(missing ? [script] : [script, child]);
      await screen.findByTestId("cheat-row-21");
      // The tip is drawn while the read is still out, so an absent line proves
      // nothing until Apply, which waits for that read, is enabled.
      await waitFor(() => expect(screen.getAllByRole("button", { name: "Apply" })
        .every((button) => !(button as HTMLButtonElement).disabled)).toBe(true));
      expect(screen.getByText(/can pin it onto the CE Decky panel/)).toBeTruthy();
      const note = screen.queryByTestId("cheats-current-unreadable");
      if (shown) {
        expect(note?.textContent).toBe(" Some cheats show no Current value while their scripts are off.");
        expect(note?.querySelector("b")?.textContent).toBe("Current");
      } else {
        expect(note).toBeNull();
      }
      expect(screen.getByTestId("cheat-row-21").textContent).not.toContain("Current");
    } finally {
      if (page) Object.defineProperty(window, "innerHeight", page);
    }
  });

  it("does not say Current cannot be read while nothing is running", async () => {
    const page = Object.getOwnPropertyDescriptor(window, "innerHeight");
    try {
      Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
      render(<CheatSelectionModal appId={10} inspection={nestedInspection as any} live={false} pinned={[]}
        startupPreferences={[]} rememberedPreferences={[]} configuredValues={[]}
        onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
        onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
        onTogglePin={vi.fn().mockResolvedValue([])} onApplied={vi.fn()} onCancel={vi.fn()} />);
      await screen.findByTestId("cheat-row-21");
      expect(screen.queryByTestId("cheats-current-unreadable")).toBeNull();
    } finally {
      if (page) Object.defineProperty(window, "innerHeight", page);
    }
  });

  it("sets a table up with no Cheat Engine running, writing nothing to a session", async () => {
    const onApplied = vi.fn().mockResolvedValue(undefined);
    render(<CheatSelectionModal
      appId={10}
      inspection={nestedInspection as any}
      live={false}
      pinned={[]}
      startupPreferences={[]}
      rememberedPreferences={[{ record_id: 21, active: null, value: "40" }]}
      configuredValues={[]}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])}
      onApplied={onApplied}
      onCancel={vi.fn()}
    />);

    const child = await screen.findByTestId("cheat-row-21");
    expect(screen.getByText("Cheat Engine is not running")).toBeTruthy();
    expect(runtimeClient.queryRuntimeControlsPartial).not.toHaveBeenCalled();
    // The stored choice for this exact table is what the picker starts from.
    await revealDetails(within(child));
    expect((within(child).getByLabelText("Value") as HTMLInputElement).value).toBe("40");

    fireEvent.click(within(child).getByTestId("toggle"));
    fireEvent.change(within(child).getByLabelText("Value"), { target: { value: "95" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(runtimeClient.applyRuntimeSelection).not.toHaveBeenCalled();
    // The cheat and its value are remembered; the script that creates it is
    // not, because nothing about it is the user's choice. Auto-load derives the
    // scripts a remembered record needs from the table itself, so storing one
    // added nothing and put it back on with every cheat under it off.
    expect(onApplied.mock.calls[0][0]).toEqual([
      { record_id: 21, active: true, value: "95" },
    ]);
    expect(onApplied.mock.calls[0][1]).toBeNull();
  });

  it("shows the effective legacy startup state before Cheat Engine is running", async () => {
    render(<CheatSelectionModal
      appId={10}
      inspection={nestedInspection as any}
      live={false}
      pinned={[]}
      startupPreferences={[{ record_id: 21, active: true, value: "30" }]}
      rememberedPreferences={[{ record_id: 21, active: null, value: "40" }]}
      configuredValues={[]}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])}
      onApplied={vi.fn()}
      onCancel={vi.fn()}
    />);

    const child = await screen.findByTestId("cheat-row-21");
    expect((within(child).getByTestId("toggle") as HTMLInputElement).checked).toBe(true);
    await revealDetails(within(child));
    expect((within(child).getByLabelText("Value") as HTMLInputElement).value).toBe("40");
  });

  // A table's machinery around a cheat with its setting: `Activate` holds a
  // script, so it is machinery; `Party Damage Reduction` holds only its value,
  // so it is a cheat.
  const machinery = {
    ...inspect,
    total_entries: 3,
    controls: [
      { id: 19, description: "Activate", path: ["Activate"], structure: ["Activate"], variable_type: "Auto Assembler Script", kind: "script", group_header: false, has_assembler_script: true, dropdown_values: [], dropdown_read_only: false },
      ...nestedInspection.controls.map((control) => ({
        ...control, path: ["Activate", ...control.path], structure: ["Activate", ...control.structure],
      })),
    ],
  };

  function renderMachinery(pinned: number[]) {
    const results = [19, 20, 21].map((id) => ({ generation: 1, record_id: id, ok: true, active: false, value: id === 21 ? "95" : null, error: null }));
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results, unavailable: [] });
    render(<CheatSelectionModal
      appId={10}
      inspection={machinery as any}
      live
      pinned={pinned}
      startupPreferences={[]}
      rememberedPreferences={[]}
      configuredValues={[]}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])}
      onApplied={vi.fn().mockResolvedValue(undefined)}
      onCancel={vi.fn()}
    />);
  }

  it("hides only the machinery until the header toggle asks for it", async () => {
    // A cheat with its setting under it used to be hidden with the machinery,
    // because it encloses a record too.
    renderMachinery([]);

    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(2));
    expect(screen.queryByTestId("cheat-row-19")).toBeNull();
    expect(screen.getByTestId("cheat-row-20")).toBeTruthy();
    expect(screen.getByText("3 supported · 2 shown · 1 script hidden")).toBeTruthy();

    fireEvent.click(within(screen.getByTestId("show-scripts")).getByTestId("toggle"));
    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(3));
    expect(screen.getByText("3 supported · 3 shown")).toBeTruthy();
  });

  it("switches on the enclosing script itself instead of refusing the cheat", async () => {
    const onApplied = renderNested([
      { generation: 1, record_id: 20, ok: true, active: false, value: null, error: null },
      { generation: 1, record_id: 21, ok: true, active: false, value: "??", error: null },
    ]);

    const child = await screen.findByTestId("cheat-row-21");
    fireEvent.click(within(child).getByTestId("toggle"));
    fireEvent.change(within(child).getByLabelText("Value"), { target: { value: "95" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    const desired = runtimeClient.applyRuntimeSelection.mock.calls[0][1];
    expect(desired.find((item: any) => item.record_id === 20)).toMatchObject({ active: true });
    expect(desired.find((item: any) => item.record_id === 21)).toMatchObject({ active: true, value: "95" });
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    // The script had to be switched on, but the user never chose it, so it is
    // not written into the profile as though they had. Remembering it put the
    // script back on in the next session with every cheat under it off.
    expect(onApplied.mock.calls[0][0].map((item: any) => item.record_id)).toEqual([21]);
    expect(screen.queryByText("Cannot apply cheats")).toBeNull();
  });

  it("releases the enclosing script when the last cheat under it is switched off", async () => {
    // A script exists to create the records inside it, so one left running
    // afterwards keeps its patch in the game for no cheat at all.
    const onApplied = renderNested([
      { generation: 1, record_id: 20, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 21, ok: true, active: true, value: "95", error: null },
    ]);

    const child = await screen.findByTestId("cheat-row-21");
    fireEvent.click(within(child).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    const desired = runtimeClient.applyRuntimeSelection.mock.calls[0][1];
    expect(desired.find((item: any) => item.record_id === 21)).toMatchObject({ active: false });
    expect(desired.find((item: any) => item.record_id === 20)).toMatchObject({ active: false });
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(onApplied.mock.calls[0][0].map((item: any) => item.record_id)).toEqual([21]);
  });

  it("switches a value off alone in Configure cheats when values sit under it, or it under one", async () => {
    // Only a script creates what is inside it. A value holding others took
    // them off with it, and switching the last of them off unfroze it.
    const values = {
      ...nestedInspection,
      controls: [
        { id: 40, description: "Player", path: ["Player"], structure: ["Player"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
        { id: 41, description: "Health", path: ["Player", "Health"], structure: ["Player", "Health"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
      ],
    };
    const both = [40, 41].map((id) => ({ generation: 1, record_id: id, ok: true, active: true, value: "100", error: null }));

    for (const pressed of [41, 40]) {
      runtimeClient.applyRuntimeSelection.mockClear();
      renderNested(both, values);
      fireEvent.click(within(await screen.findByTestId(`cheat-row-${pressed}`)).getByTestId("toggle"));
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
      const desired = runtimeClient.applyRuntimeSelection.mock.calls[0][1];
      expect(desired.map((item: any) => [item.record_id, item.active])).toEqual([[pressed, false]]);
      cleanup();
    }
  });

  it("keeps a script chosen earlier on when Apply switches off the last cheat under it", async () => {
    const onApplied = vi.fn().mockResolvedValue(undefined);
    const before = [
      { generation: 1, record_id: 20, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 21, ok: true, active: true, value: "95", error: null },
    ];
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: before });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: before, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results: before });
    render(<CheatSelectionModal
      appId={10}
      inspection={nestedInspection as any}
      live
      pinned={[]}
      startupPreferences={[]}
      rememberedPreferences={[{ record_id: 20, active: true, value: null }, { record_id: 21, active: true, value: "95" }]}
      configuredValues={[]}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])}
      onApplied={onApplied}
      onCancel={vi.fn()}
    />);
    const after = [before[0], { ...before[1], active: false }];
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: after });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: after, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results: after });

    fireEvent.click(within(await screen.findByTestId("cheat-row-21")).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1].map((item: any) => [item.record_id, item.active])).toEqual([[21, false]]);
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(onApplied.mock.calls[0][0]).toEqual(expect.arrayContaining([{ record_id: 20, active: true, value: null }]));
  });

  it("keeps a script the user switched on with its setting off, and remembers it on", async () => {
    // The same rule as above read from structure alone switched this script
    // straight back off in the Apply that switched it on, with no message, and
    // remembered it off.
    const onApplied = renderNested([
      { generation: 1, record_id: 20, ok: true, active: false, value: null, error: null },
      { generation: 1, record_id: 21, ok: true, active: false, value: "95", error: null },
    ]);
    fireEvent.click(within(await screen.findByTestId("show-scripts")).getByTestId("toggle"));
    const script = await screen.findByTestId("cheat-row-20");
    const after = [
      { generation: 2, record_id: 20, ok: true, active: true, value: null, error: null },
      { generation: 2, record_id: 21, ok: true, active: false, value: "95", error: null },
    ];
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: after });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: after, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results: after });
    fireEvent.click(within(script).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    const desired = runtimeClient.applyRuntimeSelection.mock.calls[0][1];
    expect(desired.filter((item: any) => item.record_id === 20)).toMatchObject([{ active: true }]);
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(onApplied.mock.calls[0][0]).toEqual([{ record_id: 20, active: true, value: null }]);
  });

  it("leaves a script switched on earlier alone when Apply switches on something else", async () => {
    // The dialog's half of the same defect: any Apply released every script in
    // the table that had nothing under it on, including one the user chose.
    const inspection = {
      ...nestedInspection,
      total_entries: 3,
      controls: [
        ...nestedInspection.controls,
        { id: 25, description: "Gold", path: ["Gold"], structure: ["Gold"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false },
      ],
    };
    const results = [
      { generation: 1, record_id: 20, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 21, ok: true, active: false, value: "95", error: null },
      { generation: 1, record_id: 25, ok: true, active: false, value: "100", error: null },
    ];
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results });
    render(<CheatSelectionModal
      appId={10}
      inspection={inspection as any}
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
    />);

    fireEvent.click(within(await screen.findByTestId("cheat-row-25")).getByTestId("toggle"));
    // A setting switched on and back off in the same dialog was never on, so
    // it does not make the script above it residue either.
    const setting = screen.getByTestId("cheat-row-21");
    fireEvent.click(within(setting).getByTestId("toggle"));
    fireEvent.click(within(setting).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    const desired = runtimeClient.applyRuntimeSelection.mock.calls[0][1];
    expect(desired.find((item: any) => item.record_id === 20)?.active).not.toBe(false);
  });

  it("lists pinned machinery with the cheats rather than behind Scripts", async () => {
    renderMachinery([19]);

    await waitFor(() => expect(screen.getAllByTestId(/^cheat-row-/)).toHaveLength(3));
    expect(screen.getByTestId("cheat-row-19")).toBeTruthy();
    expect(screen.getByText("3 supported \u00b7 3 shown")).toBeTruthy();
  });

  it("switches what is on under a script off when Apply switches the script off", async () => {
    // A flag under it that the hook reader did not prove safe is released, not
    // written, and remembered off with no key: the on key it still holds,
    // replayed beside off under a running script, is the cheat on. The value
    // is the user's and is kept.
    const inspection = {
      ...nestedInspection,
      total_entries: 3,
      controls: [
        ...nestedInspection.controls,
        {
          id: 22, description: "bFlag", path: ["Party Damage Reduction", "bFlag"], structure: ["Party Damage Reduction", "bFlag"],
          variable_type: "Byte", kind: "dropdown", group_header: false, has_assembler_script: false,
          dropdown_values: [["0", "Off"], ["1", "On"]], dropdown_read_only: false,
          switch_on_value: "1", declared_default: "1", switch_off_is_safe: false,
        },
      ],
    };
    const before = [
      { generation: 1, record_id: 20, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 21, ok: true, active: true, value: "95", error: null },
      { generation: 1, record_id: 22, ok: true, active: true, value: "1", error: null },
    ];
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: before });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: before, unavailable: [] });
    const onApplied = vi.fn().mockResolvedValue(undefined);
    render(<CheatSelectionModal
      appId={10}
      inspection={inspection as any}
      live
      pinned={[]}
      startupPreferences={[]}
      rememberedPreferences={[{ record_id: 21, active: true, value: "95" }]}
      configuredValues={[]}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])}
      onApplied={onApplied}
      onCancel={vi.fn()}
    />);
    const script = await screen.findByTestId("cheat-row-20");
    const after = before.map((result) => ({ ...result, generation: 2, active: false }));
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: after });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: after, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results: after });
    fireEvent.click(within(script).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    const desired = runtimeClient.applyRuntimeSelection.mock.calls[0][1];
    expect(desired.find((item: any) => item.record_id === 20)).toMatchObject({ active: false });
    expect(desired.find((item: any) => item.record_id === 21)).toMatchObject({ active: false });
    const flag = desired.find((item: any) => item.record_id === 22);
    expect(flag).toMatchObject({ active: false });
    expect(flag.switch_values).toBeUndefined();
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(onApplied.mock.calls[0][0]).toEqual(expect.arrayContaining([
      { record_id: 21, active: false, value: "95" },
      { record_id: 22, active: false, value: null },
    ]));
  });

  it("opens with every row collapsed, a value cheat that is on included", async () => {
    // Every active value cheat used to open on its own, so the dialog arrived
    // as a wall of editors, and Less on one of them was disabled.
    renderNested([
      { generation: 1, record_id: 20, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 21, ok: true, active: true, value: "95", error: null },
    ]);

    const child = await screen.findByTestId("cheat-row-21");
    expect(within(child).queryByLabelText("Value")).toBeNull();
    // Switched off and on again it still holds a value, so nothing is missing
    // and the press opens nothing.
    fireEvent.click(within(child).getByTestId("toggle"));
    fireEvent.click(within(child).getByTestId("toggle"));
    expect(within(child).queryByLabelText("Value")).toBeNull();
    fireEvent.click(within(child).getByRole("button", { name: "More" }));
    expect(within(child).getByLabelText("Value")).toBeTruthy();
    fireEvent.click(within(child).getByRole("button", { name: "Less" }));
    expect(within(child).queryByLabelText("Value")).toBeNull();
  });

  it("takes a cheat it could not switch off down with the script that made it", async () => {
    // A cheat CE Decky leaves on, because the table's own code was not read as
    // surviving it being switched off, must not be left running for ever. It is
    // not switched off either - that write is the thing that kills the game -
    // so what ends it is the script going down: the allocation the flag lives
    // in goes with it, and the game is back to what it was.
    const inspection = {
      ...nestedInspection,
      controls: [
        ...nestedInspection.controls,
        {
          id: 22, description: "bEnableVitalsDrain", path: ["Party Damage Reduction", "bEnableVitalsDrain"], structure: ["Party Damage Reduction", "bEnableVitalsDrain"],
          variable_type: "4 Bytes", kind: "dropdown", group_header: false, has_assembler_script: false,
          dropdown_values: [["0", "Off"], ["1", "On"]], dropdown_read_only: false,
          switch_on_value: "1", declared_default: "1", switch_off_is_safe: false,
        },
      ],
    };
    const results = [
      { generation: 1, record_id: 20, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 21, ok: true, active: true, value: "95", error: null },
      { generation: 1, record_id: 22, ok: true, active: false, value: "1", error: null },
    ];
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results });
    render(<CheatSelectionModal
      appId={10}
      inspection={inspection as any}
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
    />);

    const child = await screen.findByTestId("cheat-row-21");
    fireEvent.click(within(child).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledTimes(1));
    const desired = runtimeClient.applyRuntimeSelection.mock.calls[0][1];
    // The script goes down, which is what takes the flag with it...
    expect(desired.find((item: any) => item.record_id === 20)).toMatchObject({ active: false });
    // ...and nothing is written to the flag itself.
    expect(desired.find((item: any) => item.record_id === 22)).toBeUndefined();
  });

  it("keeps a script chosen earlier remembered when Apply changes a cheat under it", async () => {
    // Nothing CE Decky switches on by itself is ever remembered, so a script
    // that is remembered was the user's choice. Every untouched enclosing
    // script was cleared from the profile on any Apply, and Auto-load no
    // longer started one chosen with its settings off.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: [] });
    const results = [
      { generation: 1, record_id: 20, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 21, ok: true, active: true, value: "95", error: null },
    ];
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results });
    const onApplied = vi.fn().mockResolvedValue(undefined);
    render(<CheatSelectionModal
      appId={10}
      inspection={nestedInspection as any}
      live
      pinned={[]}
      startupPreferences={[]}
      rememberedPreferences={[
        { record_id: 20, active: true, value: null },
        { record_id: 21, active: true, value: "95" },
      ]}
      configuredValues={[]}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])}
      onApplied={onApplied}
      onCancel={vi.fn()}
    />);

    const child = await screen.findByTestId("cheat-row-21");
    await revealDetails(within(child));
    fireEvent.change(within(child).getByLabelText("Value"), { target: { value: "80" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1]
      .find((item: any) => item.record_id === 20)).toBeUndefined();
    expect(onApplied.mock.calls[0][0]).toEqual(expect.arrayContaining([{ record_id: 20, active: true, value: null }]));
  });

  it("saves a value pre-set before the game without writing it or failing", async () => {
    const onApplied = renderNested([
      { generation: 1, record_id: 20, ok: true, active: false, value: null, error: null },
      { generation: 1, record_id: 21, ok: true, active: false, value: "??", error: null },
    ]);

    const child = await screen.findByTestId("cheat-row-21");
    await revealDetails(within(child));
    fireEvent.change(within(child).getByLabelText("Value"), { target: { value: "95" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    // The reason it is not written now is stated as an aside, not as another
    // control the user has to deal with.
    expect(within(child).getByText("Value saved; written while its script runs.")).toBeTruthy();
    // Nothing is written while the script that creates the address is off, but
    // the choice is kept for this exact table.
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1]).toEqual([]);
    expect(onApplied.mock.calls[0][0]).toEqual([{ record_id: 21, active: null, value: "95" }]);
    expect(screen.queryByText("Cannot apply cheats")).toBeNull();
  });

  it("keeps a typed value that Cheat Engine cannot read back yet", async () => {
    const unreadable = { generation: 2, record_id: 7, ok: true, active: null, value: "??", error: null };
    runtimeClient.queryRuntimeControls
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [{ ...unreadable, generation: 1 }] })
      .mockResolvedValue({ envelope: liveRuntime(), results: [unreadable] });
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [{ ...unreadable, generation: 1 }] , unavailable: [] })
      .mockResolvedValue({ envelope: liveRuntime(), results: [unreadable] , unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results: [unreadable] });
    const onApplied = vi.fn().mockResolvedValue(undefined);
    render(<CheatSelectionModal
      appId={10}
      inspection={inspect as any}
      live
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
    await revealDetails();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "250" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    // The unreadable placeholder must not replace the value on screen, and the
    // typed choice - never CE's `??` - is what this table remembers.
    expect((screen.getByLabelText("Value") as HTMLInputElement).value).toBe("250");
    expect(onApplied.mock.calls[0][0]).toEqual([{ record_id: 7, active: null, value: "250" }]);
  });

  function renderConfigured(overrides: Record<string, any>, results: any[]) {
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results, unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results });
    return render(<CheatSelectionModal
      appId={10}
      inspection={inspect as any}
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

  it.each([
    { active: false, read: "2", toggle: false, writes: false },
    { active: false, read: "??", toggle: false, writes: false },
    { active: false, read: null, toggle: false, writes: false },
    { active: true, read: "2", toggle: false, writes: true },
    { active: false, read: "2", toggle: true, writes: true },
    { active: true, read: "2", toggle: true, writes: false },
  ])("saves a numeric choice and writes only while its own record is on ($active, $read, $toggle)", async ({ active, read, toggle, writes }) => {
    const results = [{ generation: 1, record_id: 7, ok: true, active, value: read, error: null }];
    const onApplied = vi.fn().mockResolvedValue(undefined);
    const onSaveConfiguredValues = vi.fn().mockResolvedValue(undefined);
    const view = renderConfigured({ configuredValues: [{ record_id: 7, value: "7" }], onApplied, onSaveConfiguredValues }, results);
    runtimeClient.applyRuntimeSelection.mockImplementation(async (_id, desired: any[]) => {
      for (const item of desired) {
        if (item.value !== null) results[0].value = item.value;
        if (item.active !== null) results[0].active = item.active;
      }
      return { envelope: liveRuntime(), results };
    });
    const row = await screen.findByTestId("cheat-row-7");
    await revealDetails(within(row));
    expect((within(row).getByLabelText("Value") as HTMLInputElement).value).toBe("7");
    fireEvent.change(within(row).getByLabelText("Value"), { target: { value: "8" } });
    if (toggle) fireEvent.click(within(row).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(onSaveConfiguredValues).toHaveBeenCalledWith([{ record_id: 7, value: "8" }]);
    const desired = runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1];
    expect(desired.some((item: any) => item.value === "8")).toBe(writes);
    if (writes && !toggle) expect(desired[0].requires_active).toEqual([7]);
    expect(results[0].value).toBe(writes ? "8" : read);
    expect((within(row).getByLabelText("Value") as HTMLInputElement).value).toBe("8");
    if (!writes && !toggle) expect(onApplied.mock.calls[0][3]).toBe(true);
    view.unmount();
    renderConfigured({ configuredValues: [{ record_id: 7, value: "8" }] }, results);
    await screen.findByTestId("cheat-row-7");
    await revealDetails();
    expect((screen.getByLabelText("Value") as HTMLInputElement).value).toBe("8");
  });

  it("writes the configured choice when explicitly enabling a readable record", async () => {
    const results = [{ generation: 1, record_id: 7, ok: true, active: false, value: "2", error: null }];
    renderConfigured({ configuredValues: [{ record_id: 7, value: "8" }] }, results);
    const row = await screen.findByTestId("cheat-row-7");
    fireEvent.click(within(row).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1]).toContainEqual(expect.objectContaining({ record_id: 7, active: true, value: "8" }));
  });

  it("keeps ordinary activation without a configured value from replaying a stale readback", async () => {
    const results = [{ generation: 1, record_id: 7, ok: true, active: false, value: "2", error: null }];
    renderConfigured({}, results);
    fireEvent.click(within(await screen.findByTestId("cheat-row-7")).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1]).toContainEqual(expect.objectContaining({ record_id: 7, active: true, value: null }));
  });

  // A setting of a running script is written once and unfrozen, as Auto-load
  // writes it; under a script that is off it waits, and neither press
  // switches the script on or freezes the setting.
  it.each([[true, false], [false, true]])("writes an off setting only while its script runs (parent=%s, child=%s)", async (parent, child) => {
    const results = [
      { generation: 1, record_id: 20, ok: true, active: parent, value: null, error: null },
      { generation: 1, record_id: 21, ok: true, active: child, value: "2", error: null },
    ];
    const onApplied = vi.fn().mockResolvedValue(undefined);
    renderConfigured({ inspection: nestedInspection, configuredValues: [{ record_id: 21, value: "7" }], onApplied }, results);
    const row = await screen.findByTestId("cheat-row-21");
    await revealDetails(within(row));
    fireEvent.change(within(row).getByLabelText("Value"), { target: { value: "8" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1]).toEqual(parent
      ? [expect.objectContaining({ record_id: 21, active: null, value: "8", requires_active: [20] })]
      : []);
  });

  it("gives a script switched on here the settings saved for it, without freezing them", async () => {
    const results = [
      { generation: 1, record_id: 20, ok: true, active: false, value: null, error: null },
      { generation: 1, record_id: 21, ok: true, active: false, value: "2", error: null },
    ];
    renderConfigured({ inspection: nestedInspection, configuredValues: [{ record_id: 21, value: "8" }] }, results);
    fireEvent.click(within(await screen.findByTestId("cheat-row-20")).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalled());
    const desired = runtimeClient.applyRuntimeSelection.mock.calls[0][1];
    expect(desired).toContainEqual(expect.objectContaining({ record_id: 20, active: true }));
    expect(desired.filter((item: any) => item.record_id === 21)).toEqual([
      expect.objectContaining({ record_id: 21, active: null, value: "8" }),
    ]);
    expect(desired.find((item: any) => item.record_id === 21).requires_active).toBeUndefined();
  });

  it("keeps settings-only offline edits separate from auto-load selection", async () => {
    const onApplied = vi.fn().mockResolvedValue(undefined);
    renderConfigured({ live: false, rememberedPreferences: [{ record_id: 7, active: true, value: "2" }], onApplied }, []);
    await screen.findByTestId("cheat-row-7");
    await revealDetails();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "8" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(onApplied.mock.calls[0][3]).toBe(true);
    expect(runtimeClient.queryRuntimeControlsPartial).not.toHaveBeenCalled();
  });

  it("clearing a readable configured value does not resurrect the previous setting", async () => {
    const onApplied = vi.fn().mockResolvedValue(undefined);
    const onSaveConfiguredValues = vi.fn().mockResolvedValue(undefined);
    renderConfigured({ configuredValues: [{ record_id: 7, value: "8" }],
      rememberedPreferences: [{ record_id: 7, active: null, value: "8" }], onApplied, onSaveConfiguredValues },
      [{ generation: 1, record_id: 7, ok: true, active: false, value: "2", error: null }]);
    await screen.findByTestId("cheat-row-7");
    await revealDetails();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(onSaveConfiguredValues).toHaveBeenCalledWith([]);
    // Neither the cleared value nor the read-back beside it is kept to be replayed.
    expect(onApplied.mock.calls[0][0].find((item: any) => item.record_id === 7)).toBeUndefined();
    // What the game holds is shown again at once, as for a record nobody gave a value.
    await waitFor(() => expect((screen.getByLabelText("Value") as HTMLInputElement).value).toBe("2"));
    expect(screen.getByTestId("cheat-row-7").textContent).not.toContain("Current:");
  });

  it("clearing a value Cheat Engine cannot read leaves the field empty rather than the cleared value", async () => {
    const onApplied = vi.fn().mockResolvedValue(undefined);
    renderConfigured({ configuredValues: [{ record_id: 7, value: "8" }],
      rememberedPreferences: [{ record_id: 7, active: null, value: "8" }], onApplied },
      [{ generation: 1, record_id: 7, ok: true, active: false, value: "??", error: null }]);
    await screen.findByTestId("cheat-row-7");
    await revealDetails();
    expect((screen.getByLabelText("Value") as HTMLInputElement).value).toBe("8");
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect((screen.getByLabelText("Value") as HTMLInputElement).value).toBe("");
    expect(onApplied.mock.calls[0][0].find((item: any) => item.record_id === 7)).toBeUndefined();
  });

  it("clearing a setting missing under a stopped script leaves it empty", async () => {
    const parent = { generation: 1, record_id: 20, ok: true, active: false, value: null, error: null };
    const missing = { generation: 1, record_id: 21, ok: false, active: null, value: null, error: "MemoryRecord missing", error_code: "record_missing" };
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: [parent], unavailable: [missing] });
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results: [parent] });
    const onApplied = vi.fn().mockResolvedValue(undefined);
    const onSaveConfiguredValues = vi.fn().mockResolvedValue(undefined);
    render(<CheatSelectionModal
      appId={10} inspection={nestedInspection as any} live pinned={[]}
      startupPreferences={[]} rememberedPreferences={[{ record_id: 21, active: null, value: "8" }]}
      configuredValues={[{ record_id: 21, value: "8" }]}
      onSaveConfiguredValues={onSaveConfiguredValues}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])} onApplied={onApplied} onCancel={vi.fn()}
    />);
    const row = await screen.findByTestId("cheat-row-21");
    await revealDetails(within(row));
    expect((within(row).getByLabelText("Value") as HTMLInputElement).value).toBe("8");
    fireEvent.change(within(row).getByLabelText("Value"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(onSaveConfiguredValues).toHaveBeenCalledWith([]);
    expect(onApplied.mock.calls[0][0].find((item: any) => item.record_id === 21)).toBeUndefined();
    expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledWith(10, [], expect.any(Function));
    expect((within(row).getByLabelText("Value") as HTMLInputElement).value).toBe("");
  });

  it("clearing the value of a cheat that is on keeps it on and drops only the value", async () => {
    const onApplied = vi.fn().mockResolvedValue(undefined);
    renderConfigured({ live: false, configuredValues: [{ record_id: 7, value: "8" }],
      rememberedPreferences: [{ record_id: 7, active: true, value: "8" }], onApplied }, []);
    await screen.findByTestId("cheat-row-7");
    await revealDetails();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(onApplied.mock.calls[0][0]).toContainEqual({ record_id: 7, active: true, value: null });
  });

  it("a failed settings-only save shows the latest observed Current value", async () => {
    const before = [{ generation: 1, record_id: 7, ok: true, active: false, value: "2", error: null }];
    const after = [{ ...before[0], generation: 2, value: "3" }];
    const onApplied = vi.fn().mockRejectedValue(new Error("Remembered state could not be saved"));
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results: before });
    runtimeClient.queryRuntimeControlsPartial.mockReset()
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: before, unavailable: [] })
      .mockResolvedValue({ envelope: liveRuntime(), results: after, unavailable: [] });
    render(<CheatSelectionModal appId={10} inspection={inspect as any} live pinned={[]}
      startupPreferences={[]} rememberedPreferences={[]} configuredValues={[{ record_id: 7, value: "7" }]}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])} onApplied={onApplied} onCancel={vi.fn()} />);
    await screen.findByTestId("cheat-row-7");
    await revealDetails();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "8" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await screen.findByText("Remembered state could not be saved");
    expect(runtimeClient.applyRuntimeSelection.mock.calls.at(-1)![1]).toEqual([]);
    expect(screen.getByTestId("cheat-row-7").textContent).toContain("Current: 3");
  });

  // With nothing running, a script CE Decky switches on by itself is never
  // remembered, so every cheat remembered on under one reads as blocked by it.
  it.each([false, true])("says a cheat remembered on switches its script on, never that it waits (switch=%s)", async (asSwitch) => {
    const child = asSwitch
      ? { ...nestedInspection.controls[1], kind: "dropdown", dropdown_values: [["0", "Off"], ["1", "On"]], dropdown_read_only: false, switch_on_value: "1" }
      : nestedInspection.controls[1];
    renderConfigured({
      live: false,
      inspection: { ...nestedInspection, controls: [nestedInspection.controls[0], child] },
      rememberedPreferences: [{ record_id: 21, active: true, value: asSwitch ? "1" : "8" }],
    }, []);
    const row = await screen.findByTestId("cheat-row-21");
    await revealDetails(within(row));
    expect(within(row).getByText(/Also switches on .Party Damage Reduction./)).toBeTruthy();
    expect(within(row).queryByText(/Value saved/)).toBeNull();
  });

  it("says a cheat filed outside its script switches that script on, with nothing running", async () => {
    const owned = {
      id: 22, description: "bGod", path: ["bGod"], structure: ["bGod"], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Off"], ["1", "On"]], dropdown_read_only: false, switch_on_value: "1", owner_script_id: 20,
    };
    renderConfigured({
      live: false,
      inspection: { ...nestedInspection, controls: [nestedInspection.controls[0], owned] },
      rememberedPreferences: [{ record_id: 22, active: true, value: "1" }],
    }, []);
    const row = await screen.findByTestId("cheat-row-22");
    await revealDetails(within(row));
    expect(within(row).getByText(/Also switches on .Party Damage Reduction./)).toBeTruthy();
  });

  it("tells a record remembered on nothing about waiting to be switched on", async () => {
    renderConfigured({ live: false, rememberedPreferences: [{ record_id: 7, active: true, value: "8" }] }, []);
    const row = await screen.findByTestId("cheat-row-7");
    await revealDetails(within(row));
    expect(within(row).queryByText(/Value saved/)).toBeNull();
    expect(within(row).queryByText(/Also switches on/)).toBeNull();
  });

  it("offers an empty field rather than Cheat Engine's own unreadable placeholder", async () => {
    renderConfigured({}, [{ generation: 1, record_id: 7, ok: true, active: true, value: "??", error: null }]);

    await screen.findAllByTestId(/^cheat-row-/);
    await revealDetails();
    // Nothing is stored for this record and Cheat Engine cannot read it, so the
    // editor is what an editor with no value is: empty. It used to be primed
    // with `??`, which the user had to clear before they could type.
    expect((screen.getByLabelText("Value") as HTMLInputElement).value).toBe("");
    expect(screen.getByTestId("cheat-row-7").textContent).not.toContain("??");
  });

  it("commits the typed value as this table's own configuration before writing to Cheat Engine", async () => {
    const unreadable = { generation: 1, record_id: 7, ok: true, active: true, value: "??", error: null };
    const onSaveConfiguredValues = vi.fn().mockResolvedValue(undefined);
    renderConfigured({ onSaveConfiguredValues }, [unreadable]);

    await screen.findAllByTestId(/^cheat-row-/);
    await revealDetails();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "9999" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onSaveConfiguredValues).toHaveBeenCalledTimes(1));
    expect(onSaveConfiguredValues.mock.calls[0][0]).toEqual([{ record_id: 7, value: "9999" }]);
    // The choice is durable before anything can fail in the session, which is
    // what stopped it from surviving a record Cheat Engine could not read.
    expect(onSaveConfiguredValues.mock.invocationCallOrder[0])
      .toBeLessThan(runtimeClient.applyRuntimeSelection.mock.invocationCallOrder[0]);
  });

  it("keeps the configured choice visible beside the current memory value", async () => {
    const configuredValues = [{ record_id: 7, value: "9999" }];
    const unreadable = renderConfigured(
      { configuredValues },
      [{ generation: 1, record_id: 7, ok: true, active: true, value: "??", error: null }],
    );
    await screen.findAllByTestId(/^cheat-row-/);
    await revealDetails();
    expect((screen.getByLabelText("Value") as HTMLInputElement).value).toBe("9999");
    unreadable.unmount();

    // The editor keeps the configured choice; Current reports actual memory.
    renderConfigured(
      { configuredValues },
      [{ generation: 1, record_id: 7, ok: true, active: true, value: "42", error: null }],
    );
    await screen.findAllByTestId(/^cheat-row-/);
    await revealDetails();
    expect((screen.getByLabelText("Value") as HTMLInputElement).value).toBe("9999");
    expect(screen.getByTestId("cheat-row-7").textContent).toContain("Current: 42");
  });

  it("drops the stored value when the field is emptied instead of writing a blank", async () => {
    const onSaveConfiguredValues = vi.fn().mockResolvedValue(undefined);
    renderConfigured(
      { configuredValues: [{ record_id: 7, value: "9999" }], onSaveConfiguredValues },
      [{ generation: 1, record_id: 7, ok: true, active: true, value: "42", error: null }],
    );

    await screen.findAllByTestId(/^cheat-row-/);
    await revealDetails();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onSaveConfiguredValues).toHaveBeenCalledTimes(1));
    expect(onSaveConfiguredValues.mock.calls[0][0]).toEqual([]);
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1]).toEqual([]);
  });

  it("builds a second Apply on the value the first one committed", async () => {
    const onSaveConfiguredValues = vi.fn().mockResolvedValue(undefined);
    const readable = { generation: 1, record_id: 7, ok: true, active: true, value: "42", error: null };
    renderConfigured({ onSaveConfiguredValues }, [readable]);

    await screen.findAllByTestId(/^cheat-row-/);
    await revealDetails();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onSaveConfiguredValues).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "200" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onSaveConfiguredValues).toHaveBeenCalledTimes(2));
    // The parent re-renders nothing while this modal is open, so a second Apply
    // that rebuilt the map from the original prop would revert the first one.
    expect(onSaveConfiguredValues.mock.calls[1][0]).toEqual([{ record_id: 7, value: "200" }]);
  });
});

describe("Durable writes reconcile one mutation at a time", () => {
  function backendRejection(message: string): Error {
    // A Python traceback is the only proof the backend itself refused; anything
    // else is transport loss and has to be reconciled against the profile.
    return Object.assign(new Error(""), {
      name: "Python ValueError",
      pythonTraceback: `Traceback (most recent call last):\nValueError: ${message}`,
    });
  }

  /** A profile that answers with whatever the backend has actually stored. */
  function trackedStatus(initial: { remembered?: any[]; autoload?: boolean; pinned?: number[] } = {}) {
    const state = {
      remembered: initial.remembered ?? [{ record_id: 7, active: true, value: "100" }],
      autoload: initial.autoload ?? true,
      pinned: initial.pinned ?? [],
    };
    api.getStatus.mockImplementation(async () => {
      const snapshot = status(true);
      snapshot.profiles[0].remembered = state.remembered;
      snapshot.profiles[0].autoload_enabled = state.autoload;
      snapshot.profiles[0].pinned = state.pinned;
      return snapshot;
    });
    return state;
  }

  async function openPicker() {
    await screen.findByText("Game.CT");
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));
    return modalState.nodes.find((node: any) => node.type === CheatSelectionModal);
  }

  it("keeps the saved selection when only the auto-load half of Apply is refused", async () => {
    // Both writes used to sit behind one commit, so a backend refusal of the
    // second was read as proof the first had not happened either - and the
    // selection the backend was already holding was reported as unsaved.
    const mismatched = liveRuntime();
    mismatched.status.descriptor_sha256 = "9".repeat(64);
    api.getRuntimeStatus.mockResolvedValue(mismatched);
    const state = trackedStatus({ autoload: false });
    api.setRememberedCheats.mockImplementation(async (_appId: number, _sha: string, next: any[]) => {
      state.remembered = next;
      return {};
    });
    api.setAutoload.mockRejectedValue(backendRejection("auto-load is not available for this table"));
    renderContent();

    const picker = await openPicker();
    await expect(picker.props.onApplied([{ record_id: 7, active: true, value: "100" }], null))
      .rejects.toBeInstanceOf(PriorDurableCommitError);
    expect(api.setRememberedCheats).toHaveBeenCalledWith(10, SHA, [{ record_id: 7, active: true, value: "100" }]);
    expect(state.remembered).toEqual([{ record_id: 7, active: true, value: "100" }]);
  });

  it("names the already-saved selection in the picker when auto-load is refused", async () => {
    const onApplied = vi.fn().mockRejectedValue(
      new PriorDurableCommitError(backendRejection("auto-load refused"), "The cheat selection for this table"),
    );
    render(<CheatSelectionModal
      appId={10}
      inspection={inspect as any}
      live={false}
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
    const record = screen.getByTestId("cheat-row-7");
    fireEvent.click(within(record).getByTestId("toggle"));
    // As above: this record takes a value, and Apply refuses one switched on
    // with nothing in it before any of the durable writes under test run.
    fireEvent.change(within(record).getByLabelText("Value"), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    expect(await screen.findByText(/Partly applied/)).toBeTruthy();
    expect(await screen.findByText(/saved configuration was written/)).toBeTruthy();
  });

  it("does not report Disable all as failed when only the write receipt is lost", async () => {
    const live = liveRuntime();
    api.getRuntimeStatus.mockResolvedValue(live);
    const state = trackedStatus();
    runtimeClient.deactivateAllActiveControls.mockResolvedValue({
      queried: 1, active: 1, deactivated: 1, deactivatedIds: [7], corrected: 0, correctedIds: [], envelope: live,
    });
    const off = [{ generation: 2, record_id: 7, ok: true, active: false, value: "100", error: null }];
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: live, results: live.status.results, unavailable: [] })
      .mockResolvedValue({ envelope: live, results: off, unavailable: [] });
    // The backend commits, then the reply is lost on the way back.
    api.setRememberedCheats.mockImplementation(async (_appId: number, _sha: string, next: any[]) => {
      state.remembered = next;
      throw new Error("Decky connection lost");
    });
    renderContent();

    await screen.findByText("1 active");
    fireEvent.click(await screen.findByRole("button", { name: "Disable all" }));

    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining("Switched off 1 cheat") }),
    ));
    expect(screen.queryByText(/was not remembered/)).toBeNull();
  });

  it("still reports Disable all as unremembered when the profile did not take the write", async () => {
    const live = liveRuntime();
    api.getRuntimeStatus.mockResolvedValue(live);
    trackedStatus();
    runtimeClient.deactivateAllActiveControls.mockResolvedValue({
      queried: 1, active: 1, deactivated: 1, deactivatedIds: [7], corrected: 0, correctedIds: [], envelope: live,
    });
    const off = [{ generation: 2, record_id: 7, ok: true, active: false, value: "100", error: null }];
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: live, results: live.status.results, unavailable: [] })
      .mockResolvedValue({ envelope: live, results: off, unavailable: [] });
    api.setRememberedCheats.mockRejectedValue(new Error("Decky connection lost"));
    renderContent();

    await screen.findByText("1 active");
    fireEvent.click(await screen.findByRole("button", { name: "Disable all" }));

    expect(await screen.findByText(/switched off, but that was not remembered/)).toBeTruthy();
  });

  it("does not report the auto-load switch as failed when only its receipt is lost", async () => {
    const mismatched = liveRuntime();
    mismatched.status.descriptor_sha256 = "9".repeat(64);
    api.getRuntimeStatus.mockResolvedValue(mismatched);
    const state = trackedStatus({ autoload: true });
    api.setAutoload.mockImplementation(async (_appId: number, _sha: string, enabled: boolean) => {
      state.autoload = enabled;
      throw new Error("Decky connection lost");
    });
    renderContent();

    await screen.findByText("Game.CT");
    const toggle = await screen.findByLabelText("Load last table & cheats");
    fireEvent.click(toggle);

    await waitFor(() => expect(state.autoload).toBe(false));
    expect(screen.queryByText("Decky connection lost")).toBeNull();
  });

  it("adopts the profile's pin state when the pin receipt is lost", async () => {
    const state = trackedStatus();
    api.setPinnedControl.mockImplementation(async (_appId: number, _sha: string, recordId: number, pinned: boolean) => {
      state.pinned = pinned ? [...state.pinned, recordId] : state.pinned.filter((id) => id !== recordId);
      throw new Error("Decky connection lost");
    });
    renderContent();

    const picker = await openPicker();
    await expect(picker.props.onTogglePin(7, true)).resolves.toEqual([7]);
  });
});

describe("The live snapshot never overturns a launch", () => {
  /** A game with nothing running yet, whose runtime appears once CE is started. */
  function armedAutoload() {
    let launched = false;
    api.getRuntimeStatus.mockImplementation(async () => (launched ? liveRuntime() : noRuntime()));
    api.launchCEForGame.mockImplementation(async () => {
      launched = true;
      return {
        operation_id: "op", app_id: 10, mode: "attached", state: "connected",
        session_id: "session", message: "connected", error: null,
      };
    });
  }

  it("auto-loads successfully even when the live-state read fails", async () => {
    // The snapshot is read-only and is not what makes a launch succeed. Awaiting
    // it inside the success transaction reported an attached, started session as
    // a failed Auto-load - and one the retry path then refused to retry, because
    // ownership was already visible.
    armedAutoload();
    runtimeClient.queryRuntimeControlsPartial.mockRejectedValue(new Error("bridge read timed out"));
    renderContent();

    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining("auto-loaded") }),
    ));
  });

  it("says why the live state is missing instead of implying the session is fine", async () => {
    armedAutoload();
    runtimeClient.queryRuntimeControlsPartial.mockRejectedValue(new Error("bridge read timed out"));
    renderContent();

    expect(await screen.findByText(/^bridge read timed out\. The live cheat state could not be read/)).toBeTruthy();
  });

  it.each(["Search", "Manage"])("publishes first autoload evidence to %s without remounting", async (surface) => {
    armedAutoload();
    api.validateEffectiveStartupPlan.mockResolvedValue({ action_count: 1, limit: 2048, fits: true });
    let confirmed = false;
    const evidence = { app_id: 10, table_sha256: SHA, target_process: "game.exe", pe_version: "1", steam_build_id: null, last_working_at: 1, invalidated: false, state: "matching" };
    api.getStatus.mockImplementation(async () => ({ ...status(true), table_compatibility: { schema: 2, reason: null, entries: confirmed ? [evidence] : [] } }));
    runtimeClient.queryRuntimeControlsPartial.mockImplementation(async () => {
      confirmed = true;
      return { envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] };
    });
    renderContent();
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining("auto-loaded") }),
    ));
    fireEvent.click(screen.getByRole("button", { name: surface, exact: true }));
    await waitFor(() => expect(modalState.nodes.length).toBeGreaterThan(0));
    expect(modalState.nodes.at(-1).props.compatibility).toEqual([evidence]);
    expect(api.launchCEForGame).toHaveBeenCalledTimes(1);
  });

  it("keeps autoload successful when compatibility reread fails", async () => {
    armedAutoload();
    runtimeClient.queryRuntimeControlsPartial.mockImplementation(async () => {
      api.getStatus.mockRejectedValue(new Error("advisory status unavailable"));
      return { envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] };
    });
    renderContent();
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining("auto-loaded") }),
    ));
    expect(screen.queryByText("advisory status unavailable")).toBeNull();
    expect(api.launchCEForGame).toHaveBeenCalledTimes(1);
  });

  it("still auto-loads and shows the live state when the read succeeds", async () => {
    armedAutoload();
    renderContent();

    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining("auto-loaded") }),
    ));
    expect(await screen.findByText("1 active")).toBeTruthy();
  });

  /**
   * Auto-load against a bridge that publishes no progress for `quietMs`: one
   * action waiting for a late DLL and then switching on slowly, which the
   * bridge bounds at well over the eleven seconds the panel used to allow.
   * The panel's deadline reads the monotonic clock, so that is faked too.
   */
  async function autoloadThroughAQuietStartup(quietMs: number, outcome: () => Record<string, unknown>) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
    let launchedAt: number | null = null;
    api.getRuntimeStatus.mockImplementation(async () => {
      if (launchedAt === null) return noRuntime();
      const runtime = liveRuntime();
      const quiet = performance.now() - launchedAt < quietMs;
      Object.assign(runtime.status, quiet
        ? { startup_state: "pending", startup_completed: 0, startup_total: 1 }
        : outcome());
      return runtime;
    });
    api.launchCEForGame.mockImplementation(async () => {
      launchedAt = performance.now();
      return {
        operation_id: "op", app_id: 10, mode: "attached", state: "connected",
        session_id: "session", message: "connected", error: null,
      };
    });
    renderContent();
    await vi.waitFor(() => expect(api.launchCEForGame).toHaveBeenCalledTimes(1));
    for (let elapsed = 0; elapsed < quietMs + 3000; elapsed += 500) {
      await vi.advanceTimersByTimeAsync(500);
    }
  }

  it("waits out a startup the bridge holds for a late DLL and a slow activation", async () => {
    try {
      await autoloadThroughAQuietStartup(20_000, () => ({ startup_state: "applied", startup_completed: 1, startup_total: 1 }));
      await vi.waitFor(() => expect(decky.toast).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.stringContaining("auto-loaded") }),
      ));
      expect(screen.queryByText(/saved cheats had not been applied yet/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * Auto-load against a runtime read that `afterLaunch` answers, by how many
   * reads have happened since the launch: an envelope, or a rejection.
   */
  async function autoloadAgainst(afterLaunch: (read: number) => any, runMs = 30_000) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
    let launched = false;
    let reads = 0;
    api.getRuntimeStatus.mockImplementation(async () => {
      if (!launched) return noRuntime();
      reads += 1;
      const answer = afterLaunch(reads);
      if (answer instanceof Error) throw answer;
      return answer;
    });
    api.launchCEForGame.mockImplementation(async () => {
      launched = true;
      return { operation_id: "op", app_id: 10, mode: "attached", state: "connected", session_id: "session", message: "connected", error: null };
    });
    renderContent();
    await vi.waitFor(() => expect(api.launchCEForGame).toHaveBeenCalledTimes(1));
    for (let elapsed = 0; elapsed < runMs; elapsed += 500) {
      await vi.advanceTimersByTimeAsync(500);
    }
  }

  /** The launched session, with its status changed by `status`. */
  const startingRuntime = (status: Record<string, unknown>) => {
    const runtime: any = liveRuntime();
    Object.assign(runtime.status, { table_load_state: "loaded", startup_state: "applied", ...status });
    return runtime;
  };

  it("waits through a runtime read the backend did not answer", async () => {
    try {
      await autoloadAgainst((read) => (read === 1
        ? startingRuntime({ table_load_state: "pending" })
        : read <= 3 ? new Error("RPC timed out") : startingRuntime({})), 4_000);
      await vi.waitFor(() => expect(decky.toast).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.stringContaining("auto-loaded") }),
      ));
      // The first start, not a retry after it failed.
      expect(api.launchCEForGame).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/RPC timed out/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not call auto-load done while the backend stops answering during the table load", async () => {
    try {
      await autoloadAgainst((read) => (read === 1 ? startingRuntime({ table_load_state: "pending" }) : new Error("RPC timed out")));
      await vi.waitFor(() => expect(screen.getAllByText(/CE Decky heard nothing from Cheat Engine before the table finished starting\./).length).toBeGreaterThan(0));
      expect(decky.toast).not.toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining("auto-loaded") }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not call auto-load done for a Cheat Engine that never attached, however empty its plan", async () => {
    try {
      // No process to retry the attach against, so this start rests on the bridge's own.
      await autoloadAgainst(() => startingRuntime({ attached: false, opened_process_id: 0, processes: [] }));
      await vi.waitFor(() => expect(screen.getAllByText(/Cheat Engine is running, but it is not attached to the game\./).length).toBeGreaterThan(0));
      expect(decky.toast).not.toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining("auto-loaded") }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits through an attachment lost for a moment", async () => {
    try {
      await autoloadAgainst((read) => (read === 2 ? startingRuntime({ attached: false, opened_process_id: 0 }) : startingRuntime({ startup_state: read === 1 ? "pending" : "applied" })), 4_000);
      await vi.waitFor(() => expect(decky.toast).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.stringContaining("auto-loaded") }),
      ));
      expect(api.launchCEForGame).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still handles a refusal that comes after a module wait as a refusal", async () => {
    try {
      await autoloadThroughAQuietStartup(20_000, () => ({
        startup_state: "failed_rolled_back", startup_completed: 0, startup_total: 1,
        results: [{
          generation: 0, record_id: 7, ok: false, active: false, value: "100",
          error: "Cheat Engine could not find late.dll in the running game, so it cannot reach this cheat's address",
          error_code: "address_unresolved",
        }],
      }));
      await vi.waitFor(() => expect(decky.toast).toHaveBeenCalledWith(
        expect.objectContaining({ body: "This table did not work." }),
      ));
      expect(screen.queryByText(/saved cheats had not been applied yet/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Advanced profile writes reconcile a lost receipt", () => {
  /** A profile that answers with whatever the backend has actually stored. */
  function trackedStatus(initial: { startup?: any[]; consent?: string | null } = {}) {
    const state = {
      startup: initial.startup ?? [{ record_id: 7, active: true, value: "100" }],
      consent: initial.consent === undefined ? SHA : initial.consent,
    };
    api.getStatus.mockImplementation(async () => {
      const snapshot = status(true);
      snapshot.profiles[0].startup = state.startup;
      snapshot.profiles[0].execution_consent_sha256 = state.consent;
      return snapshot;
    });
    return state;
  }

  async function openAdvanced() {
    await screen.findByText("Game.CT");
    fireEvent.click(await screen.findByRole("button", { name: "Advanced…" }));
    return waitFor(() => {
      const node = modalState.nodes.find((item: any) => item.type === AdvancedModal);
      expect(node).toBeTruthy();
      return node;
    });
  }

  it("reports the startup actions as cleared when the profile confirms it", async () => {
    const state = trackedStatus();
    api.clearStartupPreference.mockImplementation(async () => {
      state.startup = [];
      throw new Error("Decky connection lost");
    });
    renderContent();

    const advanced = await openAdvanced();
    await expect(advanced.props.onClearStartup()).resolves.toBe(0);
  });

  it("still fails when the profile still holds the startup actions", async () => {
    trackedStatus();
    api.clearStartupPreference.mockRejectedValue(new Error("Decky connection lost"));
    renderContent();

    const advanced = await openAdvanced();
    await expect(advanced.props.onClearStartup()).rejects.toThrow("Decky connection lost");
  });

  it("does not report a withdrawn authorization as a failed revocation", async () => {
    const state = trackedStatus();
    api.getCELaunchCapability.mockResolvedValue({ ...launch, recovered: null, operations: [] });
    api.revokeTable.mockImplementation(async () => {
      const detached = status(true) as any;
      Object.assign(detached.profiles[0], { table_sha256: null, execution_consent_sha256: null,
        autoload_enabled: false, table_history: { [SHA]: { execution_consent: false } } });
      api.getStatus.mockResolvedValue(detached);
      throw new Error("Decky connection lost");
    });
    api.stopCEForGame.mockResolvedValue({ stopped: false, recovered: false });
    renderContent();

    const advanced = await openAdvanced();
    await advanced.props.onRevokeConsent();
    expect(decky.toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ body: "Decky connection lost" }),
    );
  });

  it("does not stop CE for a replacement table through a stale Revoke callback", async () => {
    trackedStatus();
    renderContent();
    const advanced = await openAdvanced();
    const replacement = status(true);
    replacement.profiles[0].table_sha256 = "9".repeat(64);
    replacement.profiles[0].execution_consent_sha256 = "9".repeat(64);
    api.getStatus.mockResolvedValue(replacement);
    api.stopCEForGame.mockClear();
    api.revokeTable.mockClear();
    await advanced.props.onRevokeConsent().catch(() => undefined);
    await waitFor(() => expect(failureShown()).toContain("The selected table changed"));
    expect(api.stopCEForGame).not.toHaveBeenCalled();
    expect(api.revokeTable).not.toHaveBeenCalled();
  });

  it("does not accept another table's profile as proof this one was revoked", async () => {
    // A switch from this table to another between the failed write and the
    // verification leaves the new table's consent field trivially different
    // from this SHA. Meanwhile this table's own consent was archived into
    // `table_history` and is restored the moment it is selected again, so
    // accepting that as a withdrawal reports an authorization that comes back.
    const OTHER = "9".repeat(64);
    let switched = false;
    api.getStatus.mockImplementation(async () => {
      const snapshot = status(true);
      if (switched) {
        snapshot.profiles[0].table_sha256 = OTHER;
        snapshot.profiles[0].execution_consent_sha256 = OTHER;
      }
      return snapshot;
    });
    api.getCELaunchCapability.mockResolvedValue({ ...launch, recovered: null, operations: [] });
    api.revokeTable.mockImplementation(async () => {
      switched = true;
      throw new Error("Decky connection lost");
    });
    api.stopCEForGame.mockResolvedValue({ stopped: false, recovered: false });
    renderContent();

    const advanced = await openAdvanced();
    await advanced.props.onRevokeConsent().catch(() => undefined);
    await waitFor(() => expect(failureShown()).toBe("Decky connection lost"));
  });

  it("still fails when the profile still carries execution consent", async () => {
    trackedStatus();
    api.getCELaunchCapability.mockResolvedValue({ ...launch, recovered: null, operations: [] });
    api.revokeTable.mockRejectedValue(new Error("Decky connection lost"));
    api.stopCEForGame.mockResolvedValue({ stopped: false, recovered: false });
    renderContent();

    const advanced = await openAdvanced();
    await advanced.props.onRevokeConsent().catch(() => undefined);
    await waitFor(() => expect(failureShown()).toBe("Decky connection lost"));
  });
});

describe("Unknown durable outcomes are never stated as definite", () => {
  it("does not claim Disable all was not remembered when it cannot tell", async () => {
    const live = liveRuntime();
    api.getRuntimeStatus.mockResolvedValue(live);
    runtimeClient.deactivateAllActiveControls.mockResolvedValue({
      queried: 1, active: 1, deactivated: 1, deactivatedIds: [7], corrected: 0, correctedIds: [], envelope: live,
    });
    const off = [{ generation: 2, record_id: 7, ok: true, active: false, value: "100", error: null }];
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: live, results: live.status.results, unavailable: [] })
      .mockResolvedValue({ envelope: live, results: off, unavailable: [] });
    // Neither the write nor the authority that would settle it can be reached.
    api.setRememberedCheats.mockRejectedValue(new Error("Decky connection lost"));
    let statusReads = 0;
    api.getStatus.mockImplementation(async () => {
      statusReads += 1;
      if (statusReads > 1) throw new Error("status unavailable");
      return status(true);
    });
    renderContent();

    await screen.findByText("1 active");
    fireEvent.click(await screen.findByRole("button", { name: "Disable all" }));

    const message = await screen.findByText(/could not confirm whether/);
    expect(message.textContent).toContain("The cheats were switched off.");
    expect(message.textContent).not.toContain("was not remembered");
  });
});

describe("Managed data removal", () => {
  const DIRECTORIES = [
    { key: "tables", label: "Tables", path: "/managed/tables", purpose: "Tables.", exists: true, file_count: 2, total_bytes: 2048, truncated: false, error: null },
    { key: "ce", label: "Cheat Engine", path: "/managed/ce", purpose: "CE.", exists: true, file_count: 9000, total_bytes: 4_000_000_000, truncated: false, error: null },
    { key: "state", label: "Profiles and sessions", path: "/managed/state", purpose: "Profiles.", exists: true, file_count: 80, total_bytes: 4096, truncated: false, error: null },
    { key: "cache", label: "Provider cache", path: "/managed/cache", purpose: "Cache.", exists: true, file_count: 4, total_bytes: 8192, truncated: false, error: null },
    { key: "tmp", label: "Staging", path: "/managed/tmp", purpose: "Staging.", exists: false, file_count: 0, total_bytes: 0, truncated: false, error: null },
    { key: "settings", label: "Decky settings", path: "/settings", purpose: "Settings.", exists: true, file_count: 1, total_bytes: 488, truncated: false, error: null },
    { key: "logs", label: "Logs", path: "/logs", purpose: "Logs.", exists: true, file_count: 5, total_bytes: 3100, truncated: false, error: null },
  ];

  function readiness(overrides: Record<string, any> = {}) {
    return {
      directories: DIRECTORIES, profiles_total: 1, current_session_app_ids: [], live_owned_launch: false,
      session_errors: [], session_corrupt_entries: 0, profile_state_error: null, session_inventory_error: null,
      blockers: [], can_delete_managed_data: true, managed_root: "/managed", requires_target_validation: true,
      ...overrides,
    };
  }

  function renderAdvanced(overrides: Record<string, any> = {}) {
    return render(<AdvancedModal
      status={status(true)} games={[game]} selectedGame={game} appDetails={details} inspection={null}
      targetProcess="game.exe" ceLaunch={launch} launchProtonToolId="" runtime={noRuntime()} selfTest={null}
      busy={false} onRefreshGames={vi.fn()} onSaveTargetProcess={vi.fn()} onPickCE={vi.fn()}
      onClearCEImport={vi.fn()} onRunSelfTest={vi.fn()} onLaunchProtonChange={vi.fn()}
      onRunCELaunchSelfTest={vi.fn()} onRefreshRuntime={vi.fn()} onRefreshProcesses={vi.fn()}
      onRetryAttach={vi.fn()} onRepairSessionState={vi.fn()} onRepairOwnedLaunchState={vi.fn()}
      onRepairProfileState={vi.fn()} onClearStartup={vi.fn()} onRevokeConsent={vi.fn()}
      onLoadDiagnostics={vi.fn()} onRefreshAll={vi.fn()} onClose={vi.fn()}
      onCheckRemoval={vi.fn().mockResolvedValue(readiness())}
      onDeleteManagedData={vi.fn()}
      {...overrides}
    />);
  }

  /** Answer the mandatory confirmation Steam's own dialog puts in the way. */
  function confirmDeletion() {
    const node = modalState.nodes.filter((item: any) => item.type === DeckyConfirmModal).pop();
    expect(node).toBeTruthy();
    render(node);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  }

  async function openRemoval(overrides: Record<string, any> = {}) {
    const view = renderAdvanced(overrides);
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await screen.findByTestId("removal-summary");
    return view;
  }

  it("never deletes on the header press alone", async () => {
    const onDeleteManagedData = vi.fn();
    await openRemoval({ onDeleteManagedData });

    fireEvent.click(screen.getByRole("button", { name: "Delete…" }));
    // The press opens the choice; nothing is removed until it is confirmed.
    expect(onDeleteManagedData).not.toHaveBeenCalled();
    expect(await screen.findByTestId("delete-scope-summary")).toBeTruthy();
  });

  it("deletes nothing until the confirmation is answered", async () => {
    // Choosing a scope is not consenting to it. Without this the destructive
    // press was the same press that selected what to destroy.
    const onDeleteManagedData = vi.fn();
    await openRemoval({ onDeleteManagedData });

    fireEvent.click(screen.getByRole("button", { name: "Delete…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete these" }));
    expect(onDeleteManagedData).not.toHaveBeenCalled();

    const node = modalState.nodes.filter((item: any) => item.type === DeckyConfirmModal).pop();
    expect(node).toBeTruthy();
    // The dialog names the consequence, not just the scope.
    render(node);
    expect(screen.getByText(/cannot be undone/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    expect(onDeleteManagedData).not.toHaveBeenCalled();
  });

  it("names exactly what each scope removes before it is confirmed", async () => {
    await openRemoval();
    fireEvent.click(screen.getByRole("button", { name: "Delete…" }));

    // Cache scope: the disposable three, and none of the user's own data.
    const cacheSummary = await screen.findByTestId("delete-scope-summary");
    expect(cacheSummary.textContent).toContain("9 file(s)");
    expect(screen.getByTestId("delete-directory-cache")).toBeTruthy();
    expect(screen.queryByTestId("delete-directory-tables")).toBeNull();
    expect(screen.queryByTestId("delete-directory-ce")).toBeNull();

    fireEvent.change(screen.getByLabelText("What to delete"), { target: { value: "all" } });
    expect(screen.getByTestId("delete-directory-tables")).toBeTruthy();
    expect(screen.getByTestId("delete-directory-ce")).toBeTruthy();
    // The consequence is behind the row's own question mark: it is two or three
    // lines of prose read once, and this window has to fit a directory row for
    // every place the widest scope touches. It is still one press away, and it
    // is still what the confirmation names.
    fireEvent.click(within(screen.getByTestId("delete-scope-summary")).getByRole("button", { name: "?" }));
    expect(screen.getByTestId("delete-scope-summary").parentElement?.textContent).toContain("first-run state");
  });

  it("passes the confirmed scope and adopts the report the backend returns", async () => {
    const after = readiness({ directories: DIRECTORIES.map((item) => ({ ...item, file_count: 0, total_bytes: 0, exists: false })) });
    const onDeleteManagedData = vi.fn().mockResolvedValue({
      scope: "all",
      deleted: [{ key: "ce", label: "Cheat Engine", removed_files: 9000, removed_bytes: 4_000_000_000, error: null }],
      failed: [],
      readiness: after,
    });
    await openRemoval({ onDeleteManagedData });

    fireEvent.click(screen.getByRole("button", { name: "Delete…" }));
    fireEvent.change(await screen.findByLabelText("What to delete"), { target: { value: "all" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete these" }));
    confirmDeletion();

    await waitFor(() => expect(onDeleteManagedData).toHaveBeenCalledWith("all"));
    expect(await screen.findByTestId("removal-deleted")).toBeTruthy();
  });

  it("keeps everything and says why when the backend refuses", async () => {
    const onDeleteManagedData = vi.fn().mockRejectedValue(new Error("a Cheat Engine process CE Decky owns is still running; stop it first"));
    await openRemoval({ onDeleteManagedData });

    fireEvent.click(screen.getByRole("button", { name: "Delete…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete these" }));
    confirmDeletion();

    expect(await screen.findByTestId("delete-error")).toBeTruthy();
    expect(screen.getByTestId("delete-error").textContent).toContain("still running");
  });

  it("rechecks removal after a failed deletion even while the deletion handler holds its latch", async () => {
    const onCheckRemoval = vi.fn().mockResolvedValue(readiness());
    await openRemoval({ onCheckRemoval, onDeleteManagedData: vi.fn().mockRejectedValue(new Error("directory sync failed")) });
    fireEvent.click(screen.getByRole("button", { name: "Delete…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete these" }));
    confirmDeletion();
    await screen.findByTestId("delete-error");
    await waitFor(() => expect(onCheckRemoval).toHaveBeenCalledTimes(2));
  });

  it("says what a partly failed deletion did remove, not that nothing happened", async () => {
    // The rest of a confirmed deletion really happened. Reporting it as nothing
    // is the same untruth the durable-write reconciliation exists to stop.
    const onDeleteManagedData = vi.fn().mockResolvedValue({
      scope: "cache",
      deleted: [
        { key: "cache", label: "Provider cache", removed_files: 4, removed_bytes: 8192, error: null },
        { key: "logs", label: "Logs", removed_files: 0, removed_bytes: 0, error: "permission denied" },
      ],
      failed: [{ key: "logs", label: "Logs", removed_files: 0, removed_bytes: 0, error: "permission denied" }],
      readiness: readiness(),
    });
    const onRefreshAll = vi.fn().mockResolvedValue(undefined);
    await openRemoval({ onDeleteManagedData, onRefreshAll });

    fireEvent.click(screen.getByRole("button", { name: "Delete…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete these" }));
    confirmDeletion();

    const row = await screen.findByTestId("removal-deleted");
    expect(row.textContent).toContain("Partly deleted");
    expect(row.textContent).toContain("4 file(s)");
    expect(row.textContent).toContain("Logs could not be cleared");
  });

  it("catches the rest of the panel up after data it was describing is gone", async () => {
    const onRefreshAll = vi.fn().mockResolvedValue(undefined);
    const onDeleteManagedData = vi.fn().mockResolvedValue({
      scope: "all", deleted: [], failed: [], readiness: readiness(),
    });
    await openRemoval({ onDeleteManagedData, onRefreshAll });

    fireEvent.click(screen.getByRole("button", { name: "Delete…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete these" }));
    confirmDeletion();

    await waitFor(() => expect(onRefreshAll).toHaveBeenCalled());
  });

  it("offers no deletion at all while an owned Cheat Engine is running", async () => {
    // The tree being deleted is what that process is executing out of.
    await openRemoval({ onCheckRemoval: vi.fn().mockResolvedValue(readiness({ live_owned_launch: true, can_delete_managed_data: false, blockers: ["a Cheat Engine process CE Decky owns is still running; stop it first"] })) });
    expect((screen.getByRole("button", { name: "Delete…" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("still offers deletion when the only problem is corrupt state", async () => {
    // Corrupt profile state makes the plugin untidy to uninstall, and is a
    // reason to delete rather than a reason to refuse.
    await openRemoval({ onCheckRemoval: vi.fn().mockResolvedValue(readiness({ can_delete_managed_data: false, blockers: ["profile state is corrupt or unreadable"] })) });
    expect((screen.getByRole("button", { name: "Delete…" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("Cheat Engine acquisition and its provenance", () => {
  function capability(overrides: Record<string, any> = {}) {
    return {
      schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
      network_download_enabled: true, native_extraction_enabled: true, reason: "ready",
      release: {
        visible_version: "7.7", artifact_filename: "CheatEngine77.exe", sha256: "b".repeat(64),
        size: 34690856, reviewed_at: "2026-08-22", rediscovery_available: true,
      },
      operation: null,
      ...overrides,
    };
  }

  function operation(state: string, error: string | null = null) {
    return {
      operation_id: "op", state, progress: null,
      message: state === "failed" ? "Managed Cheat Engine installation failed" : "Downloading",
      error, installed: null, provenance: null,
    };
  }

  function provenance(overrides: Record<string, any> = {}) {
    return {
      schema: 1, source: "reviewed-url", verified_by: "reviewed SHA-256",
      artifact_sha256: "cf0f4b6002555677984233c95856683959be83a5def3dc12175a8296eb22676b",
      artifact_bytes: 34690856, origin_host: "d1dj9aohuk02ls.cloudfront.net",
      helper_host: null, helper_format: null, reviewed_at: "2026-08-22",
      reviewed_subject: "CN=Cheat Engine EZ, O=Cheat Engine EZ, C=NL",
      signature_subject: null, signature_common_name: null, signature_key_sha256: null,
      signature_digest: null, signature_note: null,
      ...overrides,
    };
  }

  function managedStatus(ce: Record<string, any> = {}) {
    const snapshot = status(true);
    Object.assign(snapshot.ce, { managed: true, provenance: provenance() }, ce);
    return snapshot;
  }

  function lastConfirm() {
    return modalState.nodes.filter((item: any) => item.type === DeckyConfirmModal).pop();
  }

  /** The dialog's rendered body, so its structure can be read as well as its text. */
  function confirmBody(): HTMLElement {
    const node = lastConfirm();
    expect(node).toBeTruthy();
    return render(<div>{node.props.strDescription}</div>).container;
  }

  function confirmText(): string {
    return confirmBody().textContent ?? "";
  }

  it("shows the version the installed executable declares, not the manifest's label", async () => {
    // A rediscovered artifact can be a newer release than the packaged manifest
    // names, and saying 7.7 while 7.8 is installed would be a plain lie.
    api.getStatus.mockResolvedValue(managedStatus({ version: "7.8" }));
    api.getManagedCECapability.mockResolvedValue(capability());
    renderContent();

    expect(await screen.findByText("Cheat Engine 7.8 · Ready")).toBeTruthy();
  });

  it("still labels a Cheat Engine that declares no version at all", async () => {
    api.getStatus.mockResolvedValue(managedStatus({ version: null }));
    api.getManagedCECapability.mockResolvedValue(capability());
    renderContent();

    expect(await screen.findByText("Cheat Engine 7.7 · Ready")).toBeTruthy();
  });

  it("explains how to finish setup by hand when no download route worked", onFastClock(async () => {
    api.getStatus.mockResolvedValue(status(false, false));
    api.getManagedCECapability.mockResolvedValue(capability());
    api.startManagedCEInstall.mockResolvedValue(operation("downloading"));
    api.pollManagedCEInstall.mockResolvedValue(operation(
      "failed",
      "The reviewed Cheat Engine download link no longer works, and the replacement found on cheatengine.org could not be proven to come from Cheat Engine's own publisher, so it was discarded.",
    ));
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    renderContent();

    await waitFor(() => expect((screen.getByRole("button", { name: "Download and install CE" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Download and install CE" }));

    await waitFor(() => expect(lastConfirm()).toBeTruthy(), { timeout: 4000 });
    expect(lastConfirm().props.strTitle).toBe("Cheat Engine could not be downloaded");
    const text = confirmText();
    expect(text).toContain("could not be proven to come from Cheat Engine's own publisher");
    expect(text).toContain("Nothing was installed");
    // The way out has to be the one the user can actually take.
    expect(text).toContain("Import it from");
    expect(text).toContain(".zip");
    // The cause, the reassurance and the way out are separate paragraphs. This
    // renders as HTML, where a "\n\n" between them would simply collapse.
    expect(confirmBody().querySelectorAll("p").length).toBe(3);
    expect(modalState.nodes).toHaveLength(1);
    expect(modalState.nodes.some((node) => node.type === ActionFailureModal)).toBe(false);
  }), 8000);

  it("offers manual recovery when setup itself could not be started", async () => {
    api.getStatus.mockResolvedValue(status(false, false));
    api.getManagedCECapability.mockResolvedValue(capability());
    api.startManagedCEInstall.mockRejectedValue(new Error("managed CE release manifest is unavailable"));
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    renderContent();

    await waitFor(() => expect((screen.getByRole("button", { name: "Download and install CE" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Download and install CE" }));

    await waitFor(() => expect(lastConfirm()).toBeTruthy());
    expect(confirmText()).toContain("managed CE release manifest is unavailable");
    expect(modalState.nodes).toHaveLength(1);
    expect(modalState.nodes.some((node) => node.type === ActionFailureModal)).toBe(false);
  });

  function renderDiagnostics(ce: Record<string, any>) {
    const snapshot = status(true);
    Object.assign(snapshot.ce, ce);
    return render(<AdvancedModal
      status={snapshot} games={[game]} selectedGame={game} appDetails={details} inspection={null}
      targetProcess="game.exe" ceLaunch={launch} launchProtonToolId="" runtime={noRuntime()} selfTest={null}
      busy={false} onRefreshGames={vi.fn()} onSaveTargetProcess={vi.fn()} onPickCE={vi.fn()}
      onClearCEImport={vi.fn()} onRunSelfTest={vi.fn()} onLaunchProtonChange={vi.fn()}
      onRunCELaunchSelfTest={vi.fn()} onRefreshRuntime={vi.fn()} onRefreshProcesses={vi.fn()}
      onRetryAttach={vi.fn()} onRepairSessionState={vi.fn()} onRepairOwnedLaunchState={vi.fn()}
      onRepairProfileState={vi.fn()} onClearStartup={vi.fn()} onRevokeConsent={vi.fn()}
      onLoadDiagnostics={vi.fn()} onRefreshAll={vi.fn()} onClose={vi.fn()}
      onCheckRemoval={vi.fn()} onDeleteManagedData={vi.fn()}
    />);
  }

  it("states that an ordinary install came from the reviewed link", () => {
    renderDiagnostics({ managed: true, provenance: provenance() });
    expect(screen.getByTestId("ce-provenance-source").textContent)
      .toContain("Downloaded by CE Decky from the reviewed link");
    expect(screen.getByTestId("ce-provenance-artifact").textContent)
      .toContain("d1dj9aohuk02ls.cloudfront.net");
    // What vouched for it is no longer a row: the digest being the reviewed one
    // is why anything was installed, so the verdict restated the artifact.
    expect(screen.queryByTestId("ce-provenance-proof")).toBeNull();
  });

  it("shows the whole installer digest to whoever asks the row for it", () => {
    // The row shows twelve characters, which is an identity to recognise and
    // not one to check. Asking it what it means gave a paragraph that did not
    // contain the hash at all, so the full one was on no screen anywhere.
    renderDiagnostics({ managed: true, provenance: provenance() });

    const artifact = screen.getByTestId("ce-provenance-artifact");
    expect(artifact.textContent).not.toContain("cf0f4b6002555677984233c95856683959be83a5def3dc12175a8296eb22676b");
    fireEvent.click(within(artifact).getByRole("button", { name: "?" }));
    expect(artifact.textContent).toContain("cf0f4b6002555677984233c95856683959be83a5def3dc12175a8296eb22676b");
  });

  it("states the rediscovery nuance and what proved the artifact", () => {
    // Rediscovery succeeds silently on purpose - a working setup should not
    // interrupt anyone - so this screen is where it gets said.
    renderDiagnostics({
      managed: true,
      provenance: provenance({
        source: "rediscovered",
        helper_host: "d2wwjzpygc2eff.cloudfront.net",
        helper_format: "Inno Setup Setup Data (6.7.0)",
        signature_common_name: "Cheat Engine EZ", signature_digest: "sha1",
        signature_key_sha256: "c6b1fd6c80b1687e348bf4d08bfc5234ea793f4e832c112b7774a4b959ba98c1",
      }),
    });

    expect(screen.getByTestId("ce-provenance-source").textContent)
      .toContain("using the current cheatengine.org link");
    // The reviewed hash is the authority on both routes; the signature is
    // corroboration, never a second way in, so it is what the artifact row
    // says when it is asked rather than a verdict of its own.
    const artifact = screen.getByTestId("ce-provenance-artifact");
    fireEvent.click(within(artifact).getByRole("button", { name: "?" }));
    expect(artifact.textContent).toContain("signed by Cheat Engine EZ");
    expect(artifact.textContent).toContain("only thing that authorizes an install");
    expect(screen.getByTestId("ce-provenance-helper").textContent)
      .toContain("d2wwjzpygc2eff.cloudfront.net");
  });

  it("does not claim the reviewed link for a cache entry with no route recorded", () => {
    renderDiagnostics({ managed: true, provenance: provenance({ source: "cache" }) });
    expect(screen.getByTestId("ce-provenance-source").textContent)
      .toContain("the link it used was not recorded");
  });

  it("says when the extra signature check could not run beside a hash that settled it", () => {
    // The note only ever exists on the rediscovered route, so a condition that
    // hid it there hid it everywhere.
    renderDiagnostics({
      managed: true,
      provenance: provenance({
        source: "rediscovered", verified_by: "reviewed SHA-256",
        helper_host: "d2wwjzpygc2eff.cloudfront.net",
        signature_note: "openssl is unavailable, so the signature cannot be checked",
      }),
    });
    expect(screen.getByTestId("ce-provenance-note").textContent)
      .toContain("openssl is unavailable");
  });

  it("never prints a working download link on the diagnostics screen", () => {
    renderDiagnostics({
      managed: true,
      provenance: provenance({ source: "rediscovered", helper_host: "helper.example" }),
    });
    expect(document.body.textContent).not.toContain("https://");
  });

  it("says an imported Cheat Engine has no download provenance to show", () => {
    renderDiagnostics({ managed: false, provenance: null });
    expect(screen.getByTestId("ce-provenance-source").textContent).toContain("Imported by you");
  });

  it("does not invent provenance for an installation promoted before it was recorded", () => {
    renderDiagnostics({ managed: true, provenance: null });
    expect(screen.getByTestId("ce-provenance-source").textContent)
      .toContain("before it recorded how");
  });
});

describe("running-game detector logging", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it("logs a failure once, its recovery once, and a later failure again", async () => {
    // The latch exists because this runs every three seconds and a line per
    // tick would bury the ring buffer. A latch that is raised and never cleared
    // is worse than no latch at all: it records the first failure and then
    // silences every real one after it, which is what happened while the clear
    // sat below the early return that the ordinary one-game case takes.
    const { resetSupportLog, readSupportLog } = await import("../src/supportLog");
    resetSupportLog();
    api.getStatus.mockResolvedValue(status(true));
    steam.listRunningGames
      .mockRejectedValueOnce(new Error("Steam observation unavailable"))
      .mockResolvedValue({ available: true, games: [game] });

    renderContent();

    await waitFor(() => expect(
      readSupportLog().entries.filter((entry) => entry.event === "games.detection_failed"),
    ).toHaveLength(1));

    // The second pass succeeds with exactly one game running, which is the
    // path that returns before the end of the detector.
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    await waitFor(() => expect(
      readSupportLog().entries.filter((entry) => entry.event === "games.detection_recovered"),
    ).toHaveLength(1));

    // And a later failure is reported rather than swallowed by a latch that
    // was never lowered.
    steam.listRunningGames.mockRejectedValue(new Error("Steam observation lost again"));
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    await waitFor(() => expect(
      readSupportLog().entries.filter((entry) => entry.event === "games.detection_failed"),
    ).toHaveLength(2));
  });

  it("logs a running AppID the library could not resolve once per set, since it stops automatic selection", async () => {
    const { resetSupportLog, readSupportLog } = await import("../src/supportLog");
    resetSupportLog();
    api.getStatus.mockResolvedValue(status(true));
    steam.listRunningGames
      .mockResolvedValueOnce({ available: true, games: [game], unresolvedAppIds: [3000000123] })
      .mockResolvedValueOnce({ available: true, games: [game], unresolvedAppIds: [3000000123] })
      .mockResolvedValue({ available: true, games: [game], unresolvedAppIds: [] });
    const unresolved = () => readSupportLog().entries.filter((entry) => entry.event === "games.running_unresolved");

    renderContent();

    await waitFor(() => expect(unresolved()).toHaveLength(1));
    expect(unresolved()[0].fields).toMatchObject({ app_ids: "3000000123", resolved_app_ids: String(game.appId) });
    // The same set on the next pass is not a second line, and the set
    // clearing is what the selection that follows already records.
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    expect(unresolved()).toHaveLength(1);
  });
});

describe("cheat picker initial query logging", () => {
  const pickerProps = () => ({
    appId: 10, inspection: inspect as any, live: true, liveUnavailableReason: null,
    autoloadEnabled: false, pinned: [], startupPreferences: [], rememberedPreferences: [],
    configuredValues: [], onApplied: vi.fn(), onTogglePin: vi.fn(), onSaveConfiguredValues: vi.fn(),
    onTableRefused: vi.fn(), onValidateStartupPlan: vi.fn(), onSnapshot: vi.fn(),
    onSnapshotInvalidated: vi.fn(), onCancel: vi.fn(),
  });

  it("does not record closing the picker mid-query as a failure", async () => {
    // The query owns an AbortController and the cleanup aborts it, so the
    // runtime client throws between batches. That is the user doing what the
    // control is for, and the panel's own boundaries already treat it as such.
    const { resetSupportLog, readSupportLog } = await import("../src/supportLog");
    resetSupportLog();
    runtimeClient.queryRuntimeControlsPartial.mockRejectedValue(
      new runtimeClient.RuntimeQueryAbortedError("aborted"),
    );

    const view = render(<CheatSelectionModal {...(pickerProps() as any)} />);
    await waitFor(() => expect(runtimeClient.queryRuntimeControlsPartial).toHaveBeenCalled());
    view.unmount();

    await waitFor(() => expect(
      readSupportLog().entries.filter((entry) => entry.event === "cheats.initial_query_failed"),
    ).toHaveLength(0));
  });

  it("records a real initial-query failure", async () => {
    const { resetSupportLog, readSupportLog } = await import("../src/supportLog");
    resetSupportLog();
    runtimeClient.queryRuntimeControlsPartial.mockRejectedValue(new Error("session identity did not match"));

    render(<CheatSelectionModal {...(pickerProps() as any)} />);

    await waitFor(() => expect(
      readSupportLog().entries.filter((entry) => entry.event === "cheats.initial_query_failed"),
    ).toHaveLength(1));
  });
});


describe("Manage catalogue readback", () => {
  it("reopens unavailable entries and keeps every profile holding one SHA", async () => {
    const snapshot = status(true);
    const missing = { ...table, sha256: "b".repeat(64), filename: "Missing.CT", available: false };
    const elsewhere = { ...missing, sha256: "c".repeat(64), filename: "Elsewhere.CT" };
    snapshot.tables.push(missing, elsewhere);
    snapshot.profiles[0].table_library.push(missing.sha256);
    snapshot.profiles.push({ ...snapshot.profiles[0], app_id: 20, name: "Second Game" });
    snapshot.profiles.push({ ...snapshot.profiles[0], app_id: 30, name: "Third Game" });
    api.getStatus.mockResolvedValue(snapshot);
    renderContent();
    await screen.findByText("Game.CT");
    for (let opening = 0; opening < 2; opening++) {
      fireEvent.click(screen.getByRole("button", { name: "Manage" }));
      const picker = [...modalState.nodes].reverse().find((node: any) => node?.props?.onOpenLocalFile);
      expect(picker.props.tables.map((item: any) => item.sha256)).toContain(missing.sha256);
      expect(picker.props.otherTables.map((item: any) => item.sha256)).toContain(elsewhere.sha256);
      expect(picker.props.selectedBy[SHA]).toEqual({ names: ["Game", "Second Game", "Third Game"], count: 3 });
      await act(async () => { picker.props.onClose(); });
    }
  });
});


it("passes bounded holder display data to Manage for 10000 long profile names", async () => {
  const snapshot = status(true);
  snapshot.profiles = Array.from({ length: 10_000 }, (_, i) => ({
    ...snapshot.profiles[0], app_id: i + 10, name: `${i}`.padEnd(1024, "x"),
  }));
  api.getStatus.mockResolvedValue(snapshot);
  renderContent();
  await screen.findByText("Game.CT");
  fireEvent.click(screen.getByRole("button", { name: "Manage" }));
  const picker = [...modalState.nodes].reverse().find((node: any) => node?.props?.onOpenLocalFile);
  const holders = picker.props.selectedBy[SHA];
  expect(holders.count).toBe(10_000);
  expect(holders.names).toHaveLength(3);
  expect(JSON.stringify(holders).length).toBeLessThan(220);
});


describe("Compatibility survives a later preference refusal", () => {
  // `reported` is what `confirm_table_working` told the client. False stands for
  // the post-commit-uncertain write: the evidence is already in the backend and
  // the RPC still refused to claim it, which is the case that used to leave
  // Search and Manage showing the previous snapshot until they were remounted.
  it.each([["picker", true], ["pinned", true], ["picker", false], ["pinned", false]] as const)(
      "converges Search and Manage after %s activation and refused remembering, reported proof %s", async (surface, reported) => {
    api.validateEffectiveStartupPlan.mockResolvedValue({ action_count: 1, limit: 2048, fits: true });
    let confirmed = false;
    const evidence = { app_id: 10, table_sha256: SHA, target_process: "game.exe", pe_version: "1", steam_build_id: null, last_working_at: 1, invalidated: false, state: "matching" };
    api.getStatus.mockImplementation(async () => {
      const snapshot = status(true);
      snapshot.profiles[0].autoload_enabled = false;
      snapshot.profiles[0].pinned = [7];
      return { ...snapshot, table_compatibility: { schema: 2, reason: null, entries: confirmed ? [evidence] : [] } };
    });
    runtimeClient.queryRuntimeControlsPartial.mockImplementation(async () => ({
      envelope: liveRuntime(), results: [{ ...liveRuntime().status.results[0], active: confirmed }], unavailable: [],
    }));
    runtimeClient.applyRuntimeSelection.mockImplementation(async () => {
      confirmed = true;
      return {
        envelope: liveRuntime(), results: liveRuntime().status.results,
        compatibilityConfirmed: reported, compatibilityMayHaveChanged: true,
      };
    });
    api.setRememberedCheats.mockRejectedValue(Object.assign(new Error("preference refused"), {
      name: "Python ValueError", pythonTraceback: "Traceback (most recent call last):\nValueError: preference refused",
    }));
    renderContent();
    await screen.findByText("Game.CT");
    let pickerView: ReturnType<typeof render> | undefined;
    let picker: any;
    if (surface === "picker") {
      fireEvent.click(await screen.findByRole("button", { name: "Configure cheats" }));
      picker = await waitFor(() => {
        const node = modalState.nodes.find((node: any) => node.type === CheatSelectionModal);
        expect(node).toBeTruthy();
        return node;
      });
      pickerView = render(picker);
      fireEvent.click(within(await screen.findByTestId("cheat-row-7")).getByTestId("toggle"));
      fireEvent.click(screen.getByRole("button", { name: "Apply", exact: true }));
    } else {
      fireEvent.click(within(await screen.findByTestId("pinned-cheat-7")).getByTestId("toggle"));
    }
    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
    await waitFor(() => expect(failureShown()).toContain("preference refused"));
    pickerView?.unmount();
    if (picker) await act(async () => picker.props.onCancel());
    const failure = modalState.nodes.find((node: any) => node.type === ActionFailureModal);
    await act(async () => failure.props.onClose());
    for (const name of ["Search", "Manage"]) {
      fireEvent.click(await screen.findByRole("button", { name, exact: true }));
      expect(modalState.nodes.at(-1).props.compatibility).toEqual([evidence]);
      await act(async () => {
        const props = modalState.nodes.at(-1).props;
        (props.onCancel ?? props.onClose)();
      });
    }
  });
});


describe("Updating CE Decky only where no game is running", () => {
  // Installing replaces the backend and restarts Steam's interface, so it is
  // made only where the backend says no game is running. The press stays where
  // it is and says why; the backend refuses the same start on its own.
  function offering() {
    const snapshot: any = status(true);
    // These cases exercise update consent, not Auto-load. Starting CE in the
    // background could disable Advanced just as a case tried to open it.
    snapshot.profiles[0].autoload_enabled = false;
    snapshot.update = {
      current_version: "0.5.0", auto_check: true, latest_version: "0.5.1", update_available: true,
      checked_at: 1, last_error: null, page_url: "", last_result: null, recovery: null,
      install_supported: true, checking: false, operation: null,
    };
    api.getStatus.mockResolvedValue(snapshot);
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
  }
  const updateModals = () => modalState.nodes.filter((node: any) => node?.type === UpdateModal);
  // What the backend's own start check answers, which is what the press asks.
  const running = (appIds: number[], available = true) => api.getUpdateBlocker.mockResolvedValue(
    !available
      ? { blocked: true, kind: "running_state_unavailable", reason: "CE Decky could not confirm that no game is running. Close any running games and try again." }
      : appIds.length
        ? { blocked: true, kind: "game_running", reason: "Close any running games before updating CE Decky, then try again." }
        : { blocked: false, kind: null, reason: null },
  );

  it("refuses from Home while a game is running, with one notification and no window", async () => {
    offering();
    running([10]);
    renderContent();
    const press = await screen.findByText("Update to v0.5.1");
    fireEvent.click(press);
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(expect.objectContaining({
      body: "Close any running games before updating CE Decky, then try again.",
    })));
    expect(updateModals()).toHaveLength(0);
    expect(api.startPluginUpdate).not.toHaveBeenCalled();
    expect(screen.getByText("Update to v0.5.1")).toBeTruthy();
  });

  it("opens the confirmation with the notes of the release it names", async () => {
    offering();
    const snapshot = await api.getStatus();
    snapshot.update.release_notes = "Fixes a crash.";
    snapshot.update.release_notes_truncated = true;
    snapshot.update.page_url = "https://github.com/goooroooX/CE-Decky/releases/tag/v0.5.1";
    running([]);
    renderContent();
    fireEvent.click(await screen.findByText("Update to v0.5.1"));
    await waitFor(() => expect(updateModals()).toHaveLength(1));
    expect(updateModals()[0].props).toEqual(expect.objectContaining({
      targetVersion: "0.5.1", notes: "Fixes a crash.", notesTruncated: true,
      pageUrl: "https://github.com/goooroooX/CE-Decky/releases/tag/v0.5.1",
    }));
  });

  it("takes the notes from Advanced where it found a newer release than the panel", async () => {
    offering();
    running([]);
    renderContent();
    const press = await screen.findByRole("button", { name: "Advanced…" });
    await waitFor(() => expect((press as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(press);
    await waitFor(() => expect(modalState.nodes.some((node: any) => node.type === AdvancedModal)).toBe(true));
    const advanced = modalState.nodes.find((node: any) => node.type === AdvancedModal);
    const newer = { ...(await api.getStatus()).update, latest_version: "0.5.2", release_notes: "Newer notes." };
    await act(async () => { advanced.props.onStartUpdate("0.5.2", newer); });
    await waitFor(() => expect(updateModals()).toHaveLength(1));
    expect(updateModals()[0].props).toEqual(expect.objectContaining({ targetVersion: "0.5.2", notes: "Newer notes." }));
  });

  it("refuses where the backend cannot be asked at all", async () => {
    offering();
    api.getUpdateBlocker.mockRejectedValue(new Error("the backend did not answer"));
    renderContent();
    fireEvent.click(await screen.findByText("Update to v0.5.1"));
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(expect.objectContaining({
      body: "CE Decky could not confirm that no game is running. Close any running games and try again.",
    })));
    expect(updateModals()).toHaveLength(0);
  });

  it("refuses where it cannot be ruled out that a game is running", async () => {
    offering();
    running([], false);
    renderContent();
    fireEvent.click(await screen.findByText("Update to v0.5.1"));
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(expect.objectContaining({
      body: "CE Decky could not confirm that no game is running. Close any running games and try again.",
    })));
    expect(updateModals()).toHaveLength(0);
  });

  it("opens the confirmation where no game is running, once however fast it is pressed", async () => {
    offering();
    running([]);
    renderContent();
    const press = await screen.findByText("Update to v0.5.1");
    fireEvent.click(press);
    fireEvent.click(press);
    await waitFor(() => expect(updateModals()).toHaveLength(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(updateModals()).toHaveLength(1);
  });

  it("leaves Advanced open when its press is refused", async () => {
    offering();
    running([10, 20]);
    renderContent();
    await screen.findByText("Update to v0.5.1");
    fireEvent.click(screen.getByRole("button", { name: "Advanced…" }));
    const index = await waitFor(() => {
      const at = modalState.nodes.findIndex((node: any) => node.type === AdvancedModal);
      expect(at).toBeGreaterThanOrEqual(0);
      return at;
    });
    await act(async () => { modalState.nodes[index].props.onStartUpdate("0.5.1"); });
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(expect.objectContaining({
      body: "Close any running games before updating CE Decky, then try again.",
    })));
    expect(modalState.closes[index]).not.toHaveBeenCalled();
    expect(updateModals()).toHaveLength(0);
  });
});
