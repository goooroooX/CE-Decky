/**
 * What every part of the panel's workflow suite shares: the backend, Steam and
 * Decky doubles, the fixtures they answer with, and the per-case reset.
 *
 * One file of eleven thousand lines was most of what the component suite cost,
 * because vitest runs files side by side and the cases inside one in order.
 * The parts import this first, so its mocks are registered before anything
 * under test is loaded, and its hooks run around every case of whichever part
 * imports it. Nothing here is a case: the file is not a `.test.tsx`.
 */
import React from "react";
import { readSupportLog, resetSupportLog } from "../src/supportLog";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onFastClock } from "./setup/fastClock";
import { api, steam, modalState, decky, quickAccess, runtimeClient } from "./workflowUi.doubles";

vi.mock("../src/api", () => api);
vi.mock("../src/steam/client", () => steam);
// The refusal's own sentences are real exports the panel reads, so they come
// from the module rather than from a copy that could drift from it.
vi.mock("../src/runtimeClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runtimeClient")>();
  return {
    ...runtimeClient,
    DIFFERENT_BUILD_EXPLANATION: actual.DIFFERENT_BUILD_EXPLANATION,
    EVERY_PATTERN_FOUND: actual.EVERY_PATTERN_FOUND,
    NO_PATTERNS_SCANNED: actual.NO_PATTERNS_SCANNED,
  };
});
vi.mock("@decky/api", async () => {
  // The loader's own hook is state backed, so this stand-in has to re-render
  // the panel when visibility changes: reacting to the panel being shown again
  // is the entire behavior under test.
  const { useSyncExternalStore } = await import("react");
  return {
    FileSelectionType: { FILE: 0 }, definePlugin: (factory: any) => factory, openFilePicker: decky.openFilePicker, toaster: { toast: decky.toast },
    addEventListener: (_event: string, listener: unknown) => listener, removeEventListener: () => undefined,
    useQuickAccessVisible: () => useSyncExternalStore(
      (onChange: () => void) => { quickAccess.listeners.add(onChange); return () => { quickAccess.listeners.delete(onChange); }; },
      () => quickAccess.visible,
    ),
  };
});
vi.mock("@decky/ui", async () => (await import("./deckyUiMock")).deckyUiMock({
  ButtonItem: ({ children, onClick, disabled }: any) => <button disabled={disabled} onClick={onClick}>{children}</button>,
  ConfirmModal: ({ strTitle, strDescription, strOKButtonText, strCancelButtonText, onOK, onCancel }: any) => <div><span>{strTitle}</span><span>{strDescription}</span><button onClick={onOK}>{strOKButtonText}</button><button onClick={onCancel}>{strCancelButtonText}</button></div>,
  DialogButton: ({ children, onClick, disabled, preferredFocus, style }: any) => <button disabled={disabled} data-preferred-focus={preferredFocus} style={style} onClick={onClick}>{children}</button>,
  DropdownItem: ({ label, description, layout, childrenContainerWidth, contextMenuPositionOptions, rgOptions, selectedOption, onChange, disabled }: any) => <label data-layout={layout} data-children-width={childrenContainerWidth}><span>{label}</span>{description ? <span>{description}</span> : null}<select aria-label={label} data-menu-match-width={contextMenuPositionOptions?.bMatchWidth} data-menu-fit-window={contextMenuPositionOptions?.bFitToWindow} data-menu-shift-to-fit={contextMenuPositionOptions?.bShiftToFitWindow} disabled={disabled} value={selectedOption ?? ""} onChange={(event) => onChange?.({ data: event.target.value })}>{rgOptions.map((option: any) => <option key={String(option.data)} value={String(option.data)}>{String(option.label)}</option>)}</select></label>,
  ErrorBoundary: ({ children }: any) => <>{children}</>,
  Field: ({ label, description, children }: any) => <div><span>{label}</span><span>{description}</span>{children}</div>,
  // Forwards its ref and keeps a test id it was given, because Steam's does
  // both: a screen that measures its own window asks for the element through
  // the ref, and a double that dropped it handed the component the shape a host
  // with no layout has rather than the one a device has.
  Focusable: React.forwardRef(({ children, navEntryPreferPosition, ...props }: any, ref: any) => <div ref={ref} data-testid={props["data-testid"] ?? "focusable"} data-flow-children={props["flow-children"]} data-nav-entry={navEntryPreferPosition}>{children}</div>), ModalRoot: ({ children, onCancel }: any) => <div><button aria-label="Controller Back" onClick={onCancel}>Controller Back</button>{children}</div>,
  PanelSection: ({ title, children }: any) => <section aria-label={title || "section"}>{children}</section>, PanelSectionRow: ({ children }: any) => <div>{children}</div>,
  Spinner: () => <span role="progressbar">Loading</span>, Toggle: ({ value, onChange, disabled }: any) => <input data-testid="toggle" type="checkbox" checked={value} disabled={disabled} onChange={(event) => onChange?.(event.target.checked)} />, TextField: (props: any) => <label>{props.label}<input aria-label={props["aria-label"] ?? props.label} placeholder={props.placeholder} value={props.value} disabled={props.disabled} onChange={props.onChange} /></label>,
  ToggleField: ({ label, description, checked, onChange, disabled }: any) => <label>{label}<input aria-label={label} type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange?.(event.target.checked)} />{description}</label>,
  gamepadDialogClasses: { Field: "Field", FieldLabel: "FieldLabel", FieldDescription: "FieldDescription", CompactPadding: "CompactPadding" },
  quickAccessControlsClasses: { PanelSection: "PanelSection" },
  showModal: (node: any) => {
    if (modalState.failTitle !== null && node?.props?.strTitle === modalState.failTitle) {
      modalState.failTitle = null;
      throw new Error("no window could be opened");
    }
    modalState.events.push("show");
    const handle = { Close: vi.fn(() => modalState.events.push("close")) };
    modalState.nodes.push(node);
    modalState.closes.push(handle.Close);
    return handle;
  },
  staticClasses: { Title: "title" },
}));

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

export const SHA = "1".repeat(64);
export const diagnostics = {
  uptime_s: 42.4, log_path: "/logs/ce.log", version: "0.5.1",
  storage: { tables: 2, table_bytes: 4096, profiles: 1, launch_owned_profiles: 0 },
  providers: { fearless: { state: "ready", counters: { searches: 3, results: 12, downloads_succeeded: 1, downloads_failed: 1, bytes_downloaded: 24409, errors: 1 }, last_http_status: 200, last_latency_ms: 812, last_error: null, cooldown_until_epoch_s: 0 } },
  sessions: { apps: [{ app_id: 10, session_count: 2, current_session_id: "abcdef1234", current_error: null, corrupt_entries: 0 }], total_sessions: 2, errors: [] },
  config_state_error: null, table_state_error: "tables unreadable", table_catalog_errors: [],
  profile_state_error: null, provider_state_error: null, session_state_error: null,
  capabilities: { native_extraction: true, shortcuts_vdf: false },
};
export const game = { appId: 10, name: "Game", sortAs: "Game", isShortcut: false };
export const details = { appId: 10, displayName: "Game", shortcutExe: "", isShortcut: false, compatToolName: "proton", compatToolDisplayName: "Proton", compatToolPriority: 1, platforms: ["windows"] };
export const table = { sha256: SHA, filename: "Game.CT", size: 100, table_version: "45", has_lua: false, has_auto_assembler: false, has_embedded_files: false, executable_content: false, entry_count: 1, blob_path: "/managed/Game.CT", available: true, schema_version: 2, origins: [] };
export const inspect = { sha256: SHA, table_version: "45", total_entries: 1, has_lua: false, has_auto_assembler: false, embedded_files: 0, process_candidates: ["game.exe"], controls: [{ id: 7, description: "Health", path: ["Health"], structure: ["Health"], variable_type: "4 Bytes", kind: "value", group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false }], ambiguous_record_ids: [], unsupported_record_id_count: 0 };

export function status(withProfile = true, ceReady = true) {
  return {
    version: "0.5.0", user_home: "/home/deck", managed_root: "/home/deck/.cheat-engine-decky", settings_dir: "/settings", log_dir: "/logs", log_file: "", sevenzip: null,
    ce: { configured: ceReady, valid: ceReady, executable: ceReady ? "/home/deck/CE/Cheat Engine.exe" : null, sha256: ceReady ? "a".repeat(64) : null, version: ceReady ? "7.7" : null, reason: ceReady ? null : "not installed", managed: false, provenance: null },
    tables: withProfile ? [table] : [], profiles: withProfile ? [{ app_id: 10, name: "Game", is_shortcut: false, table_sha256: SHA, target_process: "game.exe", execution_consent_sha256: SHA, startup: [], pinned: [], previous_table_sha256: null, table_history: {}, table_library: [SHA], autoload_enabled: true, remembered: [{ record_id: 7, active: true, value: "100" }] }] : [],
    config_state_reason: null, table_state_reason: null, table_catalog_errors: [], profile_state_reason: null, features: {},
  };
}
export function noRuntime() { return { prepared: null, status: null, next_generation: 1, status_age_ms: null, status_fresh: false, status_clock_skew: false, session_current: false, session_stale_reason: "none", connected: false }; }
export function liveRuntime() { return { prepared: { session_id: "session", app_id: 10, ce_sha256: "a".repeat(64), table_sha256: SHA, descriptor_path: "/d", descriptor_sha256: "d".repeat(64), descriptor_md5: "e".repeat(32), control_path: "/c", status_path: "/s", descriptor_windows_path: "Z:\\d", is_shortcut: false }, status: { session_id: "session", app_id: 10, ce_sha256: "a".repeat(64), table_sha256: SHA, descriptor_sha256: "d".repeat(64), heartbeat_ms: Date.now(), attached: true, target_process: "game.exe", opened_process_id: 42, results: [{ generation: 1, record_id: 7, ok: true, active: true, value: "100", error: null }], processes: [[42, "game.exe"]] }, next_generation: 2, status_age_ms: 0, status_fresh: true, status_clock_skew: false, session_current: true, session_stale_reason: null, connected: true }; }
export const launch = { schema: 2, modes: ["self_test", "attached"], self_test_prefix: "/prefix", operations: [], game: { app_id: 10, running: true, pids: [42], compat_data_path: "/compat", steam_client_install_path: "/steam", wine_prefix: "/compat/pfx", compat_tool_paths: [], conflicting_compat_data_paths: [], conflicting_steam_client_install_paths: [], conflicting_wine_prefixes: [], scanned: 1, reason: null }, compat_data: null, proton_tools: [], reason: null, observed_proton_tool: null, observed_proton_reason: null, ce_executable_sha256: "a".repeat(64), ce_ready: true, recovered: null, recovery_error: null };

export function renderContent() { const plugin = (pluginFactory as any)(); return render(plugin.content); }

/**
 * Press the way to a local file, which is now inside the picker.
 *
 * A quick access panel row carrying a filename has space for two controls, so
 * the panel offers Search and one press for everything else about which table
 * this game runs. Opening a file is one of those, and the picker closes before
 * Decky's own picker opens, because a modal over a modal is a window behind a
 * window. The context modal is recorded rather than mounted here, so this does
 * what its button does.
 */
export async function pressLocalFile() {
  // Pressed once it can be. A press on a Manage the panel still holds disabled
  // while it loads does nothing at all, and on a slow CI runner that was the
  // press this case made, so the picker it waited for never opened. Looked up
  // again on every check rather than held: the Manage drawn while the first
  // status read is in flight is replaced once it lands, and a reference to it
  // stayed disabled after the panel had loaded.
  const manage = await waitFor(() => {
    const button = screen.getByRole("button", { name: "Manage" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    return button;
  }, { timeout: 4000 });
  fireEvent.click(manage);
  // Waited for rather than read once. What the press opens depends on what the
  // panel has finished loading, and a case that opens it while the first status
  // read is still in flight found nothing there and threw - which on CI failed
  // the case and left the file picker's queued answer behind for whichever case
  // ran next to consume.
  const picker = await waitFor(() => {
    const found = [...modalState.nodes].reverse().find((node: any) => node?.props?.onOpenLocalFile);
    if (!found) throw new Error("the table picker did not open");
    return found;
  }, { timeout: 4000 });
  await act(async () => {
    picker.props.onClose();
    picker.props.onOpenLocalFile();
  });
}

/**
 * What a failed press actually put in front of the user.
 *
 * A Steam notification slides away on its own timer and was gone before it
 * could be read, so a failure opens a dialog instead. The notification is still
 * the fallback for a dialog Steam refuses to open.
 */
export function failureShown(): string | null {
  for (let index = modalState.nodes.length - 1; index >= 0; index -= 1) {
    const node = modalState.nodes[index];
    if (node?.type === ActionFailureModal) return String(node.props.message);
  }
  return null;
}

/**
 * Show a cheat row's details.
 *
 * An active record that takes a value already shows them - its editor is not
 * optional - so that row offers a disabled "Less" instead of "More". Waiting
 * for the editor rather than for the button keeps a test honest about which
 * state it is in.
 */
export async function revealDetails(scope: any = screen): Promise<void> {
  const more = scope.queryByRole("button", { name: "More" });
  if (more) { fireEvent.click(more); return; }
  await scope.findByRole("button", { name: "Less" });
}

/** Open Advanced, or Configure cheats once it can be pressed, and return the modal it put up. */
export async function openAdvanced() {
  await screen.findByText("Game.CT");
  fireEvent.click(await screen.findByRole("button", { name: "Advanced…" }));
  return waitFor(() => {
    const node = modalState.nodes.find((item: any) => item.type === AdvancedModal);
    expect(node).toBeTruthy();
    return node;
  });
}
export async function openPicker() {
  await screen.findByText("Game.CT");
  await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
  return waitFor(() => {
    const node = modalState.nodes.find((item: any) => item.type === CheatSelectionModal);
    expect(node).toBeTruthy();
    return node;
  });
}

beforeEach(() => {
  // The panel now remembers an explicit game choice across remounts, so a
  // leftover one would leak into the next case.
  try { window.localStorage.clear(); } catch { /* jsdom always has it */ }
  quickAccess.visible = true; quickAccess.listeners.clear();
  vi.clearAllMocks(); modalState.nodes.length = 0; modalState.closes.length = 0; modalState.events.length = 0; modalState.failTitle = null;
  api.listBlockedTables.mockResolvedValue({ schema: 1, reason: null, tables: [] });
  // Re-established per case, because `clearMocks` clears the calls and leaves
  // the implementation: one case setting a real library would otherwise filter
  // every list after it. The default is the answer that keeps every entry.
  api.readLocalLibrary.mockReset().mockResolvedValue({
    schema: 1, steam_app_ids: [], unstartable_app_ids: [], shortcut_app_ids: [],
    reason: "not read in this test", shortcuts_reason: "not read in this test",
  });
  api.stopCEForGame.mockReset().mockResolvedValue({ stopped: false, recovered: false });
  // Nor a launch unless a case stages one. A bare mock answers `undefined`, and
  // a case that set an answer used to leave it for every case after it, so one
  // that never staged a launch passed only behind one that had.
  api.launchCEForGame.mockReset().mockRejectedValue(new Error("not launched in this test"));
  // No process-table fallback unless a case asks for one: Steam's own list is the ordinary answer.
  api.listRunningAppIds.mockReset().mockRejectedValue(new Error("not read in this test"));
  // What an ordinary startup leaves on that nobody chose: nothing.
  api.startupLeftOn.mockReset().mockResolvedValue({ table_sha256: SHA, record_ids: [] });
  api.revokeTable.mockReset().mockImplementation(async () => {
    const detached = status(true) as any;
    Object.assign(detached.profiles[0], { table_sha256: null, execution_consent_sha256: null,
      autoload_enabled: false, table_history: { [SHA]: { execution_consent: false } } });
    api.getStatus.mockResolvedValue(detached);
    return detached.profiles[0];
  });
  api.completeManagedCEInstall.mockReset().mockRejectedValue(new Error("managed CE setup changed; refresh before completing it"));
  api.getStatus.mockResolvedValue(status(true)); api.getManagedCECapability.mockResolvedValue({ schema: 3, mode: "managed_install", managed_install_available: false, release_manifest_loaded: true, network_download_enabled: true, native_extraction_enabled: false, reason: "No extraction", release: null, operation: null });
  api.getCELaunchCapability.mockResolvedValue(launch); api.getRuntimeStatus.mockResolvedValue(liveRuntime()); api.inspectTableSha.mockResolvedValue(inspect);
  // `clearAllMocks` keeps queued `mockResolvedValueOnce` entries, and a case that
  // queues more than it consumes would otherwise answer the next case's first
  // query. Reset these before re-arming their defaults.
  runtimeClient.queryRuntimeControls.mockReset();
  runtimeClient.queryRuntimeControlsPartial.mockReset();
  // The file picker is the one this caught out: a case that failed before its
  // press consumed the path it queued handed that path to the next case, which
  // then imported a file while proving that a cancelled picker imports nothing.
  // One real failure read as four.
  decky.openFilePicker.mockReset();
  runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results });
  runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] });
  steam.listRunningGames.mockResolvedValue({ available: true, games: [game] }); steam.listInstalledGames.mockResolvedValue([game]); steam.readAppDetails.mockResolvedValue(details);
});
afterEach(() => cleanup());

