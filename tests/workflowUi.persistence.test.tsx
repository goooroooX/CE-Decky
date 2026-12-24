// Persistence, durable writes, managed data, acquisition and updates. The shared mocks, fixtures and helpers are in `workflowUi.harness.tsx`, imported first, and the doubles they answer with in `workflowUi.doubles.ts`.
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

  it.each([true, false])("writes a setting another script allocates only while that one runs too: %s", async (allocated) => {
    // 21 sits inside 20 and stands in memory 22 allocates, elsewhere in the table.
    const allocator = { ...nestedInspection.controls[0], id: 22, description: "Allocate", path: ["Allocate"], structure: ["Allocate"] };
    const controls = [...nestedInspection.controls.map((control: any) => control.id === 21 ? { ...control, owner_script_id: 22 } : control), allocator];
    const results = [
      { generation: 1, record_id: 20, ok: true, active: true, value: null, error: null },
      { generation: 1, record_id: 21, ok: true, active: false, value: "2", error: null },
      { generation: 1, record_id: 22, ok: true, active: allocated, value: null, error: null },
    ];
    const onApplied = vi.fn().mockResolvedValue(undefined);
    renderConfigured({
      inspection: { ...nestedInspection, total_entries: 3, controls }, configuredValues: [{ record_id: 21, value: "7" }], onApplied,
    }, results);
    const row = await screen.findByTestId("cheat-row-21");
    await revealDetails(within(row));
    fireEvent.change(within(row).getByLabelText("Value"), { target: { value: "8" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1]).toEqual(allocated
      ? [expect.objectContaining({ record_id: 21, active: null, value: "8", requires_active: [20, 22] })]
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
      queried: 1, active: 1, deactivated: 1, deactivatedIds: [7], corrected: 0, correctedIds: [], writtenOffIds: [], envelope: live,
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
      queried: 1, active: 1, deactivated: 1, deactivatedIds: [7], corrected: 0, correctedIds: [], writtenOffIds: [], envelope: live,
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
      queried: 1, active: 1, deactivated: 1, deactivatedIds: [7], corrected: 0, correctedIds: [], writtenOffIds: [], envelope: live,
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
