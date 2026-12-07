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
    getRuntimeStatus: vi.fn(),
    inspectTableSha: vi.fn(),
    launchCEForGame: vi.fn(),
    pollCELaunch: vi.fn(),
    startupLeftOn: vi.fn(),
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
// it: the decision's numbers, the AppID, the session and Auto-load.
const SESSION_A = `762ad5f7aaaa${"b".repeat(52)}`;
const SESSION_B = `91c0ffee0000${"c".repeat(52)}`;
const FRESH = "a".repeat(64);
const TABLE = "d".repeat(64);
const payload = (overrides: Record<string, unknown> = {}) => ({
  level: "warning", at: 1_000.5, ce_mib: 2562, grown_mib: 2357, rate_mib_per_hour: 11878.4,
  available_mib: 7270, available_percent: 49.1, total_mib: 14798, minutes_left: 35,
  app_id: 4242, session: SESSION_A.slice(0, 12), session_id: SESSION_A, autoload_enabled: true, ...overrides,
});
// The launch capability's account of a live launch, as `_memory_snapshot` builds it.
const liveLaunch = (session: string, warnings: unknown[], current: Record<string, unknown> | null = null) => ({
  session: session.slice(0, 12), session_id: session, app_id: 4242, warnings, current,
});

const connected = { operation_id: "op-1", state: "connected", session_id: FRESH, message: null, error: null };
const capability = (overrides: Record<string, unknown> = {}) => ({
  ce_ready: true, reason: null, game: { running: true, reason: null },
  observed_proton_tool: { tool_id: "proton-9" }, memory: { live: [liveLaunch(SESSION_A, [payload()])] }, ...overrides,
});
// The restarted session as the backend reports it once the bridge answers.
const runtime = (status: Record<string, unknown> = {}, prepared: string = FRESH) => ({
  connected: true, terminal_reason: null, prepared: { session_id: prepared, table_sha256: TABLE },
  status: { session_id: FRESH, attached: true, table_load_state: "loaded", startup_state: "applied", ...status },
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
  shared.api.getRuntimeStatus.mockResolvedValue(runtime());
  shared.api.startupLeftOn.mockResolvedValue({ table_sha256: TABLE, record_ids: [] });
  shared.api.inspectTableSha.mockResolvedValue({ sha256: TABLE, controls: [] });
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
    expect(mod.parseMemoryWarning(payload())).toMatchObject({ level: "warning", app_id: 4242, session: "762ad5f7aaaa", session_id: SESSION_A, ce_mib: 2562, autoload_enabled: true });
    expect(mod.parseMemoryWarning(payload({ minutes_left: null, autoload_enabled: null }))).toMatchObject({ minutes_left: null, autoload_enabled: null });
    for (const bad of [null, "x", payload({ level: "info" }), payload({ app_id: 0 }), payload({ app_id: 1.5 }), payload({ session: "" })]) {
      expect(mod.parseMemoryWarning(bad)).toBeNull();
    }
    // A number that cannot be a size is dropped rather than drawn; a rate may fall.
    expect(mod.parseMemoryWarning(payload({ ce_mib: -1, rate_mib_per_hour: Number.NaN }))).toMatchObject({ ce_mib: null, rate_mib_per_hour: null });
    expect(mod.parseMemoryWarning(payload({ rate_mib_per_hour: -300 }))).toMatchObject({ rate_mib_per_hour: -300 });
    // A session the backend could not have issued binds no action.
    for (const session_id of [undefined, "", "x".repeat(129), 7]) {
      expect(mod.parseMemoryWarning(payload({ session_id }))).toMatchObject({ session_id: null });
    }
  });

  it("says what is using the memory, how fast, what is left and whether the cheats come back", () => {
    const warning = mod.parseMemoryWarning(payload())!;
    expect(mod.memoryWarningHeading(warning)).toBe("Cheat Engine keeps using more memory");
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
    expect(mod.memoryWarningSummary({ ...warning, ce_mib: null, rate_mib_per_hour: null, available_mib: null })).toEqual({ label: "CE is using a lot of memory", description: "" });
  });

  it("says a launch that stopped growing is holding memory rather than still growing", () => {
    const flat = mod.parseMemoryWarning(payload({ rate_mib_per_hour: 0, minutes_left: null }))!;
    expect(mod.memoryWarningHeading(flat)).toBe("Cheat Engine is holding a lot of memory");
    expect(mod.memoryWarningHeadline(flat)).toBe("Cheat Engine is using 2.5 GB");
    expect(mod.memoryWarningDetail(flat)).toBe(
      "It has grown by 2.3 GB since the table loaded, and is not growing now. "
      + "The device has 7.1 GB of 14.5 GB left. "
      + "When it runs out, the game can be closed or the device can stop responding.",
    );
    expect(mod.memoryWarningToast(flat)).toBe("Cheat Engine is using 2.5 GB. 7.1 GB of memory left. Select this to see what to do.");
    expect(mod.memoryWarningSummary(flat)).toEqual({ label: "CE is using 2.5 GB", description: "Not growing now. 7.1 GB left on the device." });
    // A minutes figure from a falling rate is not a time to running out.
    expect(mod.memoryWarningDetail({ ...flat, rate_mib_per_hour: -50, minutes_left: 12 })).not.toContain("runs out in");
    // Critical names the device only while the device is actually short.
    expect(mod.memoryWarningHeading({ ...flat, level: "critical", available_percent: 6 })).toBe("The device is running out of memory");
    expect(mod.memoryWarningHeading({ ...flat, level: "critical", available_percent: 40 })).toBe("Cheat Engine is holding a lot of memory");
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
    // Critical is a new level: it replaces the warning's dialog rather than stacking.
    emit(payload({ level: "critical", available_mib: 1478, available_percent: 9.9 }));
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

  it("never lets a lower level replace a critical dialog for the same launch", async () => {
    mod.showMemoryWarning(mod.parseMemoryWarning(payload({ level: "critical" }))!);
    expect(mod.showMemoryWarning(mod.parseMemoryWarning(payload())!)).toBe(true);
    expect(mod.showMemoryWarning(mod.parseMemoryWarning(payload())!, true)).toBe(true);
    expect(shared.modals).toHaveLength(1);
    expect(shared.closes[0]).not.toHaveBeenCalled();
    // The warning's own toast, pressed after critical, keeps critical up too:
    // the capability's latest level is critical, so that is what it shows.
    shared.api.getCELaunchCapability.mockResolvedValue(capability({
      memory: { live: [liveLaunch(SESSION_A, [payload(), payload({ level: "critical" })], { ce_mib: 4000 })] },
    }));
    await act(() => mod.openStandingWarning(mod.parseMemoryWarning(payload())!));
    expect(shared.modals).toHaveLength(2);
    render(shared.modals[1]);
    expect(screen.getByText("Cheat Engine is using 3.9 GB and still growing")).toBeTruthy();
    // Another launch's dialog is not held out by this one's level.
    mod.showMemoryWarning(mod.parseMemoryWarning(payload({ session_id: SESSION_B, session: SESSION_B.slice(0, 12) }))!);
    expect(shared.modals).toHaveLength(3);
  });

  it("opens a warning pressed later with the launch's figures as they are now", async () => {
    mod.startMemoryWarningListener();
    emit(payload());
    act(() => shared.closes[0]());
    shared.api.getCELaunchCapability.mockResolvedValue(capability({
      memory: { live: [liveLaunch(SESSION_A, [payload()], { ce_mib: 9251, grown_mib: 9046, rate_mib_per_hour: 0, available_mib: 726, available_percent: 4.9, total_mib: 14798, minutes_left: null })] },
    }));
    await act(async () => { shared.toast.mock.calls[0][0].onClick(); });
    await flush();
    expect(shared.api.getCELaunchCapability).toHaveBeenCalledWith(4242);
    expect(shared.modals).toHaveLength(2);
    render(shared.modals[1]);
    expect(screen.getByText("Cheat Engine is using 9.0 GB")).toBeTruthy();
    expect(screen.getByText(/and is not growing now\. The device has 726 MB of 14\.5 GB left\./)).toBeTruthy();
  });

  it("opens nothing for a warning whose Cheat Engine is gone, even with another one running", async () => {
    // Warned on A; A was restarted and B is now this game's Cheat Engine.
    shared.api.getCELaunchCapability.mockResolvedValue(capability({ memory: { live: [liveLaunch(SESSION_B, [])] } }));
    await act(() => mod.openStandingWarning(mod.parseMemoryWarning(payload())!));
    expect(shared.modals).toHaveLength(0);
    expect(shared.toast.mock.calls.map((call) => call[0].body)).toEqual(["The Cheat Engine that warning was about is no longer running."]);
    // So is one with no session to match, rather than whatever runs now.
    shared.toast.mockReset();
    shared.api.getCELaunchCapability.mockResolvedValue(capability());
    await act(() => mod.openStandingWarning(mod.parseMemoryWarning(payload({ session_id: null }))!));
    expect(shared.modals).toHaveLength(0);
    expect(shared.toast).toHaveBeenCalledTimes(1);
    expect(shared.api.stopCEForGame).not.toHaveBeenCalled();
  });

  it("binds Restart and Stop to the launch warned about, so a replaced one stops nothing", async () => {
    const warning = mod.parseMemoryWarning(payload())!;
    mod.showMemoryWarning(warning);
    mod.showMemoryWarning(mod.parseMemoryWarning(payload({ session_id: SESSION_B, session: SESSION_B.slice(0, 12), level: "critical" }))!);
    // The backend refuses a session that is no longer the owned one.
    const gone = new Error("The Cheat Engine this warning was about is no longer running, so nothing was stopped or started. Open CE Decky to see the one running now.");
    shared.api.stopCEForGame.mockRejectedValue(gone);
    render(shared.modals[0]);
    fireEvent.click(screen.getByText("Restart Cheat Engine"));
    await flush();
    expect(shared.api.stopCEForGame).toHaveBeenLastCalledWith(4242, null, true, SESSION_A);
    expect(shared.api.launchCEForGame).not.toHaveBeenCalled();
    await mod.stopCheatEngine(warning);
    expect(shared.api.stopCEForGame).toHaveBeenCalledTimes(2);
    expect(shared.api.stopCEForGame).toHaveBeenLastCalledWith(4242, null, true, SESSION_A);
    // B's dialog is still up and was never closed by A's actions.
    expect(shared.closes[1]).not.toHaveBeenCalled();
    // A warning that names no session asks the backend for nothing.
    shared.api.stopCEForGame.mockClear();
    await mod.stopCheatEngine({ ...warning, session_id: null });
    await mod.restartCheatEngine({ ...warning, session_id: null });
    expect(shared.api.stopCEForGame).not.toHaveBeenCalled();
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
    expect(shared.api.stopCEForGame).toHaveBeenCalledWith(4242, null, true, SESSION_A);
    expect(shared.api.getCELaunchCapability).toHaveBeenCalledWith(4242);
    expect(shared.api.launchCEForGame).toHaveBeenCalledWith(4242, "proton-9", false);
    expect(shared.api.getRuntimeStatus).toHaveBeenCalledWith(4242);
    expect(shared.api.stopCEForGame.mock.invocationCallOrder[0]).toBeLessThan(shared.api.launchCEForGame.mock.invocationCallOrder[0]);
    expect(shared.toast.mock.calls.map((call) => call[0].body)).toEqual([
      "Restarting Cheat Engine. Any cheats still on are switched off first.",
      "Cheat Engine restarted; the game kept running.",
    ]);
    expect(changed).toHaveBeenCalledWith(4242);
  });

  it("accepts a restart whose startup reports nothing, as with Auto-load off", async () => {
    shared.api.getRuntimeStatus.mockResolvedValue(runtime({ startup_state: null }));
    await mod.restartCheatEngine(mod.parseMemoryWarning(payload({ autoload_enabled: false }))!);
    expect(shared.modals).toHaveLength(0);
    expect(shared.toast.mock.calls.at(-1)![0].body).toBe("Cheat Engine restarted; the game kept running.");
  });

  it.each([
    ["another session", runtime({}, SESSION_B), /could not confirm it is the fresh session/],
    ["a bridge reporting another session", runtime({ session_id: SESSION_B }), /could not confirm it is the fresh session/],
    ["a bridge that is not connected", { ...runtime(), connected: false }, /could not confirm it is the fresh session/],
    ["a table that did not load", runtime({ table_load_state: "failed", table_load_error: "Cheat Engine could not read the table." }), /^Cheat Engine could not read the table\.$/],
    ["a table that did not load, unattached", runtime({ attached: false, table_load_state: "failed", table_load_error: null }), /could not open this table/],
    ["a startup that failed and rolled back", runtime({ startup_state: "failed_rolled_back" }), /saved cheats could not all be switched back on/],
  ])("does not call a restart done for %s", async (_name, status, message) => {
    shared.api.getRuntimeStatus.mockResolvedValue(status);
    await mod.restartCheatEngine(mod.parseMemoryWarning(payload())!);
    expect(shared.toast.mock.calls.map((call) => call[0].body)).not.toContain("Cheat Engine restarted; the game kept running.");
    expect(shared.modals).toHaveLength(1);
    render(shared.modals[0]);
    expect(screen.getByText("Restarting Cheat Engine")).toBeTruthy();
    expect(screen.getByText(message)).toBeTruthy();
  });

  it("waits for a startup still switching cheats on, and says when it outlasts the wait", async () => {
    // The budget is read from the monotonic clock, so that clock is faked too.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    shared.api.getRuntimeStatus.mockResolvedValue(runtime({ startup_state: "pending", startup_completed: 0 }));
    const done = mod.restartCheatEngine(mod.parseMemoryWarning(payload())!);
    await act(async () => { await vi.advanceTimersByTimeAsync(27_000); });
    await done;
    expect(shared.api.getRuntimeStatus.mock.calls.length).toBeGreaterThan(2);
    expect(shared.modals).toHaveLength(0);
    expect(shared.toast.mock.calls.at(-1)![0].body).toBe("Cheat Engine restarted; the game kept running. Your saved cheats are still being switched on.");
  });

  it.each([
    ["exits", { ...runtime({ startup_state: "pending" }), connected: false, terminal_reason: "owned_bridge_process_exited" }, "Cheat Engine stopped before the table finished starting."],
    ["is replaced by a session reporting applied", runtime({ session_id: SESSION_B }, SESSION_B), "Another Cheat Engine took this game over before the table finished starting."],
    ["never opens its table", runtime({ table_load_state: "pending" }), "Cheat Engine is running, but it has not opened the table."],
    ["loses the game, with nothing left to switch on", runtime({ attached: false }), "Cheat Engine is running, but it is not attached to the game."],
    ["stops being answered for", new Error("RPC timed out"), "CE Decky heard nothing from Cheat Engine before the table finished starting."],
  ])("does not call a restart done when Cheat Engine %s while it starts", async (_name, later, message) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    shared.api.getRuntimeStatus.mockResolvedValueOnce(runtime({ startup_state: "pending", table_load_state: "pending" }));
    if (later instanceof Error) shared.api.getRuntimeStatus.mockRejectedValue(later);
    else shared.api.getRuntimeStatus.mockResolvedValue(later);
    const done = mod.restartCheatEngine(mod.parseMemoryWarning(payload())!);
    await act(async () => { await vi.advanceTimersByTimeAsync(28_000); });
    await done;
    expect(shared.toast.mock.calls.map((call) => call[0].body)).not.toContain("Cheat Engine restarted; the game kept running.");
    expect(shared.api.startupLeftOn).not.toHaveBeenCalled();
    render(shared.modals[0]);
    expect(screen.getByText(message)).toBeTruthy();
  });

  it("waits for the table to open before calling a restart with no saved cheats done", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    // Attached before the table opened, with an empty plan that reports applied throughout.
    shared.api.getRuntimeStatus
      .mockResolvedValueOnce(runtime({ table_load_state: "pending" }))
      .mockResolvedValueOnce(runtime({ table_load_state: "pending" }))
      .mockResolvedValue(runtime());
    const done = mod.restartCheatEngine(mod.parseMemoryWarning(payload({ autoload_enabled: false }))!);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    await done;
    expect(shared.api.getRuntimeStatus.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(shared.modals).toHaveLength(0);
    expect(shared.toast.mock.calls.at(-1)![0].body).toBe("Cheat Engine restarted; the game kept running.");
  });

  it("names the cheats the restarted startup left on, read against the restarted table", async () => {
    shared.api.startupLeftOn.mockResolvedValue({ table_sha256: TABLE, record_ids: [12] });
    shared.api.inspectTableSha.mockResolvedValue({ sha256: TABLE, controls: [{ id: 12, description: "Vitals drain", path: ["Script", "Vitals drain"], structure: ["s", "v"] }] });
    await mod.restartCheatEngine(mod.parseMemoryWarning(payload())!);
    expect(shared.api.inspectTableSha).toHaveBeenCalledWith(TABLE, 4242);
    const bodies = shared.toast.mock.calls.map((call) => call[0].body);
    expect(bodies.slice(-2)[0]).toBe("Cheat Engine restarted; the game kept running.");
    expect(bodies.at(-1)).toMatch(/^One more cheat from this table is on: Vitals drain\./);
  });

  it("names nothing left on for a restart that was replaced while it looked, or that is still starting", async () => {
    shared.api.startupLeftOn.mockResolvedValue({ table_sha256: TABLE, record_ids: [12] });
    shared.api.inspectTableSha.mockResolvedValue({ sha256: TABLE, controls: [{ id: 12, description: "Vitals drain", path: ["Vitals drain"], structure: ["v"] }] });
    // The fresh session through the startup, then another one by the time the names are read.
    shared.api.getRuntimeStatus.mockResolvedValueOnce(runtime()).mockResolvedValue(runtime({ session_id: SESSION_B }, SESSION_B));
    await mod.restartCheatEngine(mod.parseMemoryWarning(payload())!);
    expect(shared.api.startupLeftOn).toHaveBeenCalledTimes(1);
    expect(shared.toast.mock.calls.map((call) => call[0].body).join("\n")).not.toContain("cheat from this table is on");
    // Pending: what startup leaves on is not on yet.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    shared.api.startupLeftOn.mockClear();
    shared.api.getRuntimeStatus.mockReset().mockResolvedValue(runtime({ startup_state: "pending", startup_completed: 0 }));
    const done = mod.restartCheatEngine(mod.parseMemoryWarning(payload())!);
    await act(async () => { await vi.advanceTimersByTimeAsync(28_000); });
    await done;
    expect(shared.api.startupLeftOn).not.toHaveBeenCalled();
  });

  it("reports the startup the bridge finishes while it is waited for", async () => {
    vi.useFakeTimers();
    shared.api.getRuntimeStatus
      .mockResolvedValueOnce(runtime({ startup_state: "pending" }))
      .mockResolvedValue(runtime({ startup_state: "applied" }));
    const done = mod.restartCheatEngine(mod.parseMemoryWarning(payload())!);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    await done;
    expect(shared.toast.mock.calls.at(-1)![0].body).toBe("Cheat Engine restarted; the game kept running.");
  });

  it("waits for the restarted Cheat Engine to connect, and says so when it does not", async () => {
    vi.useFakeTimers();
    shared.api.launchCEForGame.mockResolvedValue({ ...connected, state: "starting" });
    shared.api.pollCELaunch
      .mockResolvedValueOnce({ ...connected, state: "running" })
      .mockResolvedValueOnce({ ...connected, state: "failed", error: "The bridge never answered." });
    const done = mod.restartCheatEngine(mod.parseMemoryWarning(payload())!);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    await done;
    expect(shared.api.pollCELaunch).toHaveBeenCalledTimes(2);
    expect(shared.api.getRuntimeStatus).not.toHaveBeenCalled();
    // The failure is a dialog that stays, not a toast that slides away.
    expect(shared.modals).toHaveLength(1);
    render(shared.modals[0]);
    expect(screen.getByText("Restarting Cheat Engine")).toBeTruthy();
    expect(screen.getByText("The bridge never answered.")).toBeTruthy();
  });

  it("does not start Cheat Engine again for a game that is no longer running", async () => {
    shared.api.getCELaunchCapability.mockResolvedValue(capability({ game: { running: false, reason: null } }));
    await mod.restartCheatEngine(mod.parseMemoryWarning(payload())!);
    expect(shared.api.stopCEForGame).toHaveBeenCalledTimes(1);
    expect(shared.api.launchCEForGame).not.toHaveBeenCalled();
    render(shared.modals[0]);
    expect(screen.getByText(/the game is no longer running/)).toBeTruthy();
  });

  it("runs one restart or stop at a time", async () => {
    const warning = mod.parseMemoryWarning(payload())!;
    let release: (value: unknown) => void = () => undefined;
    shared.api.stopCEForGame.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const restart = mod.restartCheatEngine(warning);
    await mod.stopCheatEngine(warning);
    await mod.restartCheatEngine(warning);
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
    expect(shared.api.stopCEForGame).toHaveBeenCalledWith(4242, null, true, SESSION_A);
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

  it("reads the warning that still stands from the launch capability, with its latest figures", () => {
    const live = {
      memory: {
        live: [
          { session: "other", session_id: "o".repeat(64), app_id: 7, warnings: [payload({ level: "critical" })] },
          liveLaunch(SESSION_A, [payload(), payload({ level: "critical", available_mib: 1478 })], { ce_mib: 9251, available_mib: 726, rate_mib_per_hour: 0, minutes_left: null }),
        ],
      },
    } as any;
    expect(mod.standingMemoryWarning(live, 4242, false)).toMatchObject({
      level: "critical", ce_mib: 9251, available_mib: 726, rate_mib_per_hour: 0, minutes_left: null,
      grown_mib: 2357, session: "762ad5f7aaaa", session_id: SESSION_A, autoload_enabled: false,
    });
    expect(mod.standingMemoryWarning(live, 4242, true, SESSION_A)).toMatchObject({ session_id: SESSION_A });
    expect(mod.standingMemoryWarning(live, 4242, true, SESSION_B)).toBeNull();
    // A backend that sends no current figures leaves the warning's own.
    expect(mod.standingMemoryWarning({ memory: { live: [liveLaunch(SESSION_A, [payload()])] } } as any, 4242, true)).toMatchObject({ ce_mib: 2562 });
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
