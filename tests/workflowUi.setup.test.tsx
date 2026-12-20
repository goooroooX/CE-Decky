// The home panel and managed setup, from Auto-load waking for its target on. The shared mocks, fixtures and helpers are in `workflowUi.harness.tsx`, imported first, and the doubles they answer with in `workflowUi.doubles.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHA, details, diagnostics, failureShown, game, inspect, launch, liveRuntime, noRuntime, openAdvanced, openPicker, pressLocalFile, renderContent, revealDetails, status, table } from "./workflowUi.harness";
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

describe("Home panel and managed setup", () => {
  it("wakes Auto-load when the target this table is for finally appears", onFastClock(async () => {
    // The ordinary shape of a game that starts through a launcher: the prefix
    // holds `Launcher.exe` first and the game itself seconds later, with the
    // launch observation reporting `running` throughout. Auto-load correctly
    // declines to launch against a target that is proven absent, and then had
    // nothing to wake it: the effect watched whether the game was running,
    // which never changed, so the automatic workflow stayed asleep for the rest
    // of the session while the manual press beside it worked.
    let observed = ["Launcher.exe"];
    api.getCELaunchCapability.mockImplementation(async () => ({
      ...launch, game: { ...launch.game, windows_executables: observed },
    }));
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    api.prepareSession.mockResolvedValue({});
    api.launchCEForGame.mockResolvedValue({
      operation_id: "op", app_id: 10, mode: "attached", state: "connected",
      session_id: "session", message: "connected", error: null,
    });
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect(api.getCELaunchCapability.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 4000 });
    expect(api.launchCEForGame).not.toHaveBeenCalled();

    observed = ["game.exe"];
    await waitFor(() => expect(api.launchCEForGame).toHaveBeenCalledTimes(1), { timeout: 6000 });
  }), 12000);

  it("refuses to start or auto-load against a target this game is not running", onFastClock(async () => {
    // The panel already proved the absence and said so in its own row, telling
    // the reader to repair the target before starting - and left the press
    // underneath live. The attach then waits for a process that is not there,
    // which on this panel looks exactly like Cheat Engine failing.
    api.getCELaunchCapability.mockResolvedValue({
      ...launch,
      game: { ...launch.game, windows_executables: ["Launcher.exe"] },
    });
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    // Said once, in the row under the press that it disables, and carrying the
    // repair: what the game did start, and where the target is set.
    expect(screen.getByText("Cannot start yet")).toBeTruthy();
    expect(screen.getByText(/game\.exe is not running in this game\. This game is running Launcher\.exe/)).toBeTruthy();
    expect(screen.queryByTestId("panel-target-not-running")).toBeNull();
    expect((screen.getByRole("button", { name: "Load table & start CE" }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(steam.listRunningGames.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 4000 });
    expect(api.launchCEForGame).not.toHaveBeenCalled();
  }), 6000);

  it("still starts where the absence is not proven", async () => {
    // An observation that saw nothing is a prefix that has not got going, not a
    // game running the wrong program, and a warning a reader cannot act on is
    // worse than none. The default fixture is exactly that case.
    const snapshot = status(true);
    // Off, because what this is about is the press being offered rather than
    // what happens when something takes it.
    snapshot.profiles[0].autoload_enabled = false;
    api.getStatus.mockResolvedValue(snapshot);
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    expect(screen.queryByTestId("panel-target-not-running")).toBeNull();
    await waitFor(() => expect((screen.getByRole("button", { name: "Load table & start CE" }) as HTMLButtonElement).disabled).toBe(false));
  }, 6000);

  it("refuses to start or auto-load while another game owns Cheat Engine", onFastClock(async () => {
    api.getCELaunchCapability.mockResolvedValue({
      ...launch, owned_launch_owners: [{ app_id: 99, state: "matched", recovered: true }],
    });
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    // Setup names the owner, and the Cheats section refuses the start for the
    // same launcher-global reason instead of offering a button that must fail.
    expect((await screen.findAllByText(/Cheat Engine is still running for AppID 99/)).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Cannot start yet")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Load table & start CE" }) as HTMLButtonElement).disabled).toBe(true);
    // Auto-load must not enter its retry loop against an impossible global
    // precondition.
    await waitFor(() => expect(steam.listRunningGames.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 4000 });
    expect(api.launchCEForGame).not.toHaveBeenCalled();
  }), 6000);

  it("fails Home closed when connected runtime identity does not match the prepared exact descriptor", async () => {
    const mismatched = liveRuntime();
    mismatched.status.descriptor_sha256 = "9".repeat(64);
    api.getRuntimeStatus.mockResolvedValue(mismatched);
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    expect(await screen.findByText("Not connected")).toBeTruthy();
    // The picker stays reachable so this table can still be set up, but it must
    // never read or write the session whose identity does not match.
    expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));
    expect(modalState.nodes.find((node: any) => node.type === CheatSelectionModal).props.live).toBe(false);
    expect(runtimeClient.queryRuntimeControlsPartial).not.toHaveBeenCalled();
  });

  it("switches auto-load on when cheats are configured with nothing running", async () => {
    const mismatched = liveRuntime();
    mismatched.status.descriptor_sha256 = "9".repeat(64);
    api.getRuntimeStatus.mockResolvedValue(mismatched);
    const snapshot = status();
    snapshot.profiles[0].autoload_enabled = false;
    api.getStatus.mockResolvedValue(snapshot);
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    expect(await screen.findByText("Not connected")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));
    const picker = modalState.nodes.find((node: any) => node.type === CheatSelectionModal);

    // With nothing running the selection can only reach Cheat Engine through
    // auto-load, so switching a cheat on there is the request to apply it.
    // What the picker owes the user is saying so before Apply, not a second
    // control to find.
    expect(picker.props.autoloadEnabled).toBe(false);
    await picker.props.onApplied([{ record_id: 7, active: true, value: "100" }], null);
    await waitFor(() => expect(api.setAutoload).toHaveBeenCalledWith(10, SHA, true));
    expect(api.setRememberedCheats).toHaveBeenCalledWith(10, SHA, [{ record_id: 7, active: true, value: "100" }]);
  });

  it("leaves auto-load alone when a value was typed but no cheat was switched on", async () => {
    // Typing a value and pinning a row is configuring the table, not asking for
    // it to run: the value belongs to a cheat that is still off, and the
    // runtime already declines to write one for a cheat that is off. Arming
    // auto-load here started Cheat Engine with the game for nothing.
    const mismatched = liveRuntime();
    mismatched.status.descriptor_sha256 = "9".repeat(64);
    api.getRuntimeStatus.mockResolvedValue(mismatched);
    const snapshot = status();
    snapshot.profiles[0].autoload_enabled = false;
    api.getStatus.mockResolvedValue(snapshot);
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));
    const picker = modalState.nodes.find((node: any) => node.type === CheatSelectionModal);

    await picker.props.onApplied([{ record_id: 7, active: null, value: "100" }], null);
    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalledWith(10, SHA, [{ record_id: 7, active: null, value: "100" }]));
    expect(api.setAutoload).not.toHaveBeenCalled();
  });

  it.each([false, true])("leaves auto-load unchanged after a configuration-only Apply (armed=%s)", async (armed) => {
    api.getRuntimeStatus.mockResolvedValue(liveRuntime());
    const snapshot = status();
    snapshot.profiles[0].autoload_enabled = armed;
    // Exercise both temptations: arm for an old active choice, or disarm when
    // the already armed profile has no active choices. A value edit does neither.
    const remembered = armed ? [] : [{ record_id: 7, active: true, value: "2" }];
    snapshot.profiles[0].remembered = remembered;
    api.getStatus.mockResolvedValue(snapshot);
    renderContent();
    await screen.findByText("Game.CT");
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    await waitFor(() => expect(modalState.nodes.some((node: any) => node.type === CheatSelectionModal)).toBe(true));
    const picker = modalState.nodes.find((node: any) => node.type === CheatSelectionModal);
    await picker.props.onApplied(remembered, null, undefined, true);
    expect(api.setAutoload).not.toHaveBeenCalled();
  });

  it("says Apply will start Cheat Engine with the game before the user presses it", async () => {
    // The behaviour is intended; the defect was that the first time the user
    // heard about it was the toast after the durable commit.
    const mismatched = liveRuntime();
    mismatched.status.descriptor_sha256 = "9".repeat(64);
    api.getRuntimeStatus.mockResolvedValue(mismatched);
    const snapshot = status();
    snapshot.profiles[0].autoload_enabled = false;
    api.getStatus.mockResolvedValue(snapshot);
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));

    render(modalState.nodes.find((node: any) => node.type === CheatSelectionModal));
    // One line on the row, and the consequence a press has behind its `?`. The
    // three sentences used to be the row itself, which on a handheld wrapped to
    // five lines above a list that is counted in rows.
    const banner = await screen.findByTestId("cheats-stored-only");
    expect(banner.textContent).toContain("Apply saves this table's selection");
    expect(screen.queryByText(/switches on Load last table & cheats/)).toBeNull();
    fireEvent.click(within(banner).getByRole("button", { name: "?" }));
    expect(await screen.findByText(/switches on Load last table & cheats/)).toBeTruthy();
  });

  it("does not repeat the arming disclosure when auto-load is already on", async () => {
    const mismatched = liveRuntime();
    mismatched.status.descriptor_sha256 = "9".repeat(64);
    api.getRuntimeStatus.mockResolvedValue(mismatched);
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));

    render(modalState.nodes.find((node: any) => node.type === CheatSelectionModal));
    await screen.findByText("Cheat Engine is not running");
    expect(screen.queryByText(/switches on Load last table & cheats/)).toBeNull();
  });

  it("switches auto-load off when the last cheat is switched off with nothing running", async () => {
    // Arming and disarming ask the same question, so a table left with every
    // cheat off does not keep starting Cheat Engine on the next launch for
    // nothing. The value stays stored for whenever the cheat is switched back
    // on; it is not work auto-load has to do on its own.
    const mismatched = liveRuntime();
    mismatched.status.descriptor_sha256 = "9".repeat(64);
    api.getRuntimeStatus.mockResolvedValue(mismatched);
    const snapshot = status();
    snapshot.profiles[0].autoload_enabled = true;
    api.getStatus.mockResolvedValue(snapshot);
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));
    const picker = modalState.nodes.find((node: any) => node.type === CheatSelectionModal);

    await picker.props.onApplied([{ record_id: 7, active: false, value: "100" }], null);
    await waitFor(() => expect(api.setAutoload).toHaveBeenCalledWith(10, SHA, false));
    expect(api.setRememberedCheats).toHaveBeenCalledWith(10, SHA, [{ record_id: 7, active: false, value: "100" }]);
  });

  it("reopens with nothing on after the last cheat was switched off", async () => {
    // The third thing the disarm has to be true of, and the one a reader
    // actually sees: the picker opened again with nothing running seeds every
    // row off and turns on only what this table was configured to do. The value
    // stays stored for whenever the cheat is switched back on.
    render(<CheatSelectionModal
      appId={10}
      inspection={inspect as any}
      pinned={[]}
      startupPreferences={[]}
      rememberedPreferences={[{ record_id: 7, active: false, value: "100" }]}
      configuredValues={[]}
      autoloadEnabled={false}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 0, limit: 2048, fits: true })}
      onTogglePin={vi.fn().mockResolvedValue([])}
      onApplied={vi.fn()}
      onCancel={vi.fn()}
    />);

    const row = await screen.findByTestId("cheat-row-7");
    expect((within(row).getByTestId("toggle") as HTMLInputElement).checked).toBe(false);
    expect(row.textContent).toContain("100");
  });

  it("leaves auto-load alone when a cheat is still on", async () => {
    const mismatched = liveRuntime();
    mismatched.status.descriptor_sha256 = "9".repeat(64);
    api.getRuntimeStatus.mockResolvedValue(mismatched);
    const snapshot = status();
    snapshot.profiles[0].autoload_enabled = true;
    api.getStatus.mockResolvedValue(snapshot);
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));
    const picker = modalState.nodes.find((node: any) => node.type === CheatSelectionModal);

    await picker.props.onApplied([
      { record_id: 7, active: true, value: null },
      { record_id: 9, active: false, value: null },
    ], null);
    await waitFor(() => expect(api.setRememberedCheats).toHaveBeenCalled());
    expect(api.setAutoload).not.toHaveBeenCalled();
  });

  it("never labels live cheats or opens the picker with an inspection from another exact table SHA", async () => {
    // A partially failed activation can leave a newer inspection cached while the
    // backend profile still points at the previous exact SHA.
    api.inspectTableSha.mockResolvedValue({ ...inspect, sha256: "7".repeat(64) });
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    expect(await screen.findByText("0 active")).toBeTruthy();
    expect(screen.queryByText("Health")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    expect(await screen.findByText(/no longer matches this game's selected exact table SHA/)).toBeTruthy();
    expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(0);
  });

  it("requires one explicit confirmation before a managed reinstall transaction starts", async () => {
    api.getManagedCECapability.mockResolvedValue({
      schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
      network_download_enabled: true, native_extraction_enabled: true, reason: "ready",
      release: { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" },
      operation: null,
    });
    api.getCELaunchCapability.mockResolvedValue({ ...launch, game: { ...launch.game, running: false } });
    renderContent();

    const reinstall = await screen.findByRole("button", { name: /^(Reinstall|Install)$/ });
    fireEvent.click(reinstall);
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    expect(modalState.nodes[0].type).toBe(DeckyConfirmModal);
    expect(api.startManagedCEInstall).not.toHaveBeenCalled();

    modalState.nodes[0].props.onCancel();
    expect(api.startManagedCEInstall).not.toHaveBeenCalled();
  });

  it("clears stale reinstall progress after the backend consumes a completed operation", onFastClock(async () => {
    const capability = {
      schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
      network_download_enabled: true, native_extraction_enabled: true, reason: "ready",
      release: { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" },
      operation: null,
    };
    const extracting = {
      operation_id: "f".repeat(32), state: "extracting", progress: null,
      message: "Extracting the reviewed Cheat Engine files locally", error: null, installed: null,
    };
    api.getManagedCECapability.mockResolvedValue(capability);
    api.startManagedCEInstall.mockResolvedValue(extracting);
    api.pollManagedCEInstall.mockResolvedValue({ ...extracting, state: "completed", message: "Managed Cheat Engine is ready", installed: { root: "/managed", executable: "/managed/Cheat Engine.exe", sha256: "a".repeat(64), size: 1 } });
    api.completeManagedCEInstall.mockResolvedValue({ root: "/managed", executable: "/managed/Cheat Engine.exe", sha256: "a".repeat(64), size: 1, completed_now: true });
    renderContent();

    fireEvent.click(await screen.findByRole("button", { name: /^(Reinstall|Install)$/ }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    modalState.nodes[0].props.onOK();
    await waitFor(() => expect(api.completeManagedCEInstall).toHaveBeenCalledWith("f".repeat(32)));
    await waitFor(() => expect(screen.queryByTestId("setup-progress")).toBeNull());
    expect((screen.getByRole("button", { name: /^(Reinstall|Install)$/ }) as HTMLButtonElement).disabled).toBe(false);
    expect(decky.toast).toHaveBeenCalledTimes(1);
    expect(decky.toast).toHaveBeenCalledWith({ title: "CE Decky", body: "Cheat Engine installation was verified." });
  }));

  it.each(["lost start", "lost poll", "rejected cancel", "cancelled refresh", "consumed completion"])("reconciles managed setup with one owner (%s)", onFastClock(async (scenario) => {
    resetSupportLog();
    const active = { operation_id: "7".repeat(32), state: "verifying", progress: null, message: "Verifying", error: null, installed: null };
    const completed = { ...active, state: "completed", installed: { root: "/managed", executable: "/managed/CE.exe", sha256: "a".repeat(64), size: 1 } };
    const capability = {
      schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
      network_download_enabled: true, native_extraction_enabled: true, reason: "ready", operation: active,
      release: { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" },
    };
    api.getManagedCECapability.mockResolvedValue(capability);
    api.pollManagedCEInstall.mockResolvedValue(completed);
    api.completeManagedCEInstall.mockImplementation(async () => {
      api.getManagedCECapability.mockResolvedValue({ ...capability, operation: null });
      return { ...completed.installed, completed_now: true };
    });
    if (scenario === "lost start") {
      api.getManagedCECapability.mockResolvedValueOnce({ ...capability, operation: null });
      api.startManagedCEInstall.mockRejectedValue(new Error("start receipt lost"));
    }
    if (scenario === "lost poll") api.pollManagedCEInstall.mockRejectedValueOnce(new Error("poll receipt lost"));
    let finishCancel!: () => void;
    if (scenario.includes("cancel") || scenario === "consumed completion") {
      api.cancelManagedCEInstall.mockImplementationOnce(() => new Promise((resolve, reject) => {
        finishCancel = () => {
          if (scenario === "rejected cancel") reject(new Error("cancel receipt lost"));
          else if (scenario === "cancelled refresh") {
            api.getManagedCECapability.mockRejectedValue(new Error("capability read failed"));
            resolve({ ...active, state: "cancelled" });
          } else {
            api.completeManagedCEInstall.mockRejectedValueOnce(new Error("completion receipt lost")).mockResolvedValue({ ...completed.installed, completed_now: false });
            api.getStatus.mockResolvedValue({ ...status(true), ce: { ...status(true).ce, executable: completed.installed.executable } });
            api.getManagedCECapability.mockResolvedValue({ ...capability, operation: null });
            resolve(completed);
          }
        };
      }));
    }
    renderContent();
    if (scenario === "lost start") {
      fireEvent.click(await screen.findByRole("button", { name: /^(Reinstall|Install)$/ }));
      await waitFor(() => expect(modalState.nodes.length).toBe(1));
      act(() => modalState.nodes[0].props.onOK());
    }
    if (scenario.includes("cancel") || scenario === "consumed completion") {
      fireEvent.click(await screen.findByRole("button", { name: "Cancel", exact: true }));
      expect((screen.getByRole("button", { name: "Cancelling…" }) as HTMLButtonElement).disabled).toBe(true);
      await act(async () => { finishCancel(); });
      if (scenario === "rejected cancel") await waitFor(() => expect((screen.getByRole("button", { name: "Cancel", exact: true }) as HTMLButtonElement).disabled).toBe(false));
    }
    if (scenario === "cancelled refresh") {
      await waitFor(() => expect(decky.toast).toHaveBeenCalledWith({ title: "CE Decky", body: "Cheat Engine setup cancelled." }));
      expect(readSupportLog().entries.some((entry) => entry.event === "ui.operation_failed" && entry.fields.operation === "managed_setup.cancel")).toBe(false);
    } else {
      await waitFor(() => expect(api.completeManagedCEInstall).toHaveBeenCalledWith(active.operation_id), { timeout: 2500 });
      await waitFor(() => expect(screen.queryByTestId("setup-progress")).toBeNull());
      await waitFor(() => expect((screen.getByRole("button", { name: "Advanced…" }) as HTMLButtonElement).disabled).toBe(false));
    }
    if (scenario === "lost poll") expect(api.pollManagedCEInstall).toHaveBeenCalledTimes(2);
    if (scenario === "rejected cancel") expect(api.pollManagedCEInstall).toHaveBeenCalled();
    expect(api.startManagedCEInstall).toHaveBeenCalledTimes(scenario === "lost start" ? 1 : 0);
  }));

  it("does not let a late abandoned capability read restore setup after Cancel", onFastClock(async () => {
    const active = { operation_id: "7".repeat(32), state: "verifying", progress: null, message: "Verifying", error: null, installed: null };
    const capability = { schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true, network_download_enabled: true, native_extraction_enabled: true, reason: "ready", release: null, operation: active };
    let late!: (value: unknown) => void;
    api.getManagedCECapability.mockResolvedValueOnce(capability)
      .mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }))
      .mockResolvedValue({ ...capability, operation: null });
    api.pollManagedCEInstall.mockRejectedValue(new Error("poll unavailable"));
    api.cancelManagedCEInstall.mockResolvedValue({ ...active, state: "cancelled" });
    renderContent();
    await waitFor(() => expect(late).toBeTypeOf("function"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel", exact: true }));
    // The same budget the cancellation cases above use: the owner is inside a
    // poll backoff with a capability read still outstanding, so how long the
    // latch takes to clear is a property of the machine rather than of the
    // panel, and one second is under it on a loaded CI runner.
    await waitFor(() => expect((screen.getByRole("button", { name: "Advanced…" }) as HTMLButtonElement).disabled).toBe(false), { timeout: 2500 });
    await act(async () => { late(capability); });
    expect(screen.getByTestId("setup-progress").textContent).toContain("cancelled");
    expect(screen.queryByRole("button", { name: "Cancel", exact: true })).toBeNull();
  }));

  it.each(["cancelled", "completed", "failed"])("records managed cancellation start and one correlated outcome (%s)", async (outcome) => {
    resetSupportLog();
    const active = { operation_id: "7".repeat(32), state: "verifying", progress: null, message: "Verifying", error: null, installed: null };
    api.getManagedCECapability.mockResolvedValue({
      schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
      network_download_enabled: true, native_extraction_enabled: true, reason: "ready", operation: null,
      release: { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" },
    });
    api.startManagedCEInstall.mockResolvedValue(active);
    api.pollManagedCEInstall.mockImplementation(() => new Promise(() => undefined));
    if (outcome === "failed") api.completeManagedCEInstall.mockRejectedValue(new Error("managed CE setup changed; refresh before completing it"));
    else api.completeManagedCEInstall.mockResolvedValue({ completed_now: true });
    let finish!: (value: unknown) => void;
    let fail!: (cause: Error) => void;
    api.cancelManagedCEInstall.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    renderContent();
    fireEvent.click(await screen.findByRole("button", { name: /^(Reinstall|Install)$/ }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    modalState.nodes[0].props.onOK();
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    act(() => { cancel.click(); cancel.click(); });
    expect(api.cancelManagedCEInstall).toHaveBeenCalledOnce();
    const press = readSupportLog().entries.find((entry) => entry.event === "ui.action" && entry.fields.action === "home_panel.cancel");
    const events = () => readSupportLog().entries.filter((entry) => entry.fields.operation === "managed_setup.cancel");
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ event: "ui.operation_started", fields: { operation_id: active.operation_id, action: "home_panel.cancel", interaction: press?.fields.interaction } });
    await act(async () => { if (outcome === "failed") fail(new Error("cancel refused")); else finish({ ...active, state: outcome }); });
    await waitFor(() => expect(events().map((entry) => entry.event)).toEqual(["ui.operation_started", outcome === "failed" ? "ui.operation_failed" : "ui.operation_completed"]));
    expect(events()[1].fields.interaction).toBe(press?.fields.interaction);
  });

  it("registers a setup when cancellation arrives after native promotion", async () => {
    const verifying = {
      operation_id: "7".repeat(32), state: "verifying", progress: null,
      message: "Verifying the extracted Cheat Engine tree", error: null, installed: null,
    };
    const completed = {
      ...verifying, state: "completed",
      message: "Managed Cheat Engine is ready; cancellation arrived after the irreversible promotion commit point",
      installed: { root: "/managed", executable: "/managed/Cheat Engine.exe", sha256: "a".repeat(64), size: 1 },
    };
    const activeCapability = {
      schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
      network_download_enabled: true, native_extraction_enabled: true, reason: "ready",
      release: { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" },
      operation: verifying,
    };
    api.getManagedCECapability
      .mockResolvedValueOnce({ ...activeCapability, operation: null })
      .mockResolvedValue({ ...activeCapability, operation: null });
    api.startManagedCEInstall.mockResolvedValue(verifying);
    api.cancelManagedCEInstall.mockResolvedValue(completed);
    api.completeManagedCEInstall.mockResolvedValue({ ...completed.installed, completed_now: true });
    api.pollManagedCEInstall.mockImplementation(() => new Promise(() => undefined));
    renderContent();

    fireEvent.click(await screen.findByRole("button", { name: /^(Reinstall|Install)$/ }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    modalState.nodes[0].props.onOK();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(api.completeManagedCEInstall).toHaveBeenCalledWith("7".repeat(32)));
    await waitFor(() => expect(screen.queryByText(/cancellation arrived after the irreversible/)).toBeNull());
    expect(decky.toast).toHaveBeenCalledWith({
      title: "CE Decky",
      body: "Cancellation arrived after promotion; Cheat Engine installation was verified.",
    });
  });

  it("keeps home usable when a superseded observer sees the already consumed completion", onFastClock(async () => {
    // Reproduces the packaged setup lockout: the winning monitor consumed the
    // completion, this observer's own poll still resolved with the terminal
    // `completed` snapshot, and its completion RPC was then rejected. The
    // retained snapshot used to hide Reinstall CE and disable the whole
    // workflow with no controller-reachable way out.
    const capability = {
      schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
      network_download_enabled: true, native_extraction_enabled: true, reason: "ready",
      release: { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" },
      operation: null,
    };
    const extracting = {
      operation_id: "c".repeat(32), state: "extracting", progress: null,
      message: "Extracting the reviewed Cheat Engine files locally", error: null, installed: null,
    };
    api.getManagedCECapability.mockResolvedValue(capability);
    api.startManagedCEInstall.mockResolvedValue(extracting);
    api.pollManagedCEInstall.mockResolvedValue({
      ...extracting, state: "completed", message: "Managed Cheat Engine is ready",
      installed: { root: "/managed", executable: "/managed/Cheat Engine.exe", sha256: "a".repeat(64), size: 1 },
    });
    api.completeManagedCEInstall.mockRejectedValueOnce(new Error("completion receipt lost")).mockResolvedValue({ executable: "/managed/Cheat Engine.exe", sha256: "a".repeat(64), root: "/managed", size: 1, completed_now: false });
    renderContent();

    fireEvent.click(await screen.findByRole("button", { name: /^(Reinstall|Install)$/ }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    modalState.nodes[0].props.onOK();
    await waitFor(() => expect(api.completeManagedCEInstall).toHaveBeenCalledWith("c".repeat(32)));

    const reinstall = await screen.findByRole("button", { name: /^(Reinstall|Install)$/ });
    await waitFor(() => expect((reinstall as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText("completed · Managed Cheat Engine is ready")).toBeNull();
    expect((screen.getByRole("button", { name: "Search" }) as HTMLButtonElement).disabled).toBe(false);
    expect(decky.toast).not.toHaveBeenCalledWith({ title: "CE Decky", body: "Cheat Engine installation was verified." });
  }));

  it("does not toast when another setup observer already committed the exact completion", async () => {
    const completed = {
      operation_id: "e".repeat(32), state: "completed", progress: null,
      message: "Managed Cheat Engine is ready", error: null,
      installed: { root: "/managed", executable: "/managed/Cheat Engine.exe", sha256: "a".repeat(64), size: 1 },
    };
    api.getManagedCECapability
      .mockResolvedValueOnce({
        schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
        network_download_enabled: true, native_extraction_enabled: true, reason: "ready",
        release: { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" },
        operation: completed,
      })
      .mockResolvedValue({
        schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
        network_download_enabled: true, native_extraction_enabled: true, reason: "ready",
        release: { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" },
        operation: null,
      });
    api.completeManagedCEInstall.mockResolvedValue({ ...completed.installed, completed_now: false });
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });

    renderContent();

    await waitFor(() => expect(api.completeManagedCEInstall).toHaveBeenCalledWith("e".repeat(32)));
    await waitFor(() => expect(screen.queryByText("completed · Managed Cheat Engine is ready")).toBeNull());
    expect(decky.toast).not.toHaveBeenCalled();
  });

  it("reconciles an overlapping setup monitor after another frontend consumes completion", onFastClock(async () => {
    const oldStatus = status(false);
    const registered = status(false);
    // Reconciling this operation requires the registered installation to be the
    // managed release it was for; a merely valid Cheat Engine can be the one
    // rollback preserved.
    registered.ce.executable = `/home/deck/.cheat-engine-decky/ce/installations/${"b".repeat(64)}/cheatengine-x86_64.exe`;
    registered.ce.valid = true;
    registered.ce.sha256 = "c".repeat(64);
    const extracting = {
      operation_id: "9".repeat(32), state: "extracting", progress: null,
      message: "Extracting the reviewed Cheat Engine files locally", error: null, installed: null,
    };
    const activeCapability = {
      schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
      network_download_enabled: true, native_extraction_enabled: true, reason: "ready",
      release: { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" },
      operation: extracting,
    };
    api.completeManagedCEInstall.mockResolvedValue({ executable: registered.ce.executable, sha256: registered.ce.sha256, root: "/managed", size: 1, completed_now: false });
    api.getStatus.mockResolvedValueOnce(oldStatus).mockResolvedValue(registered);
    api.getManagedCECapability
      .mockResolvedValueOnce(activeCapability)
      .mockResolvedValue({ ...activeCapability, operation: null });
    api.pollManagedCEInstall.mockRejectedValue(new Error("managed CE install operation is unknown"));
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });

    renderContent();

    expect((await screen.findByTestId("setup-progress")).textContent).toContain("Extracting the reviewed Cheat Engine files locally");
    await waitFor(() => expect(api.pollManagedCEInstall).toHaveBeenCalledWith("9".repeat(32)), { timeout: 1500 });
    await waitFor(() => expect(screen.queryByTestId("setup-progress")).toBeNull());
    expect(screen.getByTestId("ce-row").textContent).toContain("cccccccc");
    expect(screen.queryByText("managed CE install operation is unknown")).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  }));

  it("does not clear an interrupted force reinstall of the release already registered", onFastClock(async () => {
    // Reinstalling the registered release means the identity predicate is
    // satisfied before the operation even starts, so it cannot distinguish
    // "this reinstall committed" from "the previous install is still there".
    const release = { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" };
    const registered = status(false);
    registered.ce.valid = true;
    registered.ce.executable = `/home/deck/.cheat-engine-decky/ce/installations/${"b".repeat(64)}/cheatengine-x86_64.exe`;
    const capability = {
      schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
      network_download_enabled: true, native_extraction_enabled: true, reason: "ready",
      release, operation: null,
    };
    api.getStatus.mockResolvedValue(registered);
    api.getManagedCECapability.mockResolvedValue(capability);
    api.startManagedCEInstall.mockResolvedValue({
      operation_id: "7".repeat(32), state: "downloading", progress: null,
      message: "Downloading a fresh reviewed Cheat Engine artifact for reinstall", error: null, installed: null,
    });
    api.pollManagedCEInstall.mockRejectedValue(new Error("managed CE install operation is unknown"));
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    renderContent();

    const reinstall = await screen.findByRole("button", { name: /^(Reinstall|Install)$/ });
    await waitFor(() => expect((reinstall as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(reinstall);
    // A forced reinstall takes one explicit confirmation before it starts.
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    act(() => modalState.nodes[0].props.onOK());

    await waitFor(() => expect(api.startManagedCEInstall).toHaveBeenCalledWith(true));
    expect(await screen.findByText("managed CE install operation is unknown")).toBeTruthy();
    expect(decky.toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ body: "Cheat Engine installation was verified." }),
    );

    // Refusing the false success must not leave the panel blocked: the backend
    // has no operation, so nothing will ever advance that local snapshot, and
    // an active one keeps every ordinary Home action disabled.
    await waitFor(() => expect((screen.getByRole("button", { name: "Advanced…" }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByRole("button", { name: "Choose" }) as HTMLButtonElement).disabled).toBe(false);
    // And the setup itself can be attempted again.
    expect((screen.getByRole("button", { name: /^(Reinstall|Install)$/ }) as HTMLButtonElement).disabled).toBe(false);
  }));

  it("does not hide a failed reinstall when the previous CE remains valid", onFastClock(async () => {
    const capability = {
      schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
      network_download_enabled: true, native_extraction_enabled: true, reason: "ready",
      release: { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" },
      operation: null,
    };
    const extracting = {
      operation_id: "8".repeat(32), state: "extracting", progress: null,
      message: "Extracting the reviewed Cheat Engine files locally", error: null, installed: null,
    };
    api.getManagedCECapability.mockResolvedValue(capability);
    api.startManagedCEInstall.mockResolvedValue(extracting);
    api.pollManagedCEInstall.mockResolvedValue({
      ...extracting, state: "failed", message: "Managed Cheat Engine setup failed",
      error: "replacement verification failed; previous CE preserved",
    });
    renderContent();

    fireEvent.click(await screen.findByRole("button", { name: /^(Reinstall|Install)$/ }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    modalState.nodes[0].props.onOK();

    expect(await screen.findByText("replacement verification failed; previous CE preserved")).toBeTruthy();
    expect(screen.getByTestId("ce-row").textContent).toContain("aaaaaaaa");
  }));

  it("unblocks game selection after managed setup even when the optional launch refresh stalls", onFastClock(async () => {
    const capability = {
      schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
      network_download_enabled: true, native_extraction_enabled: true, reason: "ready",
      release: { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" },
      operation: null,
    };
    const extracting = {
      operation_id: "d".repeat(32), state: "extracting", progress: null,
      message: "Extracting the reviewed Cheat Engine files locally", error: null, installed: null,
    };
    api.getManagedCECapability.mockResolvedValue(capability);
    api.startManagedCEInstall.mockResolvedValue(extracting);
    api.pollManagedCEInstall.mockResolvedValue({ ...extracting, state: "completed", message: "Managed Cheat Engine is ready", installed: { root: "/managed", executable: "/managed/Cheat Engine.exe", sha256: "a".repeat(64), size: 1 } });
    api.completeManagedCEInstall.mockResolvedValue({ root: "/managed", executable: "/managed/Cheat Engine.exe", sha256: "a".repeat(64), size: 1, completed_now: true });
    api.getCELaunchCapability.mockResolvedValueOnce({ ...launch, game: { ...launch.game, running: false } }).mockImplementation(() => new Promise(() => undefined));
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    renderContent();

    fireEvent.click(await screen.findByRole("button", { name: /^(Reinstall|Install)$/ }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    modalState.nodes[0].props.onOK();
    await waitFor(() => expect(api.completeManagedCEInstall).toHaveBeenCalledWith("d".repeat(32)));
    await waitFor(() => expect((screen.getByRole("button", { name: "Choose" }) as HTMLButtonElement).disabled).toBe(false));
  }));

  it.each([false, true])("disables conflicting edits and close-prompt mutations while pinning (dropdown=%s)", async (dropdown) => {
    let finish!: (value: number[]) => void;
    const onTogglePin = vi.fn(() => new Promise<number[]>((resolve) => { finish = resolve; }));
    const onApplied = vi.fn();
    const onCancel = vi.fn();
    const selectedInspection = dropdown ? { ...inspect, controls: inspect.controls.map((control: any) => ({ ...control, kind: "dropdown", dropdown_values: [["100", "Low"], ["250", "High"]], dropdown_read_only: true })) } : inspect;
    render(<CheatSelectionModal appId={10} inspection={selectedInspection as any} live pinned={[]}
      startupPreferences={[]} rememberedPreferences={[]} configuredValues={[]}
      onSaveConfiguredValues={vi.fn()} onValidateStartupPlan={vi.fn()}
      onTogglePin={onTogglePin} onApplied={onApplied} onCancel={onCancel} />);
    await screen.findAllByTestId(/^cheat-row-/);
    await revealDetails();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "250" } });
    fireEvent.click(screen.getByRole("button", { name: "Controller Back" }));
    const prompt = within(screen.getByTestId("unsaved-prompt"));
    act(() => {
      (screen.getByLabelText("Pinned") as HTMLInputElement).click();
      prompt.getByRole("button", { name: "Apply" }).click();
    });
    expect(onTogglePin).toHaveBeenCalledOnce();
    expect((within(screen.getByTestId("cheat-row-7")).getByTestId("toggle") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("Value") as HTMLInputElement).disabled).toBe(true);
    for (const name of ["Apply", "Discard"]) {
      const button = prompt.getByRole("button", { name });
      expect((button as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(button);
    }
    expect(screen.getByTestId("unsaved-prompt")).toBeTruthy();
    expect(onApplied).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    await act(async () => { finish([7]); });
    expect((screen.getByLabelText("Value") as HTMLInputElement).disabled).toBe(false);
    expect((prompt.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("commits a pin immediately as profile state and keeps it out of the Apply diff", async () => {
    const onTogglePin = vi.fn().mockResolvedValue([7]);
    const onApplied = vi.fn().mockResolvedValue(undefined);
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
      autoloadEnabled={false}
      onTogglePin={onTogglePin}
      onApplied={onApplied}
      onCancel={vi.fn()}
    />);

    await screen.findAllByTestId(/^cheat-row-/);
    await revealDetails();
    const pin = await screen.findByLabelText("Pinned");
    expect((pin as HTMLInputElement).checked).toBe(false);
    fireEvent.click(pin);
    await waitFor(() => expect(onTogglePin).toHaveBeenCalledWith(7, true));
    await waitFor(() => expect((screen.getByLabelText("Pinned") as HTMLInputElement).checked).toBe(true));

    // The pinned section is now reachable, and pinning alone is not a runtime mutation.
    fireEvent.change(screen.getByLabelText("Section"), { target: { value: "pinned" } });
    const row = screen.getByTestId("cheat-row-7");
    expect(row.textContent).toContain("Health");
    expect(row.textContent).toContain("pinned");
    expect(runtimeClient.applyRuntimeSelection).not.toHaveBeenCalled();
  });

  function renderWithRememberedHealth(onApplied = vi.fn().mockResolvedValue(undefined), onCancel = vi.fn()) {
    const off = { ...liveRuntime().status.results[0], active: false };
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: [off], unavailable: [] });
    render(<CheatSelectionModal appId={10} inspection={inspect as any} live pinned={[]}
      startupPreferences={[]} rememberedPreferences={[{ record_id: 7, active: true, value: "100" }]} configuredValues={[]}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      autoloadEnabled={false} onTogglePin={vi.fn()} onApplied={onApplied} onCancel={onCancel} />);
  }

  it("offers the cheats last left on to a running Cheat Engine, and closes over the offer without asking", async () => {
    const onCancel = vi.fn();
    renderWithRememberedHealth(undefined, onCancel);

    await screen.findByTestId("cheats-remembered-offered");
    expect((within(screen.getByTestId("cheat-row-7")).getByTestId("toggle") as HTMLInputElement).checked).toBe(true);
    // The header counts what the game holds, and the row says what is waiting.
    expect(screen.getByTestId("cheats-summary").textContent).toMatch(/^0 active \u00b7 1 unapplied/);
    expect(screen.getByTestId("cheats-remembered-offered").textContent).toContain("1 from last time, not on yet: press Apply");
    fireEvent.click(screen.getByRole("button", { name: "Controller Back" }));
    expect(screen.queryByTestId("unsaved-prompt")).toBeNull();
    expect(onCancel).toHaveBeenCalledOnce();
    expect(runtimeClient.applyRuntimeSelection).not.toHaveBeenCalled();
  });

  it("stops asking for Apply once the offered cheat is switched off here, and asks again once it is back on", async () => {
    renderWithRememberedHealth();
    const row = await screen.findByTestId("cheats-remembered-offered");
    const toggle = () => within(screen.getByTestId("cheat-row-7")).getByTestId("toggle");
    fireEvent.click(toggle());
    expect(row.textContent).toContain("Cheats from last time are left off");
    expect(row.textContent).not.toContain("press Apply");
    expect(screen.getByTestId("cheats-summary").textContent).toMatch(/^0 active/);
    expect(screen.getByTestId("cheats-summary").textContent).not.toContain("unapplied");
    fireEvent.click(toggle());
    expect(row.textContent).toContain("1 from last time, not on yet: press Apply");
  });

  it("switches the offered cheats on with Apply", async () => {
    const onApplied = vi.fn().mockResolvedValue(undefined);
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results });
    renderWithRememberedHealth(onApplied);

    await screen.findByTestId("cheats-remembered-offered");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(runtimeClient.applyRuntimeSelection.mock.calls[0][1]).toEqual([
      expect.objectContaining({ record_id: 7, active: true }),
    ]);
  });

  it("says how far a long Apply has got once it has run ten seconds, and not before", async () => {
    // Cheat Engine answers an Apply one cheat at a time, and a screen that only
    // greyed itself out for a minute looked stuck.
    let finish!: (value: unknown) => void;
    let progress!: (answered: number, total: number) => void;
    runtimeClient.applyRuntimeSelection.mockImplementation((_app: number, _desired: unknown, onProgress: typeof progress) => {
      progress = onProgress;
      onProgress(1, 2);
      return new Promise((resolve) => { finish = resolve; });
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderWithRememberedHealth();
      await screen.findByTestId("cheats-remembered-offered");
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      await waitFor(() => expect(runtimeClient.applyRuntimeSelection).toHaveBeenCalledOnce());

      // A moment in, an Apply says nothing new.
      expect(screen.getByTestId("cheats-summary").textContent).not.toMatch(/applying/);
      expect(screen.queryByTestId("cheats-applying")).toBeNull();

      await act(async () => { vi.advanceTimersByTime(10_000); });
      expect(screen.getByTestId("cheats-summary").textContent).toMatch(/applying 1 of 2/);
      expect(screen.getByTestId("cheats-applying")).toBeTruthy();
      await act(async () => { progress(2, 2); });
      expect(screen.getByTestId("cheats-summary").textContent).toMatch(/applying 2 of 2/);

      await act(async () => { finish({ envelope: liveRuntime(), results: liveRuntime().status.results }); });
      await waitFor(() => expect(screen.queryByTestId("cheats-applying")).toBeNull());
      expect(screen.getByTestId("cheats-summary").textContent).not.toMatch(/applying/);
    } finally {
      vi.useRealTimers();
      runtimeClient.applyRuntimeSelection.mockReset();
    }
  });

  it("drops the offer once a failed Apply has reconciled the form to the game", async () => {
    const off = { ...liveRuntime().status.results[0], active: false };
    const on = { ...off, active: true, generation: 2 };
    runtimeClient.applyRuntimeSelection.mockRejectedValueOnce(new Error("temporary bridge failure"));
    renderWithRememberedHealth();
    await screen.findByTestId("cheats-remembered-offered");
    // The reconciliation after the failure: the offered cheat reached the game.
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: [on], unavailable: [] });

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await screen.findByText(/temporary bridge failure/);
    await waitFor(() => expect(screen.queryByTestId("cheats-remembered-offered")).toBeNull());
  });

  it("hands up what one Apply could not switch on without asking about the table", async () => {
    const onApplied = vi.fn().mockResolvedValue(undefined);
    const onTableRefused = vi.fn();
    const refused = [{ record_id: 7, label: "Health", reason: "Cheat Engine ran it and it went straight back off." }];
    runtimeClient.applyRuntimeSelection.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results, refused });
    const off = { ...liveRuntime().status.results[0], active: false };
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: [off], unavailable: [] });
    render(<CheatSelectionModal appId={10} inspection={inspect as any} live pinned={[]}
      startupPreferences={[]} rememberedPreferences={[]} configuredValues={[]}
      onSaveConfiguredValues={vi.fn().mockResolvedValue(undefined)}
      onValidateStartupPlan={vi.fn().mockResolvedValue({ action_count: 1, limit: 2048, fits: true })}
      autoloadEnabled={false} onTogglePin={vi.fn()} onApplied={onApplied} onTableRefused={onTableRefused} onCancel={vi.fn()} />);

    fireEvent.click(within(await screen.findByTestId("cheat-row-7")).getByTestId("toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(onApplied.mock.calls[0][4]).toEqual(refused);
    expect(onTableRefused).not.toHaveBeenCalled();
  });

  it("names each cheat that did not switch on and why, and counts the rest past a screenful", () => {
    const refused = Array.from({ length: 9 }, (_, index) => ({
      record_id: index + 1, label: `Cheat ${index + 1}`, reason: index === 0 ? "Cheat Engine ran it and it went straight back off." : "It needs \u201cCheat 1\u201d, which did not switch on.",
    }));
    render(<CheatsNotSwitchedOnModal refused={refused} onClose={vi.fn()} />);
    expect(screen.getByText("9 cheats did not switch on")).toBeTruthy();
    expect(screen.getByTestId("cheat-not-switched-on-1").textContent).toContain("went straight back off");
    expect(screen.getByTestId("cheat-not-switched-on-5")).toBeTruthy();
    expect(screen.queryByTestId("cheat-not-switched-on-6")).toBeNull();
    expect(screen.getByTestId("cheats-not-switched-on-more").textContent).toContain("And 4 more");
  });

  it("asks before closing over an offered cheat the reader has since edited", async () => {
    const onCancel = vi.fn();
    renderWithRememberedHealth(undefined, onCancel);

    await screen.findByTestId("cheats-remembered-offered");
    await revealDetails();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "250" } });
    fireEvent.click(screen.getByRole("button", { name: "Controller Back" }));
    expect(screen.getByTestId("unsaved-prompt")).toBeTruthy();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("leaves Search responsible for review preparation failure without stacking an error modal", async () => {
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    api.inspectTableSha.mockRejectedValueOnce(new Error("Review preparation failed"));
    await expect(modalState.nodes[0].props.onSelected(SHA)).rejects.toThrow("Review preparation failed");
    expect(modalState.nodes).toHaveLength(1);
    expect(modalState.nodes[0].type).toBe(TableSearchModal);
    expect(modalState.closes[0]).not.toHaveBeenCalled();
  });

  it.each([true, false, null])("waits for activation A's own Stop and isolates activation B (confirmed=%s)", async (confirmed) => {
    api.getCELaunchCapability.mockResolvedValue({ ...launch, operations: [{ operation_id: "live", app_id: 10, state: "connected" }] });
    api.saveProfile.mockResolvedValue({});
    api.setExecutionConsent.mockResolvedValue({});
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    await act(async () => { await modalState.nodes[0].props.onSelected(SHA); });
    const a = modalState.nodes[1];
    // B may already have been prepared; it owns no activation or Stop yet.
    await act(async () => { await modalState.nodes[0].props.onSelected(SHA); });
    const b = modalState.nodes[2];
    let finishRead!: (value: any) => void;
    runtimeClient.queryRuntimeControlsPartial.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    let runA!: Promise<any>;
    const settledA = vi.fn();
    act(() => { runA = a.props.onUse("game.exe", vi.fn()).then(() => null, (cause: unknown) => cause).then((result: unknown) => { settledA(); return result; }); });
    await waitFor(() => expect(finishRead).toBeTypeOf("function"));
    let finishStop!: () => void;
    api.stopCEForGame.mockImplementationOnce(() => new Promise((resolve, reject) => {
      // A clean stop, because this is about which activation a Stop belongs to:
      // one that could not prove the game clean holds B as well, which is its
      // own case below.
      finishStop = () => confirmed === null
        ? resolve({ stopped: false, recovered: false })
        : confirmed
          ? resolve({ stopped: true, recovered: false, quiesce: { asked: true, answered: true, reason: null, cleanup_confirmed: true, records_put_down: 0, records_unsettled: [] } })
          : reject(new Error("Stop refused"));
    }));
    const stopA = a.props.onAbort().then(() => null, (cause: unknown) => cause);
    await act(async () => { finishRead({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] }); });
    expect(settledA).not.toHaveBeenCalled();
    expect(modalState.closes[1]).not.toHaveBeenCalled();
    await act(async () => { finishStop(); await stopA; });
    const outcome = await runA;
    if (confirmed) expect(outcome.message).toContain("Stopped at your request");
    else expect(outcome).toBeNull();

    let finishB!: (value: any) => void;
    runtimeClient.queryRuntimeControlsPartial.mockImplementationOnce(() => new Promise((resolve) => { finishB = resolve; }));
    let runB!: Promise<void>;
    act(() => { runB = b.props.onUse("game.exe", vi.fn()); });
    await waitFor(() => expect(finishB).toBeTypeOf("function"));
    // A's stale callback cannot stop B or write into B's state.
    expect(await a.props.onAbort()).toContain("nothing to stop");
    expect(api.stopCEForGame).toHaveBeenCalledOnce();
    await act(async () => { finishB({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] }); await runB; });
    expect(modalState.closes[2]).toHaveBeenCalledOnce();
  });

  it.each([
    ["a cheat it named", 1],
    ["nothing it could confirm", 0],
  ])("does not start another table in a game the last one may still have changed (%s)", async (_case, unsettled) => {
    // The stop ends the old Cheat Engine either way, and what that table left
    // changed can no longer be undone: its restore resolves symbols belonging
    // to the process that just ended. The backend holds the game from then on,
    // and the switch reads that hold before anything is saved.
    let capability: any = { ...launch, operations: [{ operation_id: "live", app_id: 10, state: "connected" }] };
    api.getCELaunchCapability.mockImplementation(async () => capability);
    api.stopCEForGame.mockImplementation(async () => {
      capability = { ...launch, operations: [], run_holds: { dirty: { since: 1, unsettled }, autoload_held: false } };
      return { stopped: true, recovered: false, quiesce: { asked: true, answered: true, reason: null, cleanup_confirmed: false, records_unsettled: unsettled ? ["6"] : [] } };
    });
    api.saveProfile.mockResolvedValue({});
    api.setExecutionConsent.mockResolvedValue({});
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    await act(async () => { await modalState.nodes[0].props.onSelected(SHA); });
    const review = modalState.nodes[1];
    await expect(review.props.onUse("other.exe", vi.fn())).rejects.toThrow("Restart the game before starting a table in it");
    expect(api.stopCEForGame).toHaveBeenCalledOnce();
    expect(api.saveProfile).not.toHaveBeenCalled();
    expect(api.setExecutionConsent).not.toHaveBeenCalled();
    expect(api.launchCEForGame).not.toHaveBeenCalled();
    // A second press finds no Cheat Engine to stop, and the hold is still the
    // backend's, so it is refused the same way.
    await expect(review.props.onUse("other.exe", vi.fn())).rejects.toThrow("Restart the game before starting a table in it");
    expect(api.saveProfile).not.toHaveBeenCalled();
    // Home says it before anything is pressed, and offers to clear it.
    expect((await screen.findByTestId("dirty-run")).textContent).toContain("no table is started in it until it has been restarted");

    // Once the backend has proven that run over, the switch goes through.
    capability = { ...launch, operations: [], run_holds: { dirty: null, autoload_held: false } };
    await act(async () => { await review.props.onUse("other.exe", vi.fn()).catch(() => undefined); });
    expect(api.saveProfile).toHaveBeenCalled();
  });

  it("clears the hold from Home when the reader asks to", async () => {
    let capability: any = { ...launch, run_holds: { dirty: { since: 1, unsettled: 0 }, autoload_held: false } };
    api.getCELaunchCapability.mockImplementation(async () => capability);
    api.clearGameRunHolds.mockImplementation(async () => {
      capability = { ...launch, run_holds: { dirty: null, autoload_held: false } };
      return { cleared: ["dirty"], run_holds: capability.run_holds };
    });
    renderContent();
    const row = await screen.findByTestId("dirty-run");
    fireEvent.click(within(row).getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(api.clearGameRunHolds).toHaveBeenCalledWith(10));
    await waitFor(() => expect(screen.queryByTestId("dirty-run")).toBeNull());
  });

  it("switches tables as before where the stop proved the game clean", async () => {
    api.getCELaunchCapability.mockResolvedValue({ ...launch, operations: [{ operation_id: "live", app_id: 10, state: "connected" }] });
    api.stopCEForGame.mockResolvedValue({
      stopped: true, recovered: false,
      quiesce: { asked: true, answered: true, reason: null, cleanup_confirmed: true, records_put_down: 2, records_unsettled: [] },
    });
    api.saveProfile.mockResolvedValue({});
    api.setExecutionConsent.mockResolvedValue({});
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    await act(async () => { await modalState.nodes[0].props.onSelected(SHA); });
    const review = modalState.nodes[1];
    const outcome = await review.props.onUse("other.exe", vi.fn()).then(() => null, (cause: Error) => cause);
    expect(outcome?.message ?? "").not.toContain("Restart the game");
    expect(api.saveProfile).toHaveBeenCalled();
  });

  it("does not mark a continuing activation aborted when Stop fails", async () => {
    resetSupportLog();
    const owned = { ...launch, operations: [{ operation_id: "live", app_id: 10, state: "connected" }] };
    api.getCELaunchCapability.mockResolvedValue(owned);
    api.saveProfile.mockResolvedValue({});
    api.setExecutionConsent.mockResolvedValue({});
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    await act(async () => { await modalState.nodes[0].props.onSelected(SHA); });
    const review = modalState.nodes[1];
    let finishRead!: (value: any) => void;
    runtimeClient.queryRuntimeControlsPartial.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    let activation!: Promise<void>;
    act(() => { activation = review.props.onUse("game.exe", vi.fn()); });
    await waitFor(() => expect(finishRead).toBeTypeOf("function"));
    api.stopCEForGame.mockRejectedValueOnce(new Error("Stop not confirmed"));
    await expect(review.props.onAbort()).rejects.toThrow("Stop not confirmed");
    await act(async () => {
      finishRead({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] });
      await activation;
    });
    expect(modalState.closes[1]).toHaveBeenCalledOnce();
    expect(readSupportLog().entries.some((entry) => JSON.stringify(entry).includes("Stopped at your request"))).toBe(false);
  });

  it("hands Search to Review serially so Decky never has two workflow modals stacked", async () => {
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    expect(modalState.nodes[0].type).toBe(TableSearchModal);

    await modalState.nodes[0].props.onSelected(SHA);
    await waitFor(() => expect(modalState.nodes.length).toBe(2));
    expect(modalState.nodes[1].type).toBe(TableReviewModal);
    expect(modalState.events).toEqual(["show", "close", "show"]);
  });

  it("shows the state of the table this game is on, on the panel itself", async () => {
    // It was the one table with no mark anywhere: the row said "marked as not
    // working" in words and said nothing at all about a table proven to work,
    // so the state of the table a user is actually using was the one state they
    // had to open another screen to see.
    const proven = status(true);
    proven.table_compatibility = {
      schema: 3, reason: null,
      entries: [{
        app_id: 10, table_sha256: SHA, target_process: "game.exe", pe_version: "1",
        steam_build_id: null,
        last_working_at: 1789334726, invalidated: false, state: "matching",
      }],
    };
    api.getStatus.mockResolvedValue(proven);
    renderContent();

    // Waited for, because the mark needs the selected game as well as the
    // status, and the selection settles a round trip after the first render.
    await waitFor(() => expect(
      within(screen.getByTestId("table-row")).getByLabelText("Worked on this build"),
    ).toBeTruthy());
    // Before the name rather than beside the buttons: this row already carries
    // a filename and two presses in a 300 pixel column, and a third thing in
    // the trailing group laid Manage off the edge of the panel.
    const row = screen.getByTestId("table-row");
    const glyph = within(row).getByLabelText("Worked on this build");
    const manage = within(row).getByRole("button", { name: "Manage" });
    expect(glyph.compareDocumentPosition(manage) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The name scrolls under the ring, so it sits in a marquee track of its
    // own: the mark leads the line that track is on.
    const name = within(row).getByText("Game.CT").closest(".ce-decky-marquee");
    expect(name?.previousSibling).toBe(glyph);
  });

  it("creates the profile a game's first imported table needs and then associates it", async () => {
    // `commitDesiredState` returns the moment its write succeeds and re-reads
    // the authority only when the reply was lost, so reusing the status this
    // screen last saw left the profile it had just written invisible. A game's
    // very first table downloaded, verified and stored, and the press ended in
    // "could not create the game profile" for a profile that was on disk, with
    // nothing associated and nothing offered for review. A game that already
    // had a profile skipped this branch, which is why every later import worked.
    const blank = { app_id: 10, name: "Game", is_shortcut: false, table_sha256: null, target_process: null, execution_consent_sha256: null, startup: [], pinned: [], previous_table_sha256: null, table_history: {}, table_library: [], autoload_enabled: false, remembered: [] };
    const withoutProfile = { ...status(true), profiles: [] };
    const created = { ...status(true), profiles: [blank] };
    const associated = { ...status(true), profiles: [{ ...blank, table_library: [SHA] }] };
    api.getStatus.mockResolvedValue(withoutProfile);
    api.saveProfile.mockImplementation(async () => { api.getStatus.mockResolvedValue(created); return {}; });
    api.associateTable.mockImplementation(async () => { api.getStatus.mockResolvedValue(associated); return {}; });

    renderContent();
    await waitFor(() => expect((screen.getByRole("button", { name: "Search" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));

    await modalState.nodes[0].props.onSelected(SHA);
    expect(api.saveProfile).toHaveBeenCalledWith(10, "Game", false, null, null);
    await waitFor(() => expect(api.associateTable).toHaveBeenCalledWith(10, SHA));
    await waitFor(() => expect(modalState.nodes.length).toBe(2));
    expect(modalState.nodes[1].type).toBe(TableReviewModal);
  });

  it("keeps first-run CE setup prominent and table actions blocked without a game", async () => {
    api.getStatus.mockResolvedValue(status(false, false)); api.getRuntimeStatus.mockResolvedValue(noRuntime());
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    renderContent();
    expect(await screen.findByRole("button", { name: "Download and install CE" })).toBeTruthy();
    expect(screen.getByText("No game selected")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Search" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("selects the game automatically when the other running app is a store launcher", async () => {
    // A game started through a third-party store leaves that store's own library
    // entry running beside it. Without this the observation stays ambiguous and
    // the user has to pick the game by hand every time.
    const launcher = { appId: 77, name: "Epic Games", sortAs: "Epic Games", isShortcut: true };
    steam.listRunningGames.mockResolvedValue({ available: true, games: [launcher, game] });
    steam.listInstalledGames.mockResolvedValue([launcher, game]);
    steam.readAppDetails.mockImplementation(async (appId: number) => appId === launcher.appId
      ? { ...details, appId: launcher.appId, displayName: "Epic Games", isShortcut: true, shortcutExe: "\"/home/deck/Games/Epic Games/Launcher/EpicGamesLauncher.exe\"" }
      : details);
    renderContent();

    expect(await screen.findByText(/Steam · game\.exe/)).toBeTruthy();
    expect(screen.queryByText("No game selected")).toBeNull();
  });

  it("offers the picker only what this device holds of the account's library", async () => {
    // Measured on a Steam Deck: Steam's library carried 39 non-Steam shortcuts
    // while the device's own store held 6, and nine of the twenty-two installed
    // apps were Proton builds and runtimes. Every one of those was offered.
    const elsewhere = { appId: 4093505389, name: "Neon Bazaar", sortAs: "Neon Bazaar", isShortcut: true };
    const here = { appId: 3407131886, name: "Halo Campaign Evolved", sortAs: "Halo", isShortcut: true };
    const proton = { appId: 3658110, name: "Proton 10.0", sortAs: "Proton 10.0", isShortcut: false };
    const queued = { appId: 1151340, name: "Fallout 76", sortAs: "Fallout 76", isShortcut: false };
    const second = { appId: 99, name: "Other Game", sortAs: "Other Game", isShortcut: false };
    // Two running games leave the choice open, which is the path that offers
    // the picker without a game already selected refusing the press.
    steam.listRunningGames.mockResolvedValue({ available: true, games: [game, second] });
    steam.listInstalledGames.mockResolvedValue([game, second, proton, queued, here, elsewhere]);
    api.readLocalLibrary.mockResolvedValue({
      schema: 1,
      steam_app_ids: [game.appId, second.appId, proton.appId],
      unstartable_app_ids: [proton.appId],
      shortcut_app_ids: [here.appId],
      reason: null,
      shortcuts_reason: null,
    });
    steam.readAppDetails.mockResolvedValue(details);
    renderContent();

    // Waited for, the way the neighbouring case does: the panel offers the
    // choice once it has settled on two running games, and the press before
    // that lands on a screen that is still deciding.
    expect(await screen.findByText("2 games running; choose one")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === GamePickerModal)).toHaveLength(1));
    const picker = modalState.nodes.find((node: any) => node.type === GamePickerModal);
    // Proton is installed and is not a game; Fallout 76 is queued rather than
    // installed; Neon Bazaar is a shortcut belonging to another device.
    expect(picker.props.games.map((entry: any) => entry.appId).sort())
      .toEqual([game.appId, second.appId, here.appId].sort());
  });

  it("counts and marks only the real games once a launcher is filtered out", async () => {
    // The published running state was written before the launcher filtering and
    // kept the store's own entry, so Home counted it as a running game and the
    // picker offered it as one of the candidates the user might have meant.
    const launcher = { appId: 77, name: "Epic Games", sortAs: "Epic Games", isShortcut: true };
    const second = { appId: 99, name: "Other Game", sortAs: "Other Game", isShortcut: false };
    const unrelated = { appId: 55, name: "Not Running", sortAs: "Not Running", isShortcut: false };
    steam.listRunningGames.mockResolvedValue({ available: true, games: [launcher, game, second] });
    steam.listInstalledGames.mockResolvedValue([unrelated, launcher, game, second]);
    steam.readAppDetails.mockImplementation(async (appId: number) => appId === launcher.appId
      ? { ...details, appId: launcher.appId, displayName: "Epic Games", isShortcut: true, shortcutExe: "\"/home/deck/Games/Epic Games/Launcher/EpicGamesLauncher.exe\"" }
      : details);
    renderContent();

    // Two real games remain, so this stays ambiguous and Home asks. The count
    // it shows is the filtered one, not the three that were observed.
    expect(await screen.findByText("2 games running; choose one")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === GamePickerModal)).toHaveLength(1));
    const picker = modalState.nodes.find((node: any) => node.type === GamePickerModal);

    expect(picker.props.runningGames.map((entry: any) => entry.appId).sort()).toEqual([10, 99]);
    // The launcher is still in the library, simply not marked as a candidate.
    expect(picker.props.games.some((entry: any) => entry.appId === launcher.appId)).toBe(true);
  });

  it("never lets the unfiltered observation become an interactive answer", async () => {
    // Choose is not held while the launcher resolution is in flight, so
    // publishing the raw observation first and correcting it afterwards left a
    // window in which the picker opened on the uncorrected answer - and the
    // detector then exited on its own race guard without ever publishing the
    // corrected one, so it stayed wrong.
    const launcher = { appId: 77, name: "Epic Games", sortAs: "Epic Games", isShortcut: true };
    const second = { appId: 99, name: "Other Game", sortAs: "Other Game", isShortcut: false };
    steam.listRunningGames.mockResolvedValue({ available: true, games: [launcher, game, second] });
    steam.listInstalledGames.mockResolvedValue([launcher, game, second]);
    let releaseLauncherDetails!: (value: any) => void;
    const pendingLauncher = new Promise((resolve) => { releaseLauncherDetails = resolve; });
    steam.readAppDetails.mockImplementation(async (appId: number) => {
      if (appId !== launcher.appId) return details;
      // Held open, so the resolution the filtering needs is still in flight.
      await pendingLauncher;
      return { ...details, appId: launcher.appId, displayName: "Epic Games", isShortcut: true, shortcutExe: "\"/home/deck/Games/Epic Games/Launcher/EpicGamesLauncher.exe\"" };
    });
    renderContent();

    // Wait until the detector is actually inside the resolution it is blocked
    // on, which is the exact window this is about: in the old order the raw
    // observation has already been published by this point.
    await waitFor(() => expect(steam.readAppDetails).toHaveBeenCalledWith(launcher.appId));

    // Nothing about what is running may be published while it is unresolved:
    // three running games was the raw observation, and it never becomes state.
    expect(screen.queryByText("3 games running; choose one")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === GamePickerModal)).toHaveLength(1));
    const early = modalState.nodes.find((node: any) => node.type === GamePickerModal);
    expect(early.props.runningGames.some((entry: any) => entry.appId === launcher.appId)).toBe(false);

    await act(async () => { releaseLauncherDetails(null); });
  });

  it("refuses a game change while the game this profile is on is running", async () => {
    // Changing the game underneath a running one is a press away from every
    // question this plugin answers per game: which table is prepared, which
    // process is the target, which session an owned Cheat Engine holds.
    //
    // It is not free. A game is selected automatically *because* it is running,
    // so correcting a detection that landed on the wrong library entry now
    // waits for the game to stop. The row says what releases the press rather
    // than leaving a dead control, and the press itself comes back below.
    const other = { appId: 99, name: "Other Game", sortAs: "Other Game", isShortcut: false };
    steam.listRunningGames.mockResolvedValue({ available: true, games: [game] });
    steam.listInstalledGames.mockResolvedValue([game, other]);
    renderContent();
    expect(await screen.findByText(/Steam · game\.exe/)).toBeTruthy();

    await waitFor(() => expect((screen.getByRole("button", { name: "Change" }) as HTMLButtonElement).disabled).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(modalState.nodes).toHaveLength(0);
  });

  it("refuses a game change decided from a snapshot the game has already outrun", async () => {
    // The row is disabled from an observation up to three seconds old, and the
    // detector is deliberately suspended while a press is in flight. So a game
    // that starts after the last poll leaves an enabled button over a running
    // game, and disabling a control is presentation rather than enforcement.
    const other = { appId: 99, name: "Other Game", sortAs: "Other Game", isShortcut: false };
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    steam.listInstalledGames.mockResolvedValue([game, other]);
    api.getCELaunchCapability.mockResolvedValue({ ...launch, game: { ...launch.game, running: false } });
    renderContent();
    await screen.findByText("No game selected");
    await waitFor(() => expect((screen.getByRole("button", { name: "Choose" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    await waitFor(() => expect(modalState.nodes.length).toBeGreaterThan(0));
    await act(async () => { await modalState.nodes[0].props.onPick(game); });
    expect(await screen.findByText(/Steam · game\.exe/)).toBeTruthy();

    // The game starts here, between the render and the press.
    modalState.nodes.length = 0;
    steam.listRunningGames.mockResolvedValue({ available: true, games: [game] });
    const libraryReads = steam.listInstalledGames.mock.calls.length;
    expect((screen.getByRole("button", { name: "Change" }) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Change" })); });

    // The refusal, and no picker: the press is answered before the library is
    // even read, because the answer decides whether there is anything to open.
    await waitFor(() => expect(screen.getByText(/running now/)).toBeTruthy());
    expect(modalState.nodes.filter((node: any) => node.type === GamePickerModal)).toHaveLength(0);
    expect(steam.listInstalledGames.mock.calls.length).toBe(libraryReads);
  });

  it("refuses a pick made after the game started while the picker was open", async () => {
    // The picker is open for as long as the user takes to read a library, and
    // the detector that would notice is suppressed for every second of it. The
    // refusal has to be made where the press was, so the selection stays where
    // it was and the modal says why.
    const other = { appId: 99, name: "Other Game", sortAs: "Other Game", isShortcut: false };
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    steam.listInstalledGames.mockResolvedValue([game, other]);
    api.getCELaunchCapability.mockResolvedValue({ ...launch, game: { ...launch.game, running: false } });
    renderContent();
    await screen.findByText("No game selected");
    await waitFor(() => expect((screen.getByRole("button", { name: "Choose" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    await waitFor(() => expect(modalState.nodes.length).toBeGreaterThan(0));
    await act(async () => { await modalState.nodes[0].props.onPick(game); });
    expect(await screen.findByText(/Steam · game\.exe/)).toBeTruthy();

    modalState.nodes.length = 0;
    modalState.events.length = 0;
    await waitFor(() => expect((screen.getByRole("button", { name: "Change" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    await waitFor(() => expect(modalState.nodes.length).toBeGreaterThan(0));
    const picker = modalState.nodes.find((node: any) => node.type === GamePickerModal);
    expect(picker).toBeTruthy();

    // Started while the library was on the screen.
    steam.listRunningGames.mockResolvedValue({ available: true, games: [game] });
    await expect(act(async () => { await picker.props.onPick(other); })).rejects.toThrow(/running now/);

    // The context is still the game it was prepared for, and the picker is
    // still open: the refusal reaches the press that was made.
    expect(await screen.findByText(/Steam · game\.exe/)).toBeTruthy();
    expect(modalState.events).not.toContain("close");
  });

  it("keeps a manually chosen game usable for table search while nothing is running", async () => {
    // Searching, downloading, importing and authorizing a table are designed to
    // work for a chosen game; only launching Cheat Engine needs it running.
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    steam.listInstalledGames.mockResolvedValue([game]);
    api.getCELaunchCapability.mockResolvedValue({ ...launch, game: { ...launch.game, running: false } });
    renderContent();
    expect(await screen.findByText("No game selected")).toBeTruthy();

    await waitFor(() => expect((screen.getByRole("button", { name: "Choose" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    await waitFor(() => expect(modalState.nodes.length).toBeGreaterThan(0));
    await act(async () => { await modalState.nodes[0].props.onPick(game); });

    expect(await screen.findByText(/Steam · game\.exe/)).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Search" }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByRole("button", { name: "Manage" }) as HTMLButtonElement).disabled).toBe(false);

    // And the game is still changeable from Home rather than from Advanced,
    // with the whole installed library behind the press: automatic detection
    // can land on the wrong entry, and this is where that is corrected.
    modalState.nodes.length = 0;
    expect((screen.getByRole("button", { name: "Change" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    await waitFor(() => expect(modalState.nodes.length).toBeGreaterThan(0));
    expect(modalState.nodes[0].props.games.map((entry: any) => entry.appId)).toEqual([game.appId]);
  });

  it("refreshes home when a game starts while the panel is open", async () => {
    // The running-game source is polled, so the panel must repaint from the next
    // observation without the user reopening or reloading anything.
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    steam.listInstalledGames.mockResolvedValue([game]);
    api.getStatus.mockResolvedValue(status(false));
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    api.getCELaunchCapability.mockResolvedValue({ ...launch, game: { ...launch.game, running: false } });
    renderContent();
    expect(await screen.findByText("No game selected")).toBeTruthy();

    steam.listRunningGames.mockResolvedValue({ available: true, games: [game] });
    vi.useFakeTimers();
    try {
      // The panel needs one poll to observe the game and further hydration
      // round trips to repaint. How many is an implementation detail, so drive
      // bounded polls on fake timers until the observation lands instead of
      // assuming an exact count.
      for (let poll = 0; poll < 10 && screen.queryByText("No game selected"); poll += 1) {
        await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      }
      expect(screen.queryByText("No game selected")).toBeNull();
      // No profile exists for this game yet, so the row identifies it by AppID.
      expect(screen.getByText(/Steam · AppID 10/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not autoload or expose parallel workflow actions while managed setup survives a frontend reload", onFastClock(async () => {
    resetSupportLog();
    const capability = {
      schema: 3,
      mode: "managed_install",
      managed_install_available: true,
      release_manifest_loaded: true,
      network_download_enabled: true,
      native_extraction_enabled: true,
      reason: "setup active",
      release: { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" },
      operation: {
        operation_id: "e".repeat(32),
        state: "extracting",
        progress: null,
        message: "Installing Cheat Engine",
        error: null,
        installed: null,
      },
    };
    api.getManagedCECapability.mockResolvedValue(capability);
    // The surviving operation must still be extracting while these assertions
    // run. The monitor - not a capability refresh that can be one poll behind -
    // owns the local snapshot, so a terminal poll result would legitimately
    // release the workflow instead of proving this gate.
    api.pollManagedCEInstall.mockResolvedValue({ ...capability.operation });

    renderContent();
    expect((await screen.findByTestId("setup-progress")).textContent).toContain("Installing Cheat Engine");
    expect(screen.queryByRole("button", { name: "Resume CE setup" })).toBeNull();
    await waitFor(() => expect(api.pollManagedCEInstall).toHaveBeenCalledWith("e".repeat(32)), { timeout: 1500 });
    expect(api.launchCEForGame).not.toHaveBeenCalled();
    const starts = readSupportLog().entries.filter((entry) => entry.event === "panel.action_started");
    expect(starts).toHaveLength(1);
    expect(starts[0].fields.automatic).toBe("true");
    expect(starts[0].fields.interaction).toBeUndefined();
    expect((screen.getByRole("button", { name: "Search" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Advanced…" }) as HTMLButtonElement).disabled).toBe(true);
  }));

  it("opens manual game fallback with the freshly enumerated library rather than stale state", async () => {
    api.getStatus.mockResolvedValue(status(false)); api.getRuntimeStatus.mockResolvedValue(noRuntime());
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    renderContent();
    await screen.findByRole("button", { name: "Choose" });
    await waitFor(() => expect((screen.getByRole("button", { name: "Choose" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    await waitFor(() => expect(modalState.nodes.length).toBe(1));
    expect(modalState.nodes[0].type).toBe(GamePickerModal);
    expect(modalState.nodes[0].props.games).toEqual([game]);
    await modalState.nodes[0].props.onPick(game);
    expect(steam.readAppDetails).toHaveBeenCalledWith(game.appId);
    expect(modalState.events).toEqual(["show", "close"]);
  });
  it("keeps Proton, library selection, and runtime refresh live inside the detached Advanced modal", async () => {
    const refreshed = liveRuntime();
    refreshed.status.opened_process_id = 99;
    const otherGame = { appId: 11, name: "Other", sortAs: "Other", isShortcut: false };
    const onRunCELaunchSelfTest = vi.fn().mockResolvedValue(undefined);
    const onRefreshGames = vi.fn().mockResolvedValue([game, otherGame]);
    render(<AdvancedModal
      status={status(true)}
      games={[game]}
      selectedGame={game}
      appDetails={details}
      inspection={inspect}
      targetProcess="game.exe"
      ceLaunch={{ ...launch, proton_tools: [
        { tool_id: "p1", name: "Proton One", path: "/p1", version: "1" },
        { tool_id: "p2", name: "Proton Two", path: "/p2", version: "2" },
      ] } as any}
      launchProtonToolId="p1"
      runtime={noRuntime()}
      selfTest={null}
      busy={false}
      onRefreshGames={onRefreshGames}
      onSaveTargetProcess={vi.fn()}
      onPickCE={vi.fn()}
      onClearCEImport={vi.fn()}
      onRunSelfTest={vi.fn().mockResolvedValue({ ok: true, checks: [] })}
      onLaunchProtonChange={vi.fn()}
      onRunCELaunchSelfTest={onRunCELaunchSelfTest}
      onRefreshRuntime={vi.fn().mockResolvedValue(refreshed)}
      onRefreshProcesses={vi.fn().mockResolvedValue(refreshed)}
      onRetryAttach={vi.fn().mockResolvedValue(refreshed)}
      onRepairSessionState={vi.fn()}
      onRepairOwnedLaunchState={vi.fn()}
      onClearStartup={vi.fn().mockResolvedValue(0)}
      onRevokeConsent={vi.fn()}
      onLoadDiagnostics={vi.fn().mockResolvedValue(diagnostics)}
      onCheckRemoval={vi.fn()}
      onDeleteManagedData={vi.fn()}
      onRefreshAll={vi.fn().mockResolvedValue({ status: status(true), ceLaunch: launch, runtime: refreshed })}
      onClose={vi.fn()}
    />);

    fireEvent.change(screen.getByLabelText("Self-test Proton"), { target: { value: "p2" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(onRunCELaunchSelfTest).toHaveBeenCalledWith("p2"));

    const refreshRuntime = screen.getByRole("button", { name: "Refresh runtime" }) as HTMLButtonElement;
    await waitFor(() => expect(refreshRuntime.disabled).toBe(false));
    fireEvent.click(refreshRuntime);
    expect(await screen.findByText(/Attached PID 99/)).toBeTruthy();

    // The library is re-read here, but the game itself is chosen on the panel:
    // Advanced only reports which entry was resolved.
    fireEvent.click(screen.getByRole("button", { name: "Refresh library" }));
    await waitFor(() => expect(onRefreshGames).toHaveBeenCalledTimes(1));
    expect(screen.queryByLabelText("Game")).toBeNull();
    expect((screen.getByLabelText("Target process") as HTMLInputElement).value).toBe("game.exe");
  });

  /** Advanced's props reduced to the blocklist, which is all these assert. */
  const blocklistProps = (overrides: Record<string, unknown>) => ({
    status: status(true) as any,
    games: [game],
    selectedGame: game,
    appDetails: details,
    inspection: inspect as any,
    live: true,
    targetProcess: "game.exe",
    ceLaunch: launch as any,
    launchProtonToolId: "",
    runtime: noRuntime() as any,
    selfTest: null,
    busy: false,
    onRefreshGames: vi.fn().mockResolvedValue([game]),
    onSaveTargetProcess: vi.fn(),
    onPickCE: vi.fn(),
    onClearCEImport: vi.fn(),
    onRunSelfTest: vi.fn().mockResolvedValue({ ok: true, checks: [] }),
    onLaunchProtonChange: vi.fn(),
    onRunCELaunchSelfTest: vi.fn(),
    onRefreshRuntime: vi.fn(),
    onRefreshProcesses: vi.fn(),
    onRetryAttach: vi.fn(),
    onRepairSessionState: vi.fn(),
    onRepairOwnedLaunchState: vi.fn(),
    onClearStartup: vi.fn(),
    onRevokeConsent: vi.fn(),
    onLoadDiagnostics: vi.fn().mockResolvedValue(diagnostics),
    onCheckRemoval: vi.fn(),
    onRefreshAll: vi.fn(),
    onClose: vi.fn(),
    blockedTables: [],
    onUnblockTable: vi.fn(),
    onClearBlockedTables: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }) as any;

  it("says on Advanced what a fixed copy was made from and what it cost", async () => {
    // A copy CE Decky made carries no origin, because no provider served these
    // bytes, so the row that names where a table came from was absent for
    // exactly the tables whose provenance is least obvious from the name.
    const snapshot = status(true) as any;
    const source = { ...snapshot.tables[0], sha256: "c".repeat(64), filename: "Downloaded.CT" };
    snapshot.tables = [
      source,
      { ...snapshot.tables[0], derived_from: { sha256: source.sha256, transforms: ["remove-signature", "drop-unmatched-scans"], scans: ["aobHealth"], orphaned: ["Health"] } },
    ];
    render(<AdvancedModal {...blocklistProps({ status: snapshot, blockedTables: [], onRefreshBlockedTables: vi.fn().mockResolvedValue({ tables: [], reason: null }) })} />);

    const row = await screen.findByTestId("active-table-derived");
    expect(row.textContent).toMatch(/Fixed copy/);
    // One line: where it came from, what went, and what it cost.
    expect(row.textContent).toMatch(/from Downloaded\.CT · signature removed · code for 1 missing pattern removed · 1 cheat gone/);
    // The whole account is behind the press every row here has, not on the row.
    expect(row.textContent).not.toMatch(/no source vouched/);
    fireEvent.click(within(row).getByRole("button", { name: "?" }));
    const opened = screen.getByTestId("active-table-derived").textContent ?? "";
    expect(opened).toMatch(/aobHealth/);
    expect(opened).toMatch(/still on this device/);
    expect(opened).toMatch(/its own authorization/);
  });

  it("keeps the blocklist to one panel row and reaches every entry through Review", async () => {
    // Distinct leading hex per entry: the row identity is the digest prefix.
    const entry = (index: number) => ({
      sha256: `${index}`.padStart(4, "0") + "f".repeat(60),
      reason: "Cheat Engine ran it and it went straight back off.",
      filename: `Table${index}.CT`,
      app_id: 10,
      game_name: "Example",
      game_version: "1.2.3",
      // A day apart each, because a record that collected over weeks is what
      // the row above them describes and a single date says nothing about one.
      recorded_at: 1_700_000_000 - index * 86_400,
    });
    const all = Array.from({ length: 20 }, (_, index) => entry(index));
    const onRefreshBlockedTables = vi.fn()
      .mockResolvedValueOnce({ tables: all, reason: null })
      .mockResolvedValue({ tables: all.slice(1), reason: null });
    const onUnblockTable = vi.fn().mockResolvedValue(undefined);
    render(<AdvancedModal
      status={status(true) as any}
      games={[game]}
      selectedGame={game}
      appDetails={details}
      inspection={inspect as any}
      live
      targetProcess="game.exe"
      ceLaunch={launch as any}
      launchProtonToolId=""
      runtime={noRuntime() as any}
      selfTest={null}
      busy={false}
      onRefreshGames={vi.fn().mockResolvedValue([game])}
      onSaveTargetProcess={vi.fn()}
      onPickCE={vi.fn()}
      onClearCEImport={vi.fn()}
      onRunSelfTest={vi.fn().mockResolvedValue({ ok: true, checks: [] })}
      onLaunchProtonChange={vi.fn()}
      onRunCELaunchSelfTest={vi.fn()}
      onRefreshRuntime={vi.fn()}
      onRefreshProcesses={vi.fn()}
      onRetryAttach={vi.fn()}
      onRepairSessionState={vi.fn()}
      onRepairOwnedLaunchState={vi.fn()}
      onClearStartup={vi.fn()}
      onRevokeConsent={vi.fn()}
      onLoadDiagnostics={vi.fn().mockResolvedValue(diagnostics)}
      onCheckRemoval={vi.fn()}
      onRefreshAll={vi.fn()}
      onClose={vi.fn()}
      blockedTables={[]}
      onRefreshBlockedTables={onRefreshBlockedTables}
      onUnblockTable={onUnblockTable}
      onClearBlockedTables={vi.fn().mockResolvedValue(undefined)}
    />);

    // Loaded on mount, not from the snapshot the panel happened to hold.
    expect(await screen.findByText("20 tables marked")).toBeTruthy();
    // The record is a growing list nobody opens Advanced to read, so the panel
    // costs one row and everything below it stays reachable.
    expect(screen.queryAllByTestId(/^blocked-table-/)).toHaveLength(0);
    expect(screen.getByText("newest 2023-11-14")).toBeTruthy();
    // And a description, because this is the one row here whose list is on
    // another screen: what it says is what cannot be read off the entries from
    // here, which is how far the record spreads and how far back it goes.
    expect(screen.getByTestId("blocked-tables").textContent).toMatch(/Example · since 2023-10-26/);
    // Advanced's own last section must not have been pushed off by the record.
    expect(screen.getByText("Plugin data on disk")).toBeTruthy();

    // What the record does is refuse something about exact bytes until it is
    // cleared. It does not take a table off this device or out of search, it is
    // not all one cause, and clearing one is not an amnesty on everything known
    // about those bytes: a success an entry invalidated stays invalidated until
    // a cheat proves the table again.
    //
    // Read with the row opened. A record that holds entries describes itself
    // through them, so the row above them says how many and how recent and
    // keeps its prose one press away: six lines of it above three entries was
    // a screen explaining itself instead of showing what it holds.
    expect(screen.getByTestId("blocked-tables").textContent).not.toMatch(/ran and did not work/);
    fireEvent.click(within(screen.getByTestId("blocked-tables")).getByRole("button", { name: "?" }));
    const record = screen.getByTestId("blocked-tables").textContent ?? "";
    expect(record).not.toMatch(/Search will not offer|stops offering|search cannot offer/);
    expect(record).not.toMatch(/nothing else about it is remembered/);
    expect(record).toMatch(/until it is cleared/);
    // Nor is every entry about exact bytes or about a table that failed: a row
    // whose file a source no longer has is keyed by the row, because nothing
    // was ever downloaded for it.
    expect(record).not.toMatch(/[Ee]ach entry refuses something about those exact bytes/);
    expect(record).toMatch(/provider row whose file the source no longer has/);
    expect(record).toMatch(/never refuses a copy already on this device/);
    // Four causes are stored, and every explanatory state names the same four.
    // The locked archive is the one that used to go missing before the first
    // entry of that kind existed.
    const causes = [/ran and did not work/, /not a usable table/, /archive nothing here can open/, /source no longer has/];
    for (const cause of causes) expect(record).toMatch(cause);

    fireEvent.click(within(screen.getByTestId("blocked-tables")).getByRole("button", { name: "Review" }));
    expect(screen.getAllByTestId(/^blocked-table-/)).toHaveLength(20);
    // The recorded reason is a whole sentence and it is the point of the row,
    // so it reveals itself while the ring is on that row rather than ending in
    // an ellipsis nothing can finish. The same reveal the pinned cheats use.
    const firstEntry = screen.getAllByTestId(/^blocked-table-/)[0];
    expect(firstEntry.className).toContain("ce-decky-focusscroll");
    // Both lines, the name and the reason: each is longer than the window on
    // its own and neither can be finished from an ellipsis.
    expect(firstEntry.querySelectorAll(".ce-decky-marquee").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(/game 1\.2\.3/).length).toBeGreaterThan(0);

    fireEvent.click(within(screen.getByTestId("blocked-table-0000ffffffff")).getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(onUnblockTable).toHaveBeenCalledWith("0000" + "f".repeat(60)));
    // Cleared entries leave this screen without it being reopened.
    await waitFor(() => expect(screen.getByText("19 tables marked")).toBeTruthy());

    // Back returns to the panel, not to a closed Advanced.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText("Advanced / Diagnostics")).toBeTruthy();
    expect(screen.queryAllByTestId(/^blocked-table-/)).toHaveLength(0);
  });

  it("says the same four things about the record before anything is in it", async () => {
    // An empty screen and a populated one describe one list. The locked archive
    // is stored apart from bytes that are not a table, so a record with no
    // entries yet that named three causes was describing a different list from
    // the one the next entry would join.
    render(<AdvancedModal
      status={status(true) as any}
      games={[game]}
      selectedGame={game}
      appDetails={details}
      inspection={inspect as any}
      live
      targetProcess="game.exe"
      ceLaunch={launch as any}
      onCheckRemoval={vi.fn()}
      onRefreshAll={vi.fn()}
      onClose={vi.fn()}
      blockedTables={[]}
      onRefreshBlockedTables={vi.fn().mockResolvedValue({ tables: [], reason: null })}
      onUnblockTable={vi.fn()}
      onClearBlockedTables={vi.fn()}
    />);
    await waitFor(() => expect(screen.getByText("No tables marked")).toBeTruthy());
    // An empty record has no entries to describe it, so the row still says so
    // in its own line. The four causes are one press away, in the same place
    // they are for a record that holds something.
    expect(screen.getByTestId("blocked-tables").textContent).toMatch(/Nothing is recorded here yet/);
    fireEvent.click(within(screen.getByTestId("blocked-tables")).getByRole("button", { name: "?" }));
    const record = screen.getByTestId("blocked-tables").textContent ?? "";
    for (const cause of [/ran and did not work/, /not a usable table/, /archive nothing here can open/, /source no longer has/]) {
      expect(record).toMatch(cause);
    }
  });

  it("pages a blocklist longer than one screen instead of stranding its older entries", async () => {
    // The panel used to cap the list at twelve rows, which left every entry
    // past the cap clearable only by emptying the whole record.
    const entry = (index: number) => ({
      sha256: `${index}`.padStart(4, "0") + "f".repeat(60),
      reason: "Cheat Engine ran it and it went straight back off.",
      filename: `Table${index}.CT`,
      app_id: 10,
      game_name: "Example",
      game_version: "1.2.3",
      recorded_at: 1_700_000_000,
    });
    const all = Array.from({ length: 60 }, (_, index) => entry(index));
    render(<AdvancedModal
      {...blocklistProps({
        onRefreshBlockedTables: vi.fn().mockResolvedValue({ tables: all, reason: null }),
        onUnblockTable: vi.fn().mockResolvedValue(undefined),
      })}
    />);

    expect(await screen.findByText("60 tables marked")).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("blocked-tables")).getByRole("button", { name: "Review" }));
    expect(screen.getAllByTestId(/^blocked-table-/)).toHaveLength(25);

    fireEvent.click(within(screen.getByTestId("blocked-tables-more")).getByRole("button", { name: "Show 25 more" }));
    expect(screen.getAllByTestId(/^blocked-table-/)).toHaveLength(50);

    // The last page names the exact remainder rather than a full page.
    fireEvent.click(within(screen.getByTestId("blocked-tables-more")).getByRole("button", { name: "Show 10 more" }));
    expect(screen.getAllByTestId(/^blocked-table-/)).toHaveLength(60);
    expect(screen.queryByTestId("blocked-tables-more")).toBeNull();
    // Including the oldest, which the capped panel could never clear on its own.
    expect(within(screen.getByTestId("blocked-table-0059ffffffff")).getByRole("button", { name: "Clear" })).toBeTruthy();
  });

  it("puts the ring back on the press that opened a sub-screen", async () => {
    // Each of these screens replaces the panel rather than sitting over it, so
    // returning rebuilds every row behind it. Without this the ring reopens at
    // the top of a diagnostics screen the reader had scrolled well past.
    render(<AdvancedModal
      {...blocklistProps({
        onRefreshBlockedTables: vi.fn().mockResolvedValue({
          tables: [{
            sha256: "a".repeat(64),
            reason: "Cheat Engine ran it and it went straight back off.",
            filename: "Table.CT",
            app_id: 10,
            game_name: "Example",
            game_version: "1.2.3",
            recorded_at: 1_700_000_000,
          }],
          reason: null,
        }),
      })}
    />);

    // Waiting for the control, not for the row around it. The summary row is
    // rendered from the first paint and carries only its help press until the
    // record has been read, so a wait for the row is a wait for nothing: on a
    // machine slower than this one the read landed after the press was looked
    // for, which is how this passed here and failed in CI.
    fireEvent.click(await within(await screen.findByTestId("blocked-tables")).findByRole("button", { name: "Review" }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));

    const review = within(screen.getByTestId("blocked-tables")).getByRole("button", { name: "Review" });
    expect(document.activeElement).toBe(review);
  });

  it.each(["single", "partial_all"])("re-reads detached Advanced after an uncertain clear (%s)", async (mode) => {
    const first = { key: "a".repeat(64), sha256: "a".repeat(64), filename: "First.CT", reason: "failed", recorded_at: 1 };
    const second = { ...first, key: "b".repeat(64), sha256: "b".repeat(64), filename: "Second.CT" };
    let entries = mode === "single" ? [first] : [first, second];
    const clear = async () => {
      entries = mode === "single" ? [] : [second];
      throw new Error("clear receipt lost");
    };
    render(<AdvancedModal {...blocklistProps({
      onRefreshBlockedTables: async () => ({ tables: entries, reason: null }),
      onUnblockTable: clear, onClearBlockedTables: clear,
    })} />);
    fireEvent.click(await within(await screen.findByTestId("blocked-tables")).findByRole("button", { name: "Review" }));
    fireEvent.click(screen.getByRole("button", { name: mode === "single" ? "Clear" : "Clear all", exact: true }));
    await waitFor(() => expect(screen.queryByTestId(`blocked-table-${first.sha256.slice(0, 12)}`)).toBeNull());
    if (mode === "partial_all") expect(screen.getByTestId(`blocked-table-${second.sha256.slice(0, 12)}`)).toBeTruthy();
  });

  it("says a blocked-table record that cannot be read is not an empty one", async () => {
    // Empty because it could not be read is not empty, and the difference is
    // whether a table already known not to work is about to be offered again.
    // The panel keeps saying so while collapsed: a failure state that only
    // appears once a screen is opened is one nobody opens the screen to find.
    render(<AdvancedModal
      {...blocklistProps({
        onRefreshBlockedTables: vi.fn().mockResolvedValue({ tables: [], reason: "blocked-table state has an unsupported or corrupt schema" }),
      })}
    />);

    expect(await screen.findByText("Record cannot be read")).toBeTruthy();
    expect(screen.getByText(/Nothing is being refused while this cannot be read/)).toBeTruthy();
    // And the one action that replaces it stays reachable, on the screen that
    // owns every other way of changing this record.
    fireEvent.click(within(screen.getByTestId("blocked-tables")).getByRole("button", { name: "Review" }));
    expect(screen.getByRole("button", { name: "Clear all" })).toBeTruthy();
  });

  it("says the restore capability is still settling instead of showing nothing", async () => {
    // `no-window` and `symbols-unresolved` become `ready` on their own, and
    // while they hold, the bridge publishes no `minimized_query` at all. Keying
    // this row on that field hid exactly the two states whose whole purpose is
    // to explain a wait, and left a game that had gone dark unaccounted for.
    const runtime = liveRuntime() as any;
    runtime.status.restore_capability = "symbols-unresolved";
    runtime.status.restore_error = "getAddress IsIconic: unresolved";
    render(<AdvancedModal {...blocklistProps({ runtime })} />);

    const row = await screen.findByTestId("minimized-query-unavailable");
    expect(within(row).getByText("Still working out whether the game can be brought back")).toBeTruthy();
    expect(within(row).getByText(/settles by itself/)).toBeTruthy();
  });

  it("says nothing about the restore capability once it is ready", async () => {
    const runtime = liveRuntime() as any;
    runtime.status.restore_capability = "ready";
    runtime.status.minimized_query = "IsIconic";
    render(<AdvancedModal {...blocklistProps({ runtime })} />);

    await screen.findByTestId("blocked-tables");
    expect(screen.queryByTestId("minimized-query-unavailable")).toBeNull();
  });

  it("keeps the durable edit when re-reading the record afterwards fails", async () => {
    // The clear is committed before this refresh runs. A refresh that fails
    // must not take the press down with it as an unhandled rejection, and the
    // screen has to say that what it is showing may be stale rather than
    // silently showing the old entry as if nothing happened.
    const entry = {
      sha256: "a".repeat(64),
      reason: "Cheat Engine ran it and it went straight back off.",
      filename: "Table.CT",
      app_id: 10,
      game_name: "Example",
      game_version: "1.2.3",
      recorded_at: 1_700_000_000,
    };
    const onRefreshBlockedTables = vi.fn()
      .mockResolvedValueOnce({ tables: [entry], reason: null })
      .mockRejectedValue(new Error("state file vanished"));
    const onUnblockTable = vi.fn().mockResolvedValue(undefined);
    render(<AdvancedModal
      {...blocklistProps({ onRefreshBlockedTables, onUnblockTable })}
    />);

    expect(await screen.findByText("1 table marked")).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("blocked-tables")).getByRole("button", { name: "Review" }));
    fireEvent.click(within(screen.getByTestId(`blocked-table-${entry.sha256.slice(0, 12)}`)).getByRole("button", { name: "Clear" }));

    await waitFor(() => expect(onUnblockTable).toHaveBeenCalledWith(entry.sha256));
    expect(await screen.findByText(/could not be re-read just now/)).toBeTruthy();
  });

  it("shows the newest re-read of the record rather than whichever lands last", async () => {
    // Two quick edits start two reads. The older one resolving last used to
    // repaint entries the newer one had already seen cleared.
    const entry = (index: number) => ({
      sha256: `${index}`.padStart(4, "0") + "f".repeat(60),
      reason: "Cheat Engine ran it and it went straight back off.",
      filename: `Table${index}.CT`,
      app_id: 10,
      game_name: "Example",
      game_version: "1.2.3",
      recorded_at: 1_700_000_000,
    });
    const both = [entry(0), entry(1)];
    let releaseSlow: (() => void) | null = null;
    const slow = new Promise<{ tables: any[]; reason: null }>((resolve) => {
      releaseSlow = () => resolve({ tables: both, reason: null });
    });
    const onRefreshBlockedTables = vi.fn()
      .mockResolvedValueOnce({ tables: both, reason: null })
      .mockReturnValueOnce(slow)
      .mockResolvedValue({ tables: [], reason: null });
    const onUnblockTable = vi.fn().mockResolvedValue(undefined);
    render(<AdvancedModal
      {...blocklistProps({ onRefreshBlockedTables, onUnblockTable })}
    />);

    expect(await screen.findByText("2 tables marked")).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("blocked-tables")).getByRole("button", { name: "Review" }));
    fireEvent.click(within(screen.getByTestId("blocked-table-0000ffffffff")).getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(onRefreshBlockedTables).toHaveBeenCalledTimes(2));
    fireEvent.click(within(screen.getByTestId("blocked-table-0001ffffffff")).getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(onRefreshBlockedTables).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryAllByTestId(/^blocked-table-/)).toHaveLength(0));

    // The stale read lands now, and changes nothing.
    releaseSlow?.();
    await slow;
    await waitFor(() => expect(screen.queryAllByTestId(/^blocked-table-/)).toHaveLength(0));
  });

  it("offers no blocklist screen when nothing has ever been marked", async () => {
    // An empty, readable record has nothing to manage, so the row states that
    // and stops there rather than leading to an empty screen.
    render(<AdvancedModal
      {...blocklistProps({ onRefreshBlockedTables: vi.fn().mockResolvedValue({ tables: [], reason: null }) })}
    />);

    expect(await screen.findByText("No tables marked")).toBeTruthy();
    expect(within(screen.getByTestId("blocked-tables")).queryByRole("button", { name: "Review" })).toBeNull();
  });

  const sourcesSnapshot = (overrides: Record<string, unknown> = {}) => ({
    schema: 1,
    sources: [
      {
        provider: "fearless", provider_display_name: "FearLess Cheat Engine", priority: 100,
        discovery: "search", linked_target: true, enabled: true, state: "ready",
        counters: {
          searches: 4, results: 12, downloads_succeeded: 2, downloads_failed: 0,
          bytes_downloaded: 4096, errors: 0, parse_degraded: 0, parse_failed: 0,
        },
        last_error: null, last_http_status: 200, last_latency_ms: 300,
        last_throttle_wait_s: null, cooldown_seconds: 0,
      },
      {
        provider: "github", provider_display_name: "GitHub", priority: 80,
        discovery: "search", linked_target: true, enabled: true, state: "error",
        counters: {
          searches: 6, results: 0, downloads_succeeded: 0, downloads_failed: 1,
          bytes_downloaded: 0, errors: 6, parse_degraded: 0, parse_failed: 2,
        },
        last_error: "GitHub returned HTTP 500", last_http_status: 500, last_latency_ms: 90,
        last_throttle_wait_s: null, cooldown_seconds: 0,
      },
    ],
    enabled_count: 2,
    total: 2,
    updated_at: null,
    selection_reason: null,
    diagnostics_reason: null,
    ...overrides,
  });

  it("shows what each table source has done and switches one off from its own screen", async () => {
    // The evidence is the reason the switch is worth offering: a source is
    // turned off after it has been seen failing, and the counters are the only
    // thing on the device that can say which one that is.
    const onSetProviderEnabled = vi.fn().mockResolvedValue(sourcesSnapshot({
      sources: [
        { ...sourcesSnapshot().sources[0] },
        { ...sourcesSnapshot().sources[1], enabled: false },
      ],
      enabled_count: 1,
    }));
    render(<AdvancedModal
      {...blocklistProps({
        onLoadProviderSources: vi.fn().mockResolvedValue(sourcesSnapshot()),
        onSetProviderEnabled,
      })}
    />);

    const panelRow = await screen.findByTestId("provider-sources");
    // Waited for, not assumed: the row renders as soon as this screen has a
    // way to read the sources, and what it says arrives with the answer.
    expect(await within(panelRow).findByText("2 of 2 sources on")).toBeTruthy();
    expect(within(panelRow).getByText(/10 searches · 12 results · 2 downloaded · 6 errors/)).toBeTruthy();

    fireEvent.click(within(panelRow).getByRole("button", { name: "Choose" }));
    const githubRow = await screen.findByTestId("provider-source-github");
    expect(within(githubRow).getByText(/6 searches · 0 results/)).toBeTruthy();
    expect(within(githubRow).getByText(/2 unreadable page\(s\)/)).toBeTruthy();
    expect(within(githubRow).getByText("Last attempt failed")).toBeTruthy();

    fireEvent.click(within(githubRow).getByRole("button", { name: "Switch off" }));
    await waitFor(() => expect(onSetProviderEnabled).toHaveBeenCalledWith("github", false));
    // Repainted from the answer the write returned, without a second read.
    await waitFor(() => expect(
      within(screen.getByTestId("provider-source-github")).getByRole("button", { name: "Switch on" }),
    ).toBeTruthy());
    expect(within(screen.getByTestId("provider-sources-summary")).getByText("1 of 2 sources on")).toBeTruthy();
  });

  it("keeps source selection open while a switch is being saved", async () => {
    let finish!: (value: unknown) => void;
    const onSetProviderEnabled = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    render(<AdvancedModal {...blocklistProps({
      onLoadProviderSources: vi.fn().mockResolvedValue(sourcesSnapshot()), onSetProviderEnabled,
    })} />);
    const row = await screen.findByTestId("provider-sources");
    await within(row).findByText("2 of 2 sources on");
    fireEvent.click(within(row).getByRole("button", { name: "Choose" }));
    const source = await screen.findByTestId("provider-source-github");
    fireEvent.click(within(source).getByRole("button", { name: "Switch off" }));
    fireEvent.click(screen.getByRole("button", { name: "Controller Back" }));
    expect(screen.getByTestId("provider-source-github")).toBeTruthy();
    await act(async () => { finish(sourcesSnapshot()); });
  });

  function renderSource(fields: Record<string, unknown>) {
    render(<AdvancedModal
      {...blocklistProps({
        onLoadProviderSources: vi.fn().mockResolvedValue(sourcesSnapshot({
          sources: [{
            provider: "vgtimes", provider_display_name: "VGTimes", priority: 70,
            discovery: "search", linked_target: false, enabled: true, state: "ready",
            counters: {
              searches: 20, results: 19, downloads_succeeded: 2, downloads_failed: 0, bytes_downloaded: 10,
              downloads_throttled: 0, errors: 3, linked_reads: 0, parse_degraded: 0, parse_failed: 0,
            },
            last_http_status: 200, last_latency_ms: 40, last_throttle_wait_s: null, cooldown_seconds: 0,
            ...fields,
          }],
          enabled_count: 1, total: 1,
        })),
      })}
    />);
  }

  async function openSourceHelp() {
    fireEvent.click(within(await screen.findByTestId("provider-sources")).getByRole("button", { name: "Choose" }));
    const row = await screen.findByTestId("provider-source-vgtimes");
    expect(within(row).getByText("Working")).toBeTruthy();
    const press = within(row).getByRole("button", { name: "?" });
    fireEvent.click(press);
    return { row, press };
  }

  it("says behind a working source's ? what each of its errors was, one line each", async () => {
    renderSource({
      last_error: null,
      recent_errors: [
        { at: Date.now() / 1000 - 3 * 3600, kind: "download", http_status: null, error: "the download stopped" },
        { at: Date.now() / 1000 - 2 * 86400 - 60, kind: "search", http_status: 503, error: "listing unavailable" },
      ],
    });
    await openSourceHelp();
    const lines = [...screen.getByTestId("provider-source-help-vgtimes").querySelectorAll("[data-scroll-panel] > div > div")]
      .map((line) => line.textContent);
    expect(lines).toEqual([
      "Searched for every game. Switching it off stops that; nothing else points at this source.",
      "3 errors counted; Working means its last search or download succeeded.",
      "3 hours ago, a download: The download stopped.",
      "2 days ago, a search, HTTP 503: Listing unavailable.",
      "Reasons are kept for the last 5 only, and not for errors counted before this version, so 1 has none.",
      "Last HTTP status 200.",
    ]);
  });

  it("puts a long error history in Steam's scroll panel, and closing it keeps the press", async () => {
    // Five reasons of the length the store keeps run past the bottom of an
    // 800 pixel screen in a field Steam cannot put focus on. Whether the box
    // takes a stop is measured, and `scrollableHelp.test.tsx` proves that.
    const reason = (index: number) => `failure ${index} ${"while reading the listing page ".repeat(12)}`.slice(0, 400);
    const recent = Array.from({ length: 5 }, (_, index) => ({
      at: Date.now() / 1000 - (index + 1) * 3600, kind: "search", http_status: 503, error: reason(index),
    }));
    renderSource({ last_error: null, recent_errors: recent });
    const { row, press } = await openSourceHelp();
    const box = screen.getByTestId("provider-source-help-vgtimes");
    const panel = box.querySelector("[data-scroll-panel]") as HTMLElement;
    expect(panel).not.toBeNull();
    for (let index = 0; index < 5; index += 1) expect(panel.textContent).toContain(`Failure ${index} while reading`);
    fireEvent.click(within(row).getByRole("button", { name: "\u00d7" }));
    expect(screen.queryByTestId("provider-source-help-vgtimes")).toBeNull();
    expect(within(row).getByRole("button", { name: "?" })).toBe(press);
  });

  it("keeps one paragraph behind ? for a backend that keeps no reasons", async () => {
    renderSource({ last_error: "listing unavailable" });
    const { row } = await openSourceHelp();
    expect(screen.queryByTestId("provider-source-help-vgtimes")).toBeNull();
    expect(row.textContent).toContain("nothing else points at this source. Last error: listing unavailable Last HTTP status 200.");
  });

  it("says a source that has never been asked has not been searched rather than showing zeroes", async () => {
    render(<AdvancedModal
      {...blocklistProps({
        onLoadProviderSources: vi.fn().mockResolvedValue(sourcesSnapshot({
          sources: [{
            provider: "vgtimes", provider_display_name: "VGTimes", priority: 70,
            discovery: "search", linked_target: false, enabled: true, state: null, counters: null,
            last_error: null, last_http_status: null, last_latency_ms: null,
            last_throttle_wait_s: null, cooldown_seconds: 0,
          }],
          enabled_count: 1, total: 1,
        })),
      })}
    />);

    fireEvent.click(within(await screen.findByTestId("provider-sources")).getByRole("button", { name: "Choose" }));
    const row = await screen.findByTestId("provider-source-vgtimes");
    expect(within(row).getByText("Not searched yet")).toBeTruthy();
  });

  it("names the dead end when every source is switched off, and offers the one way out", async () => {
    const onResetProviderSources = vi.fn().mockResolvedValue(sourcesSnapshot());
    render(<AdvancedModal
      {...blocklistProps({
        onLoadProviderSources: vi.fn().mockResolvedValue(sourcesSnapshot({
          sources: sourcesSnapshot().sources.map((source: any) => ({ ...source, enabled: false })),
          enabled_count: 0,
        })),
        onResetProviderSources,
      })}
    />);

    const panelRow = await screen.findByTestId("provider-sources");
    expect(await within(panelRow).findByText("all off")).toBeTruthy();
    fireEvent.click(within(panelRow).getByRole("button", { name: "Choose" }));
    const summary = await screen.findByTestId("provider-sources-summary");
    expect(within(summary).getByText(/a table search cannot find anything/)).toBeTruthy();
    fireEvent.click(within(summary).getByRole("button", { name: "Switch all on" }));
    await waitFor(() => expect(onResetProviderSources).toHaveBeenCalled());
    await waitFor(() => expect(
      within(screen.getByTestId("provider-sources-summary")).getByText("2 of 2 sources on"),
    ).toBeTruthy());
  });

  it("says the source choice could not be read, and that every source is being searched meanwhile", async () => {
    render(<AdvancedModal
      {...blocklistProps({
        onLoadProviderSources: vi.fn().mockResolvedValue(sourcesSnapshot({
          selection_reason: "provider source selection has an unsupported or corrupt schema",
        })),
        onResetProviderSources: vi.fn(),
      })}
    />);

    const panelRow = await screen.findByTestId("provider-sources");
    expect(await within(panelRow).findByText(/Every source is being searched while this cannot be read/)).toBeTruthy();
  });

  it("does not invent zero counters when the record of what sources did is unreadable", async () => {
    // Zeroes state as fact that nothing has happened, which is a different and
    // much stronger claim than "this could not be read".
    const onResetProviderDiagnostics = vi.fn().mockResolvedValue(sourcesSnapshot());
    render(<AdvancedModal
      {...blocklistProps({
        onLoadProviderSources: vi.fn().mockResolvedValue(sourcesSnapshot({
          sources: sourcesSnapshot().sources.map((source: any) => ({ ...source, state: null, counters: null })),
          diagnostics_reason: "provider diagnostics state has an unsupported or corrupt schema",
        })),
        onResetProviderDiagnostics,
      })}
    />);

    const panelRow = await screen.findByTestId("provider-sources");
    // The positive assertion first, because it is what says the answer has
    // arrived: an absence checked before that passes for the wrong reason.
    expect(await within(panelRow).findByText(/What each source has done cannot be read/)).toBeTruthy();
    expect(within(panelRow).queryByText(/0 searches/)).toBeNull();

    fireEvent.click(within(panelRow).getByRole("button", { name: "Choose" }));
    const notice = await screen.findByTestId("provider-sources-diagnostics-error");
    // Ordinary use does not repair it, so the row must not say that it does.
    expect(within(notice).getByText(/Searching will not repair it/)).toBeTruthy();
    expect(within(screen.getByTestId("provider-source-github")).getByText("Counts unavailable")).toBeTruthy();

    fireEvent.click(within(notice).getByRole("button", { name: "Reset counts" }));
    await waitFor(() => expect(onResetProviderDiagnostics).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId("provider-sources-diagnostics-error")).toBeNull());
  });

  it("offers only the repair that works while the source choice cannot be read", async () => {
    // Each individual switch writes by reading the same corrupt record first,
    // so leaving them enabled offered controls guaranteed to fail - and their
    // generic error would have replaced the explanation of the corruption.
    render(<AdvancedModal
      {...blocklistProps({
        onLoadProviderSources: vi.fn().mockResolvedValue(sourcesSnapshot({
          selection_reason: "provider source selection has an unsupported or corrupt schema",
        })),
        onSetProviderEnabled: vi.fn(),
        onResetProviderSources: vi.fn().mockResolvedValue(sourcesSnapshot()),
      })}
    />);

    fireEvent.click(within(await screen.findByTestId("provider-sources")).getByRole("button", { name: "Choose" }));
    const row = await screen.findByTestId("provider-source-github");
    expect((within(row).getByRole("button", { name: "Switch off" }) as HTMLButtonElement).disabled).toBe(true);
    const summary = screen.getByTestId("provider-sources-summary");
    expect((within(summary).getByRole("button", { name: "Switch all on" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says which sources another source's page can name, and which it cannot", async () => {
    render(<AdvancedModal
      {...blocklistProps({
        onLoadProviderSources: vi.fn().mockResolvedValue(sourcesSnapshot({
          sources: [
            { ...sourcesSnapshot().sources[1] },
            {
              provider: "vgtimes", provider_display_name: "VGTimes", priority: 70,
              discovery: "search", linked_target: false, enabled: true, state: "ready",
              counters: {
                searches: 1, results: 0, downloads_succeeded: 0, downloads_failed: 0,
                bytes_downloaded: 0, errors: 0, linked_reads: 0, parse_degraded: 0, parse_failed: 0,
              },
              last_error: null, last_http_status: 200, last_latency_ms: 50,
              last_throttle_wait_s: null, cooldown_seconds: 0,
            },
          ],
        })),
      })}
    />);

    fireEvent.click(within(await screen.findByTestId("provider-sources")).getByRole("button", { name: "Choose" }));
    fireEvent.click(within(await screen.findByTestId("provider-source-github")).getByRole("button", { name: "?" }));
    expect(await screen.findByText(/also read when another source's page names an exact page on it/)).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("provider-source-vgtimes")).getByRole("button", { name: "?" }));
    expect(await screen.findByText(/nothing else points at this source/)).toBeTruthy();
  });

  it("names rows a source served through another source's page", async () => {
    render(<AdvancedModal
      {...blocklistProps({
        onLoadProviderSources: vi.fn().mockResolvedValue(sourcesSnapshot({
          sources: [{
            ...sourcesSnapshot().sources[1],
            counters: { ...sourcesSnapshot().sources[1].counters, searches: 0, results: 2, linked_reads: 1 },
          }],
        })),
      })}
    />);

    fireEvent.click(within(await screen.findByTestId("provider-sources")).getByRole("button", { name: "Choose" }));
    const row = await screen.findByTestId("provider-source-github");
    expect(within(row).getByText(/0 searches · 2 results · 1 through another source/)).toBeTruthy();
  });

  it("keeps legacy startup actions, CE de-registration and removal readiness reachable from Advanced", async () => {
    const legacy = status(true);
    legacy.profiles[0].startup = [{ record_id: 7, active: true, value: null }] as any;
    const onClearStartup = vi.fn().mockResolvedValue(0);
    const forgotten = status(true);
    forgotten.ce = { configured: false, valid: false, executable: null, sha256: null, reason: "not installed" };
    const onClearCEImport = vi.fn().mockResolvedValue({
      status: forgotten,
      ceLaunch: null,
      runtime: noRuntime(),
      appDetails: details,
      inspection: inspect,
      targetProcess: "game.exe",
    });
    const onCheckRemoval = vi.fn().mockResolvedValue({
      directories: [
        { key: "tables", label: "Tables", path: "/home/deck/.cheat-engine-decky/tables", purpose: "Every .CT you downloaded.", exists: true, file_count: 3, total_bytes: 2048, truncated: false, error: null },
        { key: "cache", label: "Provider cache", path: "/home/deck/.cheat-engine-decky/cache", purpose: "Search indexes.", exists: false, file_count: 0, total_bytes: 0, truncated: false, error: null },
      ],
      profiles_total: 2, owned_profiles: [], owned_steam_apps: 0, owned_shortcuts: 0,
      current_session_app_ids: [], session_errors: [], session_corrupt_entries: 0,
      profile_state_error: null, session_inventory_error: null, blockers: [],
      can_delete_managed_data: true, requires_frontend_restore: false,
      managed_root: "/home/deck/.cheat-engine-decky", requires_target_validation: true,
    });

    render(<AdvancedModal
      status={legacy as any}
      games={[game]}
      selectedGame={game}
      appDetails={details}
      inspection={inspect as any}
      live
      targetProcess="game.exe"
      ceLaunch={launch as any}
      launchProtonToolId=""
      runtime={noRuntime() as any}
      selfTest={null}
      busy={false}
      onRefreshGames={vi.fn().mockResolvedValue([game])}
      onSaveTargetProcess={vi.fn()}
      onPickCE={vi.fn()}
      onClearCEImport={onClearCEImport}
      onRunSelfTest={vi.fn().mockResolvedValue({ ok: true, checks: [] })}
      onLaunchProtonChange={vi.fn()}
      onRunCELaunchSelfTest={vi.fn()}
      onRefreshRuntime={vi.fn()}
      onRefreshProcesses={vi.fn()}
      onRetryAttach={vi.fn()}
      onRepairSessionState={vi.fn()}
      onRepairOwnedLaunchState={vi.fn()}
      onClearStartup={onClearStartup}
      onRevokeConsent={vi.fn()}
      onLoadDiagnostics={vi.fn().mockResolvedValue(diagnostics)}
      onCheckRemoval={onCheckRemoval}
      onRefreshAll={vi.fn()}
      onClose={vi.fn()}
    />);

    // A: legacy startup actions still run on every prepared session, so they must be
    // both visible and removable.
    expect(screen.getByText("1 run every time this exact table prepares a session")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(onClearStartup).toHaveBeenCalledTimes(1));
    // With none left the row goes away entirely rather than reporting a zero.
    await waitFor(() => expect(screen.queryByText("Legacy startup actions")).toBeNull());
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();

    // D: a controller-only user must be able to undo a manual CE registration.
    fireEvent.click(screen.getByRole("button", { name: "Forget" }));
    await waitFor(() => expect(onClearCEImport).toHaveBeenCalledTimes(1));
    expect((await screen.findAllByText("not installed")).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Forget" })).toBeNull();
    expect((screen.getByRole("button", { name: "Verify" }) as HTMLButtonElement).disabled).toBe(true);

    // Check opens the report itself: the question a user has here is what is on
    // disk, not only whether deletion is currently allowed.
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    expect(await screen.findByText("Safe to remove")).toBeTruthy();
    // The verdict and its reasons are one header; each directory carries its own
    // size on the right, beside its explanation.
    expect(screen.getByTestId("removal-summary").textContent).toContain("3 file(s) · 2.0 KiB · 2 profile(s)");
    expect(screen.getByTestId("removal-directory-tables").textContent).toContain("3 · 2.0 KiB");
    expect(screen.getByTestId("removal-directory-cache").textContent).toContain("empty");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("button", { name: "Check" })).toBeTruthy();
    expect(document.body.textContent).toContain("/home/deck/.cheat-engine-decky");
  });

  it("disables Advanced process mutations when a connected bridge belongs to mismatched exact runtime identity", async () => {
    const mismatched = liveRuntime();
    mismatched.status.descriptor_sha256 = "f".repeat(64);
    render(<AdvancedModal
      status={status(true)}
      games={[game]}
      selectedGame={game}
      appDetails={details}
      inspection={inspect}
      targetProcess="game.exe"
      ceLaunch={launch as any}
      launchProtonToolId=""
      runtime={mismatched as any}
      selfTest={null}
      busy={false}
      onRefreshGames={vi.fn().mockResolvedValue([game])}
      onSaveTargetProcess={vi.fn()}
      onPickCE={vi.fn()}
      onClearCEImport={vi.fn()}
      onRunSelfTest={vi.fn().mockResolvedValue({ ok: true, checks: [] })}
      onLaunchProtonChange={vi.fn()}
      onRunCELaunchSelfTest={vi.fn()}
      onRefreshRuntime={vi.fn().mockResolvedValue(mismatched)}
      onRefreshProcesses={vi.fn().mockResolvedValue(mismatched)}
      onRetryAttach={vi.fn().mockResolvedValue(mismatched)}
      onRepairSessionState={vi.fn()}
      onRepairOwnedLaunchState={vi.fn()}
      onClearStartup={vi.fn().mockResolvedValue(0)}
      onRevokeConsent={vi.fn()}
      onLoadDiagnostics={vi.fn().mockResolvedValue(diagnostics)}
      onCheckRemoval={vi.fn()}
      onRefreshAll={vi.fn().mockResolvedValue({ status: status(true), ceLaunch: launch, runtime: mismatched, appDetails: details, inspection: inspect, targetProcess: "game.exe" })}
      onClose={vi.fn()}
    />);

    expect(screen.getByText("Stale / mismatched session")).toBeTruthy();
    // Retry attach needs an exact PID, which only a healthy session can supply.
    // Processes stays pressable, because a stale session is one of the states
    // whose whole recovery is choosing a different target.
    expect((screen.getByRole("button", { name: "Processes" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Retry attach" }) as HTMLButtonElement).disabled).toBe(true);
  });


  it("says once, at Review, that the table switches most of itself on", async () => {
    // The author's preset is not the user's choice, and a reader deciding
    // whether to use this table is entitled to know it turns 22 of its 24
    // cheats on by itself. One block, one sentence, and nothing on any other
    // screen.
    const flag = (id: number, declared: string | null, safe = true) => ({
      id, description: `Flag ${id}`, path: ["Enable", `Flag ${id}`], structure: ["Enable", `Flag ${id}`], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: declared, switch_off_is_safe: safe,
    });
    const { unmount } = render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, controls: [flag(1, "1"), flag(2, "1"), flag(3, "0")] } as any}
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);
    const block = await screen.findByTestId("review-findings");
    expect(block.textContent).toContain("Of this table's 3 on/off cheats, 2 are switched on by the table itself");
    expect(block.textContent).toContain("only the ones you choose");
    unmount();
    // One default CE Decky may not write off stays running whenever its script
    // does, so the same screen may not promise the reader only their choices.
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, controls: [flag(1, "1"), flag(2, "1", false), flag(3, "0")] } as any}
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);
    const unsafe = await screen.findByTestId("review-findings");
    expect(unsafe.textContent).toContain("1 of them stays on whenever another cheat from the same script is on");
    expect(unsafe.textContent).not.toContain("only the ones you choose");
  });

  it("says at Review that a signed table is one this Cheat Engine refuses", async () => {
    // The fact that removes a launch from the user's path: they learn it here
    // rather than by starting a game and watching nothing happen. A statement
    // about 16 measured tables, not a prediction about this one, and it refuses
    // nothing: the table is still importable and still consentable.
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, has_signature: true } as any}
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);
    const block = await screen.findByTestId("review-findings");
    expect(block.textContent).toContain("This table is signed");
    expect(block.textContent).toContain("Cheat Engine does not open signed tables here");
    // What it will look like, which is the part that costs a user a game launch.
    expect(block.textContent).toContain("look like nothing happened");
    // Not a count of what this project measured: that belongs in the notes.
    expect(block.textContent).not.toContain("16");
    // Still usable: this screen states a fact, it does not take the press away.
    expect(screen.getByRole("button", { name: "Use this table" })).toBeTruthy();
  });

  it("offers the copy that opens, only where there is one to make", async () => {
    // The press that removes a game launch from the user's path: they learn the
    // table is refused here and leave with the copy that is not, rather than
    // starting a game to watch nothing happen. It consents to nothing - the
    // copy is a table of its own and Review opens on it.
    const onPrepareCopy = vi.fn().mockResolvedValue(undefined);
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, has_signature: true } as any}
      onUse={vi.fn()}
      onPrepareCopy={onPrepareCopy}
      onCancel={vi.fn()}
    />);
    const block = await screen.findByTestId("review-findings");
    const prepare = within(block).getByRole("button", { name: "Prepare a copy that works here" });
    // Drawn in its own green, which is the one thing on this screen that says
    // this press is an offer rather than another step. The colour is a class on
    // the box around it, so losing the box loses the colour silently.
    expect(prepare.closest(".ce-decky-prepare")).toBeTruthy();
    // And it sits inside the finding's own text rather than in a column beside
    // it: Steam gives a field's children a column of their own, so a paragraph
    // next to one button was a narrow strip down the left of the window with
    // half the width unused. Floated, the text runs under the button.
    const flowed = block.querySelector('div[style*="flow-root"]');
    expect(flowed).toBeTruthy();
    expect(flowed!.contains(prepare)).toBe(true);
    expect((flowed!.textContent || "")).toContain("This table is signed");
    fireEvent.click(prepare);
    expect(onPrepareCopy).toHaveBeenCalled();

    cleanup();
    // Nothing to prepare on a table this Cheat Engine will open as it is.
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, has_signature: false } as any}
      onUse={vi.fn()}
      onPrepareCopy={vi.fn()}
      onCancel={vi.fn()}
    />);
    await screen.findByText("Review cheat table");
    expect(screen.queryByRole("button", { name: "Prepare a copy that works here" })).toBeNull();
  });

  it("offers the same one press for a pattern this build of the game does not hold", async () => {
    // One press for whatever is wrong. A table that is only missing a pattern
    // gets the offer too, and a repair the backend could not prove gets none:
    // a press that refuses itself when pressed is the non-information an honest
    // refusal exists to remove.
    const onPrepareCopy = vi.fn().mockResolvedValue(undefined);
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, has_signature: false, scan_count: 28 } as any}
      scanCheck={{ source: "file", present: [], missing: ["aobSpeed"], not_checked: [], elapsed_ms: 12, reason: null, repairable: true, ambiguous: [] } as any}
      scanCheckedProcess="game.exe"
      onUse={vi.fn()}
      onPrepareCopy={onPrepareCopy}
      onCancel={vi.fn()}
    />);
    const block = await screen.findByTestId("review-findings");
    fireEvent.click(within(block).getByRole("button", { name: "Prepare a copy that works here" }));
    // The program the answer on screen is about, so the copy is prepared
    // against the build the reader was shown.
    expect(onPrepareCopy).toHaveBeenCalledWith("game.exe");

    cleanup();
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, has_signature: false, scan_count: 28 } as any}
      scanCheck={{ source: "file", present: [], missing: ["aobSpeed"], not_checked: [], elapsed_ms: 12, reason: null, repairable: false, ambiguous: [] } as any}
      scanCheckedProcess="game.exe"
      onUse={vi.fn()}
      onPrepareCopy={vi.fn()}
      onCancel={vi.fn()}
    />);
    const second = await screen.findByTestId("review-findings");
    expect(second.textContent).toContain("aobSpeed");
    expect(within(second).queryByRole("button", { name: "Prepare a copy that works here" })).toBeNull();
  });

  it("tells the reader of a repaired copy what it cost them", async () => {
    // Both transforms in one copy, and the cheats that are gone with the hooks
    // that went. A repair that did not say so would be handing somebody a table
    // quietly missing what they came for.
    const derived = {
      ...table, sha256: "e".repeat(64), filename: "Game (repaired).CT",
      derived_from: {
        sha256: table.sha256,
        transforms: ["remove-signature", "drop-unmatched-scans"],
        scans: ["aobSpeed"], orphaned: ["Infinite boost"],
      },
    };
    render(<TableReviewModal
      table={derived as any}
      inspection={{ ...inspect, has_signature: false } as any}
      onUse={vi.fn()}
      onPrepareCopy={vi.fn()}
      onCancel={vi.fn()}
    />);
    const block = await screen.findByTestId("review-findings");
    expect(block.textContent).toContain("removing the signature");
    expect(block.textContent).toContain("aobSpeed");
    expect(block.textContent).toContain("One cheat is gone from this copy: Infinite boost");
  });

  it("tells the reader of a prepared copy what changed and who vouched for it", async () => {
    // The consent on this screen is for these exact bytes, and they are not the
    // bytes any source served. What changed, and what it cost, said where the
    // decision is made.
    const derived = {
      ...table, sha256: "d".repeat(64), filename: "Game (unsigned).CT",
      derived_from: { sha256: table.sha256, transforms: ["remove-signature"], scans: [], orphaned: [] },
    };
    render(<TableReviewModal
      table={derived as any}
      inspection={{ ...inspect, has_signature: false } as any}
      onUse={vi.fn()}
      onPrepareCopy={vi.fn()}
      onCancel={vi.fn()}
    />);
    const block = await screen.findByTestId("review-findings");
    expect(block.textContent).toContain(`CE Decky made this copy from ${table.sha256.slice(0, 12)}`);
    expect(block.textContent).toContain("Nothing else in the table changed");
    expect(block.textContent).toContain("no source vouched for these bytes");
    // Nothing left to prepare: this is what the press produces.
    expect(within(block).queryByRole("button", { name: "Prepare a copy that works here" })).toBeNull();
  });

  it("says a stop switches the table's cheats off, and names what it could not", async () => {
    // Switching a cheat off runs the script's own `[DISABLE]`, which is what
    // puts the game's bytes back, so the stop says it is about to. And a cheat
    // that would not come down is the one outcome worth interrupting somebody
    // for: nothing later can undo it, because the restore reads symbols
    // belonging to a Cheat Engine that no longer exists.
    api.stopCEForGame.mockResolvedValue({
      stopped: true, operation: null, recovered: false,
      quiesce: { asked: true, reason: "records did not settle", records_put_down: 2, records_unsettled: ["6"], elapsed_ms: 900 },
    });
    api.getStatus.mockResolvedValue(status(true));
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Manage", exact: true }));
    const manage = await waitFor(() => {
      const node = modalState.nodes.find((item: any) => item.props.onRefreshHolders);
      expect(node).toBeTruthy();
      return node;
    });
    decky.toast.mockClear();
    await act(async () => { await manage.props.onRevoke(SHA, [10]); });

    const said = decky.toast.mock.calls.map((call: any[]) => String(call[0]?.body ?? ""));
    expect(said.some((line: string) => line.includes("Any cheats still on are switched off first"))).toBe(true);
    expect(said.some((line: string) => line.includes("One cheat could not be switched off"))).toBe(true);
    expect(said.some((line: string) => line.includes("Restart the game"))).toBe(true);
  });

  it("says so when it could not confirm the cheats came down at all", async () => {
    // The stop proceeds without the bridge's answer, so whatever was still on
    // stays on in a game that has just lost the Cheat Engine which could have
    // switched it off. An empty list of cheats is not the same news as no
    // answer, and reporting the second as the first read as a clean stop.
    api.stopCEForGame.mockResolvedValue({
      stopped: true, operation: null, recovered: false,
      quiesce: {
        asked: true, answered: false, cleanup_confirmed: false,
        reason: "the bridge did not answer before the stop had to proceed",
        records_put_down: null, records_unsettled: [], elapsed_ms: 15000,
      },
    });
    api.getStatus.mockResolvedValue(status(true));
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Manage", exact: true }));
    const manage = await waitFor(() => {
      const node = modalState.nodes.find((item: any) => item.props.onRefreshHolders);
      expect(node).toBeTruthy();
      return node;
    });
    decky.toast.mockClear();
    await act(async () => { await manage.props.onRevoke(SHA, [10]); });

    const said = decky.toast.mock.calls.map((call: any[]) => String(call[0]?.body ?? ""));
    expect(said.some((line: string) => line.includes("before CE Decky could confirm your cheats were switched off"))).toBe(true);
    expect(said.some((line: string) => line.includes("restarting it clears that"))).toBe(true);
  });

  it("warns the same way when the bridge answered and confirmed nothing", async () => {
    // An answer saying the address list could not be read is an answer, and it
    // is not a game with nothing left switched on: zero records were looked at.
    // Every way of not knowing reaches the user as the same sentence.
    api.stopCEForGame.mockResolvedValue({
      stopped: true, operation: null, recovered: false,
      quiesce: {
        asked: true, answered: true, cleanup_confirmed: false, reason: "AddressList unavailable",
        records_put_down: 0, records_unsettled: [], elapsed_ms: 300,
      },
    });
    api.getStatus.mockResolvedValue(status(true));
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Manage", exact: true }));
    const manage = await waitFor(() => {
      const node = modalState.nodes.find((item: any) => item.props.onRefreshHolders);
      expect(node).toBeTruthy();
      return node;
    });
    decky.toast.mockClear();
    await act(async () => { await manage.props.onRevoke(SHA, [10]); });

    const said = decky.toast.mock.calls.map((call: any[]) => String(call[0]?.body ?? ""));
    expect(said.some((line: string) => line.includes("before CE Decky could confirm your cheats were switched off"))).toBe(true);
  });

  it("names the byte pattern this copy of the game does not hold", async () => {
    // A script finds the game's code by scanning for one. Absent, every cheat
    // that script owns is dead at once and Cheat Engine says nothing, so the
    // reader learns it here rather than by starting a game.
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, scan_count: 28 } as any}
      scanCheck={{
        source: "file", present: [], missing: ["aobAccelerationRateCalc"],
        proven_missing: ["aobAccelerationRateCalc"],
        not_checked: [], elapsed_ms: 690, reason: null,
      } as any}
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);
    const block = await screen.findByTestId("review-findings");
    expect(block.textContent).toContain("Of this table's 28 byte patterns, one is not");
    expect(block.textContent).toContain("aobAccelerationRateCalc");
    expect(block.textContent).toContain("will do nothing");
    // The limit that has to be in the wording: Cheat Engine searches the
    // running game, and this searched the program on disk.
    expect(block.textContent).toContain("not always what Cheat Engine sees in the running game");
  });

  it("does not call a cheat broken over a pattern searched for in the whole game", async () => {
    // A script can ask Cheat Engine to search the running game rather than one
    // named file, and this reads files. Not finding such a pattern in the
    // program is worth saying and is not proof: it can be in a library the game
    // loads, and telling the reader their cheats will do nothing would send
    // them away from a table that works.
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, scan_count: 4 } as any}
      scanCheck={{
        source: "file", present: ["aobHealth"], missing: ["aobAmmo"], proven_missing: [],
        not_checked: [], elapsed_ms: 40, reason: null, repairable: false,
      } as any}
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);
    const block = await screen.findByTestId("review-findings");
    expect(block.textContent).toContain("aobAmmo");
    expect(block.textContent).toContain("not found in this game's main program");
    expect(block.textContent).toContain("may be in another file it loads");
    expect(block.textContent).not.toContain("will do nothing");
  });

  it("says when a pattern matches more than one place, and never that one is unique", async () => {
    // Cheat Engine's own documentation of its scanner says it "will return any
    // random match", so a pattern that is not unique in this build is a hook
    // that may land in unrelated code - on a table that otherwise looks
    // perfectly healthy, every pattern present.
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, scan_count: 28 } as any}
      scanCheck={{
        source: "file", present: ["aobHealth", "aobSpeed"], missing: [], ambiguous: ["aobSpeed"],
        not_checked: [], elapsed_ms: 700, reason: null, repairable: null,
      } as any}
      scanCheckedProcess="game.exe"
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);

    const block = await screen.findByTestId("review-findings");
    expect(block.textContent).toContain("aobSpeed");
    expect(block.textContent).toContain("matches more than one place");
    expect(block.textContent).toContain("takes any one of the places it matches");
    // What it may not say is anything about the ones it stopped looking at.
    expect(block.textContent).not.toContain("of 28");
    expect(block.textContent).not.toContain("unique");
  });

  it("says nothing about a scan check that could not answer", async () => {
    // A pattern looked for in another of the game's files, one with no literal
    // first byte, a spent budget, a game this device has never launched: none
    // of them is evidence that the table is broken, and a screen that said so
    // on that basis would be telling the reader their table is the problem
    // when the check is.
    for (const check of [
      { source: "file", present: [], missing: [], not_checked: [{ name: "aobOne", reason: "another program" }], elapsed_ms: 2, reason: null },
      { source: "file", present: [], missing: [], not_checked: [], elapsed_ms: 0, reason: "this device does not know which program this game runs" },
      null,
    ]) {
      render(<TableReviewModal
        table={table as any}
        inspection={{ ...inspect, scan_count: 3 } as any}
        scanCheck={check as any}
        onUse={vi.fn()}
        onCancel={vi.fn()}
      />);
      await screen.findByText("Review cheat table");
      expect(screen.queryByTestId("review-findings")).toBeNull();
      cleanup();
    }
  });

  it("drops a scan finding the moment the reader picks a different program", async () => {
    // A scan answer is about one program, and this screen is where the reader
    // chooses which one Cheat Engine attaches to. What was true of the program
    // they moved away from is not true of the one in front of them.
    const onCheckScans = vi.fn().mockResolvedValue({
      source: "file", present: ["aobOne"], missing: [], not_checked: [], elapsed_ms: 4, reason: null,
    });
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, scan_count: 4, process_candidates: ["first.exe", "second.exe"] } as any}
      scanCheck={{
        source: "file", present: [], missing: ["aobOne"], not_checked: [], elapsed_ms: 5, reason: null,
      } as any}
      scanCheckedProcess="first.exe"
      onCheckScans={onCheckScans}
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);
    // It opened on the program the answer was read against, so the finding stands.
    expect((await screen.findByTestId("review-findings")).textContent).toContain("aobOne");

    fireEvent.change(screen.getByLabelText("Game process") as HTMLSelectElement, { target: { value: "second.exe" } });

    // Gone at once rather than after the new answer arrives: nothing has been
    // established about the program now selected.
    await waitFor(() => expect(screen.queryByTestId("review-findings")).toBeNull());
    await waitFor(() => expect(onCheckScans).toHaveBeenCalledWith("second.exe"));
  });

  it("keeps the block to two findings, and drops the least consequential", async () => {
    // One block rather than a row per finding: a screen that asks one question
    // may not open with four answers. What goes is always the mildest of what
    // applies - a table that turns itself on is a caution, a table that will
    // not open and a table whose cheats are dead are not.
    const flag = (id: number) => ({
      id, description: `Flag ${id}`, path: ["Enable", `Flag ${id}`], structure: ["Enable", `Flag ${id}`], variable_type: "4 Bytes",
      kind: "dropdown", group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], dropdown_read_only: false,
      switch_on_value: "1", declared_default: "1",
    });
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, has_signature: true, scan_count: 9, controls: [flag(1), flag(2)] } as any}
      scanCheck={{
        source: "file", present: [], missing: ["aobOne", "aobTwo", "aobThree"],
        proven_missing: ["aobOne", "aobTwo", "aobThree"],
        not_checked: [], elapsed_ms: 12, reason: null,
      } as any}
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);
    const block = await screen.findByTestId("review-findings");
    expect(block.textContent).toContain("This table is signed");
    expect(block.textContent).toContain("3 are not in this copy of the game");
    // Named to a bound, counted past it: these are the author's own symbols.
    expect(block.textContent).toContain("aobOne, aobTwo and 1 more");
    expect(block.textContent).not.toContain("switched on by the table itself");
  });

  it("says nothing at Review about a table that switches nothing on by itself", async () => {
    // The test for every addition to this screen: a healthy table renders none
    // of it, and Review is the screen it always was.
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, controls: [{
        id: 1, description: "Health", path: ["Health"], structure: ["Health"], variable_type: "4 Bytes",
        kind: "value", group_header: false, has_assembler_script: false,
        dropdown_values: [], dropdown_read_only: false, switch_on_value: null, declared_default: null,
      }] } as any}
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);
    await screen.findByText("Review cheat table");
    expect(screen.queryByTestId("review-findings")).toBeNull();
  });

  it("offers the game's running executables when the table names no process", async () => {
    // The exact FearLess table for Voyage 12 names no process at all, and
    // the library entry points at a launcher rather than the game binary.
    const onUse = vi.fn().mockResolvedValue(undefined);
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, process_candidates: [] } as any}
      observedProcesses={[
        "crashpad_handler.exe", "Voyage12_Steam.exe", "explorer.exe", "plugplay.exe",
        "rpcss.exe", "LumenHollow-Win64-Shipping.exe", "services.exe", "steam.exe",
        "svchost.exe", "tabtip.exe", "winedevice.exe", "xalia.exe",
      ]}
      launchExecutable={"\"/home/deck/Games/Demo/Voyage12_Steam.exe\""}
      // The installed profile carries the older wrong automatic default. Fresh
      // exact launcher observation must repair the Review selection before the
      // user authorizes this table again.
      initialTargetProcess="Voyage12_Steam.exe"
      onUse={onUse}
      onCancel={vi.fn()}
    />);

    // The exact observation for this game on the target: two game executables
    // among ten Wine, Proton and crash-reporter processes.
    const selector = screen.getByLabelText("Game process") as HTMLSelectElement;
    expect([...selector.options].map((option) => option.textContent)).toEqual([
      "Voyage12_Steam.exe · running",
      "LumenHollow-Win64-Shipping.exe · running",
      "Enter another .exe basename…",
    ]);

    // Nothing named the process, so the game's own launch executable is skipped
    // in favour of the other running candidate, with no user action at all.
    expect(selector.value).toBe("LumenHollow-Win64-Shipping.exe");
    fireEvent.click(screen.getByRole("button", { name: "Use this table" }));
    await waitFor(() => expect(onUse).toHaveBeenCalledWith("LumenHollow-Win64-Shipping.exe", expect.any(Function)));
  });

  it("offers the game's own launcher beside the table's process while nothing is running", async () => {
    // A non-Steam shortcut points at the launcher the game ships, and with the
    // game stopped that is the only other executable known to belong to it. It
    // is offered and marked, never chosen: the table's own hint stays the
    // default, so a table whose cheats live in the launcher can be pointed
    // there without typing a name blind.
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, process_candidates: ["LumenHollow-Win64-Shipping.exe"] } as any}
      observedProcesses={[]}
      launchExecutable={'"/home/deck/Games/Demo/Voyage12_Steam.exe"'}
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);

    const selector = screen.getByLabelText("Game process") as HTMLSelectElement;
    expect([...selector.options].map((option) => option.textContent)).toEqual([
      "LumenHollow-Win64-Shipping.exe",
      "Voyage12_Steam.exe \u00b7 launcher",
      "Enter another .exe basename…",
    ]);
    expect(selector.value).toBe("LumenHollow-Win64-Shipping.exe");
  });

  it("never offers a store client as this game's launcher", async () => {
    // A game started through a store's own client is launched by an executable
    // that belongs to no game at all, so it is not a candidate for anything.
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, process_candidates: ["LumenHollow-Win64-Shipping.exe"] } as any}
      observedProcesses={[]}
      launchExecutable={'"C:/Program Files/Epic Games/Launcher/EpicGamesLauncher.exe"'}
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);

    const selector = screen.getByLabelText("Game process") as HTMLSelectElement;
    expect([...selector.options].map((option) => option.textContent)).toEqual([
      "LumenHollow-Win64-Shipping.exe",
      "Enter another .exe basename…",
    ]);
  });

  it("selects the running candidate when a table hint differs only in case", async () => {
    const onUse = vi.fn().mockResolvedValue(undefined);
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, process_candidates: ["Lumenhollow-Win64-Shipping.exe"] } as any}
      observedProcesses={["Voyage12_Steam.exe", "LumenHollow-Win64-Shipping.exe"]}
      launchExecutable={'"/home/deck/Games/Demo/Voyage12_Steam.exe"'}
      initialTargetProcess="Voyage12_Steam.exe"
      onUse={onUse}
      onCancel={vi.fn()}
    />);

    const selector = screen.getByLabelText("Game process") as HTMLSelectElement;
    expect(selector.value).toBe("LumenHollow-Win64-Shipping.exe");
    expect(screen.queryByLabelText("Process (.exe basename)")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Use this table" }));
    await waitFor(() => expect(onUse).toHaveBeenCalledWith("LumenHollow-Win64-Shipping.exe", expect.any(Function)));
  });

  it("looks for the game's processes again when it is given a way to", async () => {
    // The snapshot is taken before this screen opens and a modal never receives
    // new props, so starting the game while it is up used to change nothing at
    // all - under an instruction telling the user to start the game.
    const onRefreshProcesses = vi.fn().mockResolvedValue(["LumenHollow-Win64-Shipping.exe"]);
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, process_candidates: [] } as any}
      onRefreshProcesses={onRefreshProcesses}
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);
    expect(screen.getByText(/Start the game and press Look again/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));

    await waitFor(() => expect(onRefreshProcesses).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/LumenHollow-Win64-Shipping\.exe · running/)).toBeTruthy();
  });

  it("marks the running games and preselects none when it is asked which is which", async () => {
    // More than one real game running is the one thing Home cannot settle on
    // its own. Handing over the whole installed library without saying which
    // entries caused the question left the candidates indistinguishable from a
    // few hundred games with nothing to do with it, and the first of those was
    // preselected - one press away from being taken as a deliberate answer.
    const one = { appId: 10, name: "Alpha", sortAs: "Alpha", isShortcut: false };
    const two = { appId: 11, name: "Beta", sortAs: "Beta", isShortcut: false };
    const unrelated = { appId: 12, name: "Aardvark", sortAs: "Aardvark", isShortcut: false };
    render(<GamePickerModal
      games={[unrelated, one, two] as any}
      runningGames={[one, two] as any}
      selectedGame={null}
      onPick={vi.fn()}
      onCancel={vi.fn()}
    />);

    expect(screen.getByText("More than one game is running")).toBeTruthy();
    const options = [...(screen.getByLabelText("Game") as HTMLSelectElement).options].map((option) => option.textContent);
    expect(options[0]).toBe("Choose a game…");
    expect(options[1]).toContain("Alpha");
    expect(options[1]).toContain("running");
    expect(options[2]).toContain("Beta");
    // The library stays available underneath, unmarked.
    expect(options[3]).toContain("Aardvark");
    expect(options[3]).not.toContain("running");
    // Nothing is chosen, so nothing can be accepted by one press.
    expect((screen.getByLabelText("Game") as HTMLSelectElement).value).toBe("");
    expect((screen.getByRole("button", { name: "Use this game" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("still preselects for an ordinary change of game", async () => {
    // Nothing is running, so this is the library the user came to read and the
    // first entry is a reasonable place to start.
    const one = { appId: 10, name: "Alpha", sortAs: "Alpha", isShortcut: false };
    render(<GamePickerModal games={[one] as any} selectedGame={null} onPick={vi.fn()} onCancel={vi.fn()} />);

    expect(screen.getByText("Steam library")).toBeTruthy();
    const selector = screen.getByLabelText("Game") as HTMLSelectElement;
    expect(selector.value).toBe("10:steam");
    expect(selector.closest("label")?.dataset.layout).toBe("below");
    expect(selector.closest("label")?.dataset.childrenWidth).toBe("max");
    expect(selector.dataset.menuMatchWidth).toBe("true");
    expect(selector.dataset.menuFitWindow).toBe("true");
    expect(selector.dataset.menuShiftToFit).toBe("true");
    expect((screen.getByRole("button", { name: "Use this game" }) as HTMLButtonElement).disabled).toBe(false);
    const actions = screen.getByTestId("game-picker-actions");
    const useGame = within(actions).getByRole("button", { name: "Use this game" });
    const cancel = within(actions).getByRole("button", { name: "Cancel" });
    const focusRow = useGame.closest('[data-flow-children="row"]');
    expect(focusRow).toBeTruthy();
    expect(cancel.closest('[data-flow-children="row"]')).toBe(focusRow);
    expect(useGame.style.width).toBe("auto");
    expect(cancel.style.width).toBe("auto");
  });

  it("keeps the manual entry the only option when nothing names a process", async () => {
    render(<TableReviewModal
      table={table as any}
      inspection={{ ...inspect, process_candidates: [] } as any}
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);

    // No way to look again was given, so the instruction says to reopen rather
    // than promising a refresh this screen cannot perform.
    expect(screen.getByText(/Start the game and reopen this screen, or enter the \.exe basename/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Refresh", exact: true })).toBeNull();
    expect(screen.getByLabelText("Process (.exe basename)")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Use this table" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("reaches the same reading of the table from the file it is stored as", async () => {
    // The other place a user asks what this exact SHA is: the row that says
    // where the file lives is the row that can open it.
    api.listTableCode.mockResolvedValue({
      schema: 1, sha256: SHA, size: 4096, records: 3, omitted_sections: 0,
      totals: { lua: 1, auto_assembler: 0, form: 0, embedded_file: 0 },
      sections: [{
        id: "lua:0", kind: "lua", title: "Table Lua script", path: [],
        bytes: 128, lines: 4, truncated: false, readable: true,
      }],
    });

    render(<AdvancedModal {...blocklistProps({ runtime: noRuntime() })} />);

    fireEvent.click(await screen.findByRole("button", { name: "Look inside" }));

    expect(await screen.findByText("Inside this table")).toBeTruthy();
    expect(screen.getByText("Table Lua script")).toBeTruthy();
    await waitFor(() => expect(api.listTableCode).toHaveBeenCalledWith(SHA));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Read" })));

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByText("Stored at")).toBeTruthy();
  });

  it("offers to read the table on the screen that asks whether it may run", async () => {
    // This is the one screen that asks whether an exact SHA may execute what it
    // carries, and the whole of the answer it offered was the marker count
    // above the button. Reading the scripts meant Desktop Mode, a file manager
    // and a text editor, none of which a user in Game Mode has.
    render(<TableReviewModal
      table={table as any}
      inspection={inspect as any}
      onUse={vi.fn()}
      onCancel={vi.fn()}
    />);

    fireEvent.click(screen.getByRole("button", { name: "Look inside this table" }));

    // A sub-screen of the decision rather than a window over it: the process
    // choice and any activation in flight have to survive being read.
    expect(await screen.findByText("Inside this table")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use this table" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("button", { name: "Use this table" })).toBeTruthy();
  });

  it("blocks controller Back while exact-table activation is in flight", async () => {
    let finishUse!: () => void;
    const pendingUse = new Promise<void>((resolve) => { finishUse = resolve; });
    const onCancel = vi.fn();

    render(<TableReviewModal
      table={table as any}
      inspection={inspect as any}
      live
      initialTargetProcess="game.exe"
      onUse={() => pendingUse}
      onCancel={onCancel}
    />);

    fireEvent.click(screen.getByRole("button", { name: "Use this table" }));
    fireEvent.click(screen.getByRole("button", { name: "Controller Back" }));
    expect(onCancel).not.toHaveBeenCalled();

    finishUse();
    await waitFor(() => expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Controller Back" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("says which step a long activation is on and offers to stop it", async () => {
    let finishUse!: () => void;
    let report!: (step: string, stoppable?: boolean) => void;
    const pendingUse = new Promise<void>((resolve) => { finishUse = resolve; });
    const onAbort = vi.fn().mockResolvedValue(null);
    const onCancel = vi.fn();

    render(<TableReviewModal
      table={table as any}
      inspection={inspect as any}
      live
      initialTargetProcess="game.exe"
      onUse={(_process: string, next: (step: string, stoppable?: boolean) => void) => { report = next; return pendingUse; }}
      onAbort={onAbort}
      onCancel={onCancel}
    />);

    fireEvent.click(screen.getByRole("button", { name: "Use this table" }));
    // The first step is named before anything reports one, because the press
    // itself is what the user is waiting on an answer for.
    await waitFor(() => expect(screen.getByText(/Saving the selected table/)).toBeTruthy());
    // Cancel is not what a launch in flight needs: the thing to offer is a stop
    // for the Cheat Engine it is waiting on.
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    // Nothing has been started yet, so there is nothing to stop yet either. The
    // stop is on screen and not pressable, rather than promising a cancellation
    // this step cannot perform.
    expect((screen.getByRole("button", { name: /Stopping|Stop and cancel/ }) as HTMLButtonElement).disabled).toBe(true);

    report("Waiting for Cheat Engine to load the table and answer", true);
    await waitFor(() => expect(screen.getByText(/Waiting for Cheat Engine/)).toBeTruthy());
    await waitFor(() => expect((screen.getByRole("button", { name: "Stop and cancel" }) as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(screen.getByRole("button", { name: "Stop and cancel" }));
    await waitFor(() => expect(onAbort).toHaveBeenCalledTimes(1));

    finishUse();
    await waitFor(() => expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText(/Waiting for Cheat Engine/)).toBeNull();
  });

  it("offers the stop only for a step that owns something to stop", async () => {
    let stepReport!: (step: string, stoppable?: boolean) => void;
    const pendingUse = new Promise<void>(() => undefined);
    const onAbort = vi.fn().mockResolvedValue(null);

    render(<TableReviewModal
      table={table as any}
      inspection={inspect as any}
      live
      initialTargetProcess="game.exe"
      onUse={(_process: string, next: (step: string, stoppable?: boolean) => void) => { stepReport = next; return pendingUse; }}
      onAbort={onAbort}
      onCancel={vi.fn()}
    />);

    fireEvent.click(screen.getByRole("button", { name: "Use this table" }));
    // An activation starts with durable writes that cannot be taken back, and
    // no Cheat Engine of its own yet. The stop was offered for these too, and
    // all it could do there was report that there was nothing to stop.
    await waitFor(() => expect(screen.getByRole("button", { name: "Stop and cancel" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Stop and cancel" }));
    expect(onAbort).not.toHaveBeenCalled();

    // A launch is running, so the same button now stops the Cheat Engine it
    // owns, and it keeps that offer through the steps that use it.
    stepReport("Waiting for Cheat Engine to load the table and answer", true);
    await waitFor(() => expect((screen.getByRole("button", { name: "Stop and cancel" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Stop and cancel" }));
    await waitFor(() => expect(onAbort).toHaveBeenCalledTimes(1));

    // A later step cannot re-arm a stop already requested for this activation.
    stepReport("Recording the authorization for this exact table");
    await waitFor(() => expect((screen.getByRole("button", { name: /Stopping|Stop and cancel/ }) as HTMLButtonElement).disabled).toBe(true));
  });

  it("blocks controller Back while runtime Apply is in flight", async () => {
    const initial = { ...liveRuntime().status.results[0], value: "100" };
    const confirmed = { ...initial, generation: 2, value: "200" };
    let finishApply!: (value: any) => void;
    const pendingApply = new Promise<any>((resolve) => { finishApply = resolve; });
    runtimeClient.queryRuntimeControls
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [initial] })
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [confirmed] });
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [initial] , unavailable: [] })
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [confirmed] , unavailable: [] });
    runtimeClient.applyRuntimeSelection.mockReturnValueOnce(pendingApply);
    const onApplied = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn();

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
    const value = await screen.findByLabelText("Value");
    fireEvent.change(value, { target: { value: "200" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    fireEvent.click(screen.getByRole("button", { name: "Controller Back" }));
    expect(onCancel).not.toHaveBeenCalled();

    finishApply({ envelope: liveRuntime(), results: [confirmed] });
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Controller Back" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("allows a safe Apply retry after a transient runtime failure without reopening the modal", async () => {
    const initial = { ...liveRuntime().status.results[0], value: "100" };
    const confirmed = { ...initial, generation: 2, value: "200" };
    runtimeClient.queryRuntimeControls
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [initial] })
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [confirmed] });
    runtimeClient.queryRuntimeControlsPartial
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [initial] , unavailable: [] })
      // The reconciliation after the failed Apply: nothing reached the game, so
      // the staged edit survives and Apply can simply be pressed again.
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [initial] , unavailable: [] })
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [confirmed] , unavailable: [] });
    runtimeClient.applyRuntimeSelection
      .mockRejectedValueOnce(new Error("temporary bridge failure"))
      .mockResolvedValueOnce({ envelope: liveRuntime(), results: [confirmed] });
    const onApplied = vi.fn().mockResolvedValue(undefined);
    const onSnapshotInvalidated = vi.fn();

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
      onSnapshotInvalidated={onSnapshotInvalidated}
      onApplied={onApplied}
      onCancel={vi.fn()}
    />);

    await screen.findAllByTestId(/^cheat-row-/);
    await revealDetails();
    const value = await screen.findByLabelText("Value");
    expect(onSnapshotInvalidated).toHaveBeenCalledTimes(1);
    fireEvent.change(value, { target: { value: "200" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onSnapshotInvalidated.mock.calls.length).toBeGreaterThanOrEqual(2));
    // Once, beside Apply, which is what the user sees after scrolling to the
    // button at the bottom of a long cheat list. It used to be said there and
    // again above the list, which spent two blocks of a screen counted in rows
    // on one sentence and put one of them where the reader was not looking.
    expect((await screen.findAllByText("temporary bridge failure")).length).toBe(1);
    expect((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(onApplied.mock.calls[0][0]).toEqual([{ record_id: 7, active: null, value: "200" }]);
  });

});
