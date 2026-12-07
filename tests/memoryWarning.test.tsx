import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const shared = vi.hoisted(() => ({
  listeners: new Map<string, (...args: any[]) => any>(),
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
  toast: vi.fn(),
  modals: [] as React.ReactElement[],
  closes: [] as Array<ReturnType<typeof vi.fn>>,
  api: {
    getCELaunchCapability: vi.fn(),
    launchCEForGame: vi.fn(),
    pollCELaunch: vi.fn(),
    stopCEForGame: vi.fn(),
  },
}));

vi.mock("../src/api", () => shared.api);
vi.mock("@decky/api", () => ({
  addEventListener: (event: string, listener: (...args: any[]) => any) => {
    shared.addEventListener(event);
    shared.listeners.set(event, listener);
    return listener;
  },
  removeEventListener: (event: string, listener: (...args: any[]) => any) => {
    shared.removeEventListener(event);
    if (shared.listeners.get(event) === listener) shared.listeners.delete(event);
  },
  toaster: { toast: (data: unknown) => shared.toast(data) },
}));
vi.mock("@decky/ui", async () => (await import("./deckyUiMock")).deckyUiMock({
  ButtonItem: ({ children, onClick, disabled }: any) => <button disabled={disabled} onClick={onClick}>{children}</button>,
  DialogButton: ({ children, onClick, disabled, preferredFocus }: any) => (
    <button disabled={disabled} data-preferred-focus={preferredFocus ? "true" : undefined} onClick={onClick}>{children}</button>
  ),
  Focusable: ({ children }: any) => <div>{children}</div>,
  ModalRoot: ({ children, onCancel }: any) => <div role="dialog"><button onClick={() => onCancel?.()}>controller-back</button>{children}</div>,
  PanelSection: ({ title, children }: any) => <section aria-label={title || "section"}>{children}</section>,
  PanelSectionRow: ({ children }: any) => <div>{children}</div>,
  Spinner: () => <span role="progressbar">Loading</span>,
  ToggleField: ({ label }: any) => <label>{label}</label>,
  showModal: (element: React.ReactElement) => {
    shared.modals.push(element);
    const close = vi.fn();
    shared.closes.push(close);
    return { Close: close };
  },
}));

type Module = typeof import("../src/memoryWarning");
let mod: Module;

// The payload the backend sends, in the shape `_announce_memory_warning` builds
// it: the decision's numbers, the AppID, the session prefix and Auto-load.
const payload = (overrides: Record<string, unknown> = {}) => ({
  level: "warning", at: 1_000.5, ce_mib: 2562, grown_mib: 2357, rate_mib_per_hour: 11878.4,
  available_mib: 7270, available_percent: 49.1, total_mib: 14798, minutes_left: 35,
  app_id: 4242, session: "762ad5f7aaaa", autoload_enabled: true, ...overrides,
});

const connected = { operation_id: "op-1", state: "connected", session_id: "a".repeat(64), message: null, error: null };
const capability = (overrides: Record<string, unknown> = {}) => ({
  ce_ready: true, reason: null, game: { running: true, reason: null },
  observed_proton_tool: { tool_id: "proton-9" }, ...overrides,
});

beforeEach(async () => {
  vi.resetModules();
  shared.listeners.clear();
  shared.modals.length = 0;
  shared.closes.length = 0;
  for (const fn of [shared.addEventListener, shared.removeEventListener, shared.toast, ...Object.values(shared.api)]) fn.mockReset();
  shared.api.stopCEForGame.mockResolvedValue({ stopped: true, recovered: false, operation: null, quiesce: { asked: true, cleanup_confirmed: true, records_unsettled: [] } });
  shared.api.getCELaunchCapability.mockResolvedValue(capability());
  shared.api.launchCEForGame.mockResolvedValue(connected);
  mod = await import("../src/memoryWarning");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const emit = (value: unknown) => act(() => { shared.listeners.get("ce_memory_warning")?.(value); });
const flush = () => act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });

describe("memory warning", () => {
  it("reads the backend's payload and refuses one it cannot", () => {
    expect(mod.parseMemoryWarning(payload())).toMatchObject({ level: "warning", app_id: 4242, session: "762ad5f7aaaa", ce_mib: 2562, autoload_enabled: true });
    expect(mod.parseMemoryWarning(payload({ minutes_left: null, autoload_enabled: null }))).toMatchObject({ minutes_left: null, autoload_enabled: null });
    for (const bad of [null, "x", payload({ level: "info" }), payload({ app_id: 0 }), payload({ app_id: 1.5 }), payload({ session: "" })]) {
      expect(mod.parseMemoryWarning(bad)).toBeNull();
    }
    // A number that cannot be a size is dropped rather than drawn.
    expect(mod.parseMemoryWarning(payload({ ce_mib: -1, rate_mib_per_hour: Number.NaN }))).toMatchObject({ ce_mib: null, rate_mib_per_hour: null });
  });

  it("says what is using the memory, how fast, what is left and whether the cheats come back", () => {
    const warning = mod.parseMemoryWarning(payload())!;
    expect(mod.memoryWarningHeadline(warning)).toBe("Cheat Engine is using 2.5 GB and still growing");
    expect(mod.memoryWarningDetail(warning)).toBe(
      "It has grown by 2.3 GB since the table loaded, about 11.6 GB an hour. "
      + "The device has 7.1 GB of 14.5 GB left, which at this rate runs out in about 35 minutes. "
      + "When it runs out, the game can be closed or the device can stop responding.",
    );
    expect(mod.memoryWarningRemedy(warning)).toContain("switches back on the cheats Load last table & cheats remembers");
    expect(mod.memoryWarningRemedy({ ...warning, autoload_enabled: false })).toContain("stay off until you switch them on again");
    expect(mod.memoryWarningRemedy({ ...warning, autoload_enabled: null })).not.toContain("cheats you had on");
    expect(mod.memoryWarningToast(warning)).toBe("Cheat Engine is using 2.5 GB and still growing, about 11.6 GB an hour. 7.1 GB of memory left. Select this to see what to do.");
    expect(mod.memoryAmount(700)).toBe("700 MB");
    // Home's row has about twenty characters beside its button, so the size leads.
    expect(mod.memoryWarningSummary(warning)).toEqual({ label: "CE is using 2.5 GB", description: "Growing about 11.6 GB an hour. 7.1 GB left on the device." });
    expect(mod.memoryWarningSummary({ ...warning, ce_mib: null, rate_mib_per_hour: null, available_mib: null })).toEqual({ label: "CE keeps growing", description: "Still growing." });
  });

  it("puts up one toast and one dialog per level, however many times the plugin registered", async () => {
    const first = mod.startMemoryWarningListener();
    const second = mod.startMemoryWarningListener();
    expect(shared.addEventListener).toHaveBeenCalledTimes(1);
    emit(payload());
    emit(payload());
    expect(shared.toast).toHaveBeenCalledTimes(1);
    const toast = shared.toast.mock.calls[0][0];
    expect(toast).toMatchObject({ critical: true, duration: 30_000 });
    expect(shared.modals).toHaveLength(1);
    // The toast's press asks for the dialog that is already up, which is no second one.
    act(() => toast.onClick());
    expect(shared.modals).toHaveLength(1);
    // Critical is a new level: it replaces the warning's dialog rather than stacking.
    emit(payload({ level: "critical", available_mib: 1478 }));
    expect(shared.modals).toHaveLength(2);
    expect(shared.closes[0]).toHaveBeenCalled();
    render(shared.modals[1]);
    expect(screen.getByText("The device is running out of memory")).toBeTruthy();
    // Unreadable payloads are dropped, not drawn.
    emit({ level: "warning" });
    expect(shared.modals).toHaveLength(2);
    first();
    first();
    expect(shared.removeEventListener).not.toHaveBeenCalled();
    second();
    expect(shared.removeEventListener).toHaveBeenCalledTimes(1);
    expect(shared.listeners.has("ce_memory_warning")).toBe(false);
  });

  it("restarts through the panel's own stop and a start that says it was pressed", async () => {
    const changed = vi.fn();
    mod.subscribeMemoryWarningChanges(changed);
    expect(mod.showMemoryWarning(mod.parseMemoryWarning(payload())!)).toBe(true);
    render(shared.modals[0]);
    const restart = screen.getByText("Restart Cheat Engine");
    expect(restart.getAttribute("data-preferred-focus")).toBe("true");
    fireEvent.click(restart);
    await flush();
    expect(shared.closes[0]).toHaveBeenCalled();
    // Held like the panel's Stop, so an open panel's Auto-load cannot race the start.
    expect(shared.api.stopCEForGame).toHaveBeenCalledWith(4242, null, true);
    expect(shared.api.getCELaunchCapability).toHaveBeenCalledWith(4242);
    expect(shared.api.launchCEForGame).toHaveBeenCalledWith(4242, "proton-9", false);
    expect(shared.api.stopCEForGame.mock.invocationCallOrder[0]).toBeLessThan(shared.api.launchCEForGame.mock.invocationCallOrder[0]);
    expect(shared.toast.mock.calls.map((call) => call[0].body)).toEqual([
      "Restarting Cheat Engine. Any cheats still on are switched off first.",
      "Cheat Engine restarted; the game kept running.",
    ]);
    expect(changed).toHaveBeenCalledWith(4242);
  });

  it("waits for the restarted Cheat Engine to connect, and says so when it does not", async () => {
    vi.useFakeTimers();
    shared.api.launchCEForGame.mockResolvedValue({ ...connected, state: "starting" });
    shared.api.pollCELaunch
      .mockResolvedValueOnce({ ...connected, state: "running" })
      .mockResolvedValueOnce({ ...connected, state: "failed", error: "The bridge never answered." });
    const done = mod.restartCheatEngine(4242);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    await done;
    expect(shared.api.pollCELaunch).toHaveBeenCalledTimes(2);
    // The failure is a dialog that stays, not a toast that slides away.
    expect(shared.modals).toHaveLength(1);
    render(shared.modals[0]);
    expect(screen.getByText("Restarting Cheat Engine")).toBeTruthy();
    expect(screen.getByText("The bridge never answered.")).toBeTruthy();
  });

  it("does not start Cheat Engine again for a game that is no longer running", async () => {
    shared.api.getCELaunchCapability.mockResolvedValue(capability({ game: { running: false, reason: null } }));
    await mod.restartCheatEngine(4242);
    expect(shared.api.stopCEForGame).toHaveBeenCalledTimes(1);
    expect(shared.api.launchCEForGame).not.toHaveBeenCalled();
    render(shared.modals[0]);
    expect(screen.getByText(/the game is no longer running/)).toBeTruthy();
  });

  it("runs one restart or stop at a time", async () => {
    let release: (value: unknown) => void = () => undefined;
    shared.api.stopCEForGame.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const restart = mod.restartCheatEngine(4242);
    await mod.stopCheatEngine(4242);
    await mod.restartCheatEngine(4242);
    expect(shared.api.stopCEForGame).toHaveBeenCalledTimes(1);
    release({ stopped: true, recovered: false, operation: null, quiesce: null });
    await restart;
    expect(shared.api.launchCEForGame).toHaveBeenCalledTimes(1);
  });

  it("stops as the panel's Stop does, and names a cheat it could not switch off", async () => {
    shared.api.stopCEForGame.mockResolvedValue({ stopped: true, recovered: false, operation: null, quiesce: { asked: true, cleanup_confirmed: true, records_unsettled: ["12"] } });
    mod.showMemoryWarning(mod.parseMemoryWarning(payload())!);
    render(shared.modals[0]);
    fireEvent.click(screen.getByText("Stop Cheat Engine"));
    await flush();
    expect(shared.api.stopCEForGame).toHaveBeenCalledWith(4242, null, true);
    expect(shared.api.launchCEForGame).not.toHaveBeenCalled();
    expect(shared.toast.mock.calls.map((call) => call[0].body)).toContain(
      "One cheat could not be switched off before Cheat Engine stopped. Restart the game to clear what they changed.",
    );
  });

  it("keeps Cheat Engine running when asked to, and the panel's row reopens the same warning", () => {
    const warning = mod.parseMemoryWarning(payload())!;
    mod.showMemoryWarning(warning);
    render(shared.modals[0]);
    fireEvent.click(screen.getByText("Keep running"));
    expect(shared.closes[0]).toHaveBeenCalled();
    expect(shared.api.stopCEForGame).not.toHaveBeenCalled();
    // Closed, so the same warning can be put up again from the panel.
    mod.showMemoryWarning(warning);
    expect(shared.modals).toHaveLength(2);
  });

  it("reads the warning that still stands from the launch capability", () => {
    const live = {
      memory: {
        live: [
          { session: "other", app_id: 7, warnings: [payload({ level: "critical" })] },
          { session: "762ad5f7aaaa", app_id: 4242, warnings: [payload(), payload({ level: "critical", available_mib: 1478 })] },
        ],
      },
    } as any;
    expect(mod.standingMemoryWarning(live, 4242, false)).toMatchObject({ level: "critical", available_mib: 1478, session: "762ad5f7aaaa", autoload_enabled: false });
    expect(mod.standingMemoryWarning(live, 9, true)).toBeNull();
    expect(mod.standingMemoryWarning({ memory: { live: [{ session: "s", app_id: 4242 }] } } as any, 4242, true)).toBeNull();
    expect(mod.standingMemoryWarning(null, 4242, true)).toBeNull();
  });

  it("draws the standing warning on Home with its way to the dialog", async () => {
    const { HomePanel } = await import("../src/components/HomePanel");
    const onMemoryWarning = vi.fn();
    const props = {
      pluginVersion: "v0.9.39", updateVersion: null, onUpdate: vi.fn(), mascotVisible: false, updateRunning: false,
      ceReady: true, ceStatusText: "Cheat Engine 7.7 · Ready", installAvailable: true, installBusy: false,
      setupPending: false, setupStatusError: null, onRetrySetupStatus: vi.fn(), installOperation: null,
      ceSource: "Managed" as const, ceSha256: "a".repeat(64), onInstall: vi.fn(), onCancelInstall: vi.fn(),
      reinstallLabel: "Reinstall CE", onReinstall: vi.fn(), game: null, appDetails: null, runningDetectionAvailable: true,
      runningGameCount: 1, targetProcess: null, onChooseGame: vi.fn(), table: null, tableSource: "Local",
      onSearchTable: vi.fn(), tableMarkedNotWorking: null, onOpenImportedTables: vi.fn(), runtimeReady: true,
      runtimeText: "Connected", runtimeTextComplete: true, liveControlsUnavailable: false, liveSnapshotError: null,
      startRuntimeAvailable: false, startRuntimeBlockedReason: null, onStartRuntime: vi.fn(),
      activeCheatLabels: [], activeCheatSnapshotReady: true, activeScriptCount: 0, pinnedCount: 0, pinnedRows: [],
      pinnedBusyRecordId: null, onTogglePinnedCheat: vi.fn(), onChooseCheats: vi.fn(), onDisableAllCheats: vi.fn(),
      autoloadEnabled: false, autoloadBlockedReason: null, onAutoloadChange: vi.fn(),
      ceRunning: true, ceIdentityBlockedReason: null, launchPending: false, onStopCE: vi.fn(),
      onAdvanced: vi.fn(), busy: false, error: null,
    };
    const view = render(<HomePanel {...props} />);
    expect(view.container.querySelector('[data-testid="memory-warning"]')).toBeNull();
    view.rerender(<HomePanel {...props} memoryWarning={{ label: "Cheat Engine is using 2.5 GB and still growing", description: "It has grown." }} onMemoryWarning={onMemoryWarning} />);
    expect(view.container.querySelector('[data-testid="memory-warning"]')?.textContent).toContain("Cheat Engine is using 2.5 GB and still growing");
    fireEvent.click(screen.getByText("What to do"));
    expect(onMemoryWarning).toHaveBeenCalledTimes(1);
  });
});
