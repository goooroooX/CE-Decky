import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@decky/ui", async () => (await import("./deckyUiMock")).deckyUiMock({
  DialogButton: ({ children, onClick, disabled }: any) => <button disabled={disabled} onClick={onClick}>{children}</button>,
  DropdownItem: ({ label }: any) => <div>{label}</div>,
  Focusable: ({ children, onActivate }: any) => <div onClick={() => onActivate?.(new CustomEvent("activate"))}>{children}</div>,
  ModalRoot: ({ children, onCancel }: any) => <div role="dialog"><button onClick={() => onCancel?.()}>controller-back</button>{children}</div>,
  PanelSection: ({ title, children }: any) => <section aria-label={title || "section"}>{children}</section>,
  PanelSectionRow: ({ children }: any) => <div>{children}</div>,
  TextField: ({ label, value }: any) => <label>{label}<input readOnly value={value ?? ""} /></label>,
  ToggleField: ({ label, description, checked, onChange, disabled }: any) => (
    <label>{label}<input aria-label={label} type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange?.(event.target.checked)} />{description}</label>
  ),
}));

vi.mock("@decky/api", () => ({ toaster: { toast: vi.fn() }, callable: () => vi.fn() }));

const openExternalWeb = vi.fn();
vi.mock("../src/externalNavigation", () => ({ openExternalWeb: (url: string) => openExternalWeb(url) }));

import { AdvancedModal } from "../src/modals/AdvancedModal";
import type { PluginUpdateState } from "../src/types";

const SHA = "1".repeat(64);

const updateState = (overrides: Partial<PluginUpdateState> = {}): PluginUpdateState => ({
  current_version: "0.9.27", auto_check: true, latest_version: "0.9.28", update_available: true,
  checked_at: 1_760_000_000, last_error: null, page_url: "https://github.com/x/y/releases/tag/v0.9.28",
  last_result: null, recovery: null, install_supported: true, checking: false, operation: null, ...overrides,
});

function status(preferences: { mascot_visible: boolean } = { mascot_visible: true }) {
  return {
    version: "0.9.27", user_home: "/home/u", managed_root: "/home/u/.ce", settings_dir: "/settings",
    log_dir: "/logs", log_file: "/logs/ce.log", sevenzip: "/usr/bin/7z",
    ce: { configured: true, valid: true, executable: "/ce/ce.exe", sha256: "a".repeat(64), version: "7.7", reason: null, managed: true, provenance: null },
    tables: [], profiles: [], config_state_reason: null, table_state_reason: null,
    profile_state_reason: null, preferences, features: {},
  } as any;
}

function props(overrides: Record<string, unknown> = {}) {
  const callback = () => vi.fn(async () => undefined);
  return {
    status: status(), games: [], selectedGame: null, appDetails: null, inspection: null,
    targetProcess: "", ceLaunch: null, launchProtonToolId: "", runtime: null, selfTest: null, busy: false,
    onRefreshGames: vi.fn(async () => []), onSaveTargetProcess: callback(), onPickCE: callback(),
    onClearCEImport: vi.fn(async () => ({}) as any), onRunSelfTest: vi.fn(async () => ({ ok: true, checks: [] })),
    onLaunchProtonChange: vi.fn(), onRunCELaunchSelfTest: callback(),
    onRefreshRuntime: vi.fn(async () => null), onRefreshProcesses: vi.fn(async () => ({}) as any),
    onRetryAttach: vi.fn(async () => ({}) as any), onRepairSessionState: callback(),
    onRepairOwnedLaunchState: callback(), onRepairProfileState: callback(),
    onClearStartup: vi.fn(async () => 0), onRevokeConsent: callback(),
    onCheckRemoval: vi.fn(async () => ({}) as any), onDeleteManagedData: vi.fn(async () => ({}) as any),
    onLoadDiagnostics: vi.fn(async () => ({}) as any), onCollectSupportBundle: vi.fn(async () => ({}) as any),
    onRefreshAll: vi.fn(async () => ({}) as any), onClose: vi.fn(),
    update: updateState(), onSetUpdateAutoCheck: vi.fn(async (enabled: boolean) => updateState({ auto_check: enabled })),
    onCheckForUpdate: vi.fn(async () => updateState()), onStartUpdate: vi.fn(),
    onSetMascotVisible: vi.fn(async (visible: boolean) => ({ mascot_visible: visible })),
    ...overrides,
  } as any;
}

afterEach(() => { cleanup(); openExternalWeb.mockClear(); });

describe("Advanced, Plugin updates", () => {
  it("states the finding, offers the press and carries the switch", async () => {
    const view = props();
    render(<AdvancedModal {...view} />);
    expect(screen.getByText("v0.9.28 is available")).toBeTruthy();
    const press = screen.getByText("Update to v0.9.28");
    // The colour is on a box around the control rather than on the control, so
    // Steam's own focused appearance still wins while the ring is on it, and
    // nothing here depends on how Steam's own button treats a className.
    expect(press.closest(".ce-decky-update")).toBeTruthy();
    fireEvent.click(press);
    expect(view.onStartUpdate).toHaveBeenCalledTimes(1);
    // With the version this screen is showing, because this screen keeps its
    // own snapshot and the panel behind it is never re-rendered from it.
    // With the view it was pressed from, whose notes the confirmation shows.
    expect(view.onStartUpdate).toHaveBeenCalledWith("0.9.28", expect.objectContaining({ latest_version: "0.9.28" }));

    fireEvent.click(screen.getByText("Check now"));
    await waitFor(() => expect(view.onCheckForUpdate).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByLabelText("Check for updates automatically"));
    await waitFor(() => expect(view.onSetUpdateAutoCheck).toHaveBeenCalledWith(false));
  });

  it("states a finding it will not offer to install here", () => {
    render(<AdvancedModal {...props({ update: updateState({ install_supported: false }) })} />);
    // The finding is still stated, and the press that would certainly fail is not.
    expect(screen.getByText("v0.9.28 is available")).toBeTruthy();
    expect(screen.queryByText("Update to v0.9.28")).toBeNull();
    expect(screen.getByText("Automatic installation is unavailable here")).toBeTruthy();
  });

  it("says a finding is older than the last attempt when nothing has answered since", () => {
    // A device that has been unable to reach GitHub for a week still has a real
    // finding, and the date beside it is the last check that answered. Showing
    // only those two read as an offer confirmed on that date, with no sign that
    // every attempt since had failed.
    render(<AdvancedModal {...props({
      update: updateState({ checked_at: 1_760_000_000, last_error: "GitHub is rate limiting this device" }),
    })} />);
    // Named as something found then, not as the state of the project now: the
    // newest thing this device knows is that the latest check did not finish.
    expect(screen.getByText("v0.9.28 was found on 2025-10-09")).toBeTruthy();
    expect(screen.getByText(/This device is on v0\.9\.27\./).textContent)
      .toContain("The latest check did not finish");
    // And the attempt that did not is a row of its own: appended to the line
    // above it would sit past the end of a line that is cut to one.
    const failure = screen.getByTestId("update-check-failed");
    expect(failure.textContent).toContain("The last check did not finish");
    expect(failure.textContent).toContain("GitHub is rate limiting this device");
  });

  it("never reads a check that did not finish as being up to date", () => {
    render(<AdvancedModal {...props({
      update: updateState({ update_available: false, latest_version: "0.9.27", last_error: "GitHub is rate limiting this device" }),
    })} />);
    expect(screen.queryByText(/is up to date/)).toBeNull();
    expect(screen.getByTestId("update-check-failed").textContent).toContain("rate limiting");
  });

  it("names the kept file and the release page after a failed install", () => {
    const kept = "/home/u/CE-Decky-update.zip";
    render(<AdvancedModal {...props({
      update: updateState({
        update_available: false, latest_version: "0.9.27",
        last_result: { attempt: "a", version: "0.9.28", ok: false, error: "Decky refused the install", archive_kept_at: kept, at: 2, restart_requested: false },
        recovery: { attempt: "a", version: "0.9.28", sha256: "b".repeat(64), path: kept },
      }),
    })} />);
    // What failed, said once and in whole sentences.
    expect(screen.getByTestId("update-manual-route").textContent)
      .toContain("Decky refused the install.");
    // And the file, as its own fact: it names the release it actually is, not
    // the version of whatever failed most recently.
    const recovery = screen.getByTestId("update-recovery");
    expect(recovery.textContent).toContain("v0.9.28 is saved for a manual install");
    expect(recovery.textContent).toContain(kept);
    fireEvent.click(screen.getByText("Release page"));
    expect(openExternalWeb).toHaveBeenCalledWith("https://github.com/x/y/releases/tag/v0.9.28");
  });

  it("says what was seen of Decky's loader beside an update that worked", () => {
    // The install landed, so this is a success; the loader the restart was not
    // asked of may still take the device down, which is what the user is told.
    const warning = "Decky's loader exited while CE Decky was being updated, so CE Decky stopped asking it anything."
      + " If the device slows down or stops responding, restart it.";
    render(<AdvancedModal {...props({
      update: updateState({
        update_available: false, latest_version: "0.9.28",
        last_result: { attempt: "a", version: "0.9.28", ok: true, error: null, archive_kept_at: null, at: 2, restart_requested: false, loader_incident: warning },
      }),
    })} />);
    const row = screen.getByTestId("update-last-result");
    expect(row.textContent).toContain("Updated to v0.9.28");
    expect(row.textContent).toContain("restart it.");
    expect(row.textContent).not.toContain("this is the version that came back");
    expect(screen.queryByTestId("update-manual-route")).toBeNull();
  });

  it("keeps the ordinary line for an update that worked with nothing to report", () => {
    render(<AdvancedModal {...props({
      update: updateState({
        update_available: false, latest_version: "0.9.28",
        last_result: { attempt: "a", version: "0.9.28", ok: true, error: null, archive_kept_at: null, at: 2, restart_requested: null },
      }),
    })} />);
    expect(screen.getByTestId("update-last-result").textContent).toContain("this is the version that came back");
  });

  it("keeps offering a saved release when a later attempt failed before it verified anything", () => {
    // Two facts with two lifetimes. The newer failure is what the last update
    // did; the file from before it is still the only thing to install by hand.
    render(<AdvancedModal {...props({
      update: updateState({
        last_result: { attempt: "b", version: null, ok: false, error: "this is already the newest release", archive_kept_at: null, at: 3, restart_requested: false },
        recovery: { attempt: "a", version: "0.9.28", sha256: "c".repeat(64), path: "/home/u/CE-Decky-update.zip" },
      }),
    })} />);
    expect(screen.getByTestId("update-manual-route").textContent).toContain("This is already the newest release.");
    expect(screen.getByTestId("update-recovery").textContent).toContain("v0.9.28 is saved for a manual install");
  });

  it("carries the mascot switch and reports what the press stored", async () => {
    const view = props({ status: status({ mascot_visible: true }) });
    render(<AdvancedModal {...view} />);
    const toggle = screen.getByLabelText("Show the mascot") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    await waitFor(() => expect(view.onSetMascotVisible).toHaveBeenCalledWith(false));
    await waitFor(() => expect((screen.getByLabelText("Show the mascot") as HTMLInputElement).checked).toBe(false));
  });
});

describe("Advanced, a check run from this screen", () => {
  it("offers the version it has just found rather than the one the panel knew", async () => {
    // The panel had nothing to offer when this screen opened. Check now finds a
    // release, and the press has to carry that version: taking the panel's copy
    // opened a confirmation for an older version, or opened nothing at all.
    const view = props({
      update: updateState({ update_available: false, latest_version: "0.9.27" }),
      onCheckForUpdate: vi.fn(async () => updateState({ latest_version: "0.9.29", update_available: true })),
    });
    render(<AdvancedModal {...view} />);
    expect(screen.queryByText(/Update to v/)).toBeNull();

    fireEvent.click(screen.getByText("Check now"));
    await waitFor(() => expect(screen.getByText("Update to v0.9.29")).toBeTruthy());
    fireEvent.click(screen.getByText("Update to v0.9.29"));
    // With the view it was pressed from, whose notes the confirmation shows.
    expect(view.onStartUpdate).toHaveBeenCalledWith("0.9.29", expect.objectContaining({ latest_version: "0.9.29" }));
  });

  it("can still be pressed while a check the plugin started is running", async () => {
    // This screen opens with one copy of the state and is never re-rendered
    // from the panel, so a snapshot saying a check is running was a control
    // that stayed dead for as long as the screen was open. The press joins the
    // check that is already out.
    const view = props({
      update: updateState({ checking: true, update_available: false, latest_version: null, checked_at: null }),
      onCheckForUpdate: vi.fn(async () => updateState({ checking: false })),
    });
    render(<AdvancedModal {...view} />);
    const press = screen.getByText("Check now") as HTMLButtonElement;
    expect(press.disabled).toBe(false);
    fireEvent.click(press);
    await waitFor(() => expect(screen.getByText("v0.9.28 is available")).toBeTruthy());
  });
});
