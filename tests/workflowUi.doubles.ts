import { vi } from "vitest";

/**
 * The backend, Steam and Decky doubles the panel's workflow suite answers
 * with, apart from the harness that mocks the modules with them: vitest will
 * not export a value made by `vi.hoisted`, and a plain module imported by the
 * harness is in place before any mock factory reads it.
 */
export const api = {
  validateEffectiveStartupPlan: vi.fn(),
  notePanelOpened: vi.fn(),
  associateTable: vi.fn(), blockTable: vi.fn(), deleteTable: vi.fn(), revokeTable: vi.fn(), deleteManagedData: vi.fn(), cancelManagedCEInstall: vi.fn(), clearBlockedTables: vi.fn(),
  clearStartupPreference: vi.fn(), completeManagedCEInstall: vi.fn(), listBlockedTables: vi.fn(), unblockTable: vi.fn(),
  getCELaunchCapability: vi.fn(), getManagedCECapability: vi.fn(), getRuntimeStatus: vi.fn(), getStatus: vi.fn(),
  importCE: vi.fn(), importTable: vi.fn(), inspectTableSha: vi.fn(), inspectTableSource: vi.fn(), launchCEForGame: vi.fn(),
  startupLeftOn: vi.fn(), clearGameRunHolds: vi.fn(),
  listRunningAppIds: vi.fn(), getUpdateBlocker: vi.fn(), startPluginUpdate: vi.fn(), pollPluginUpdate: vi.fn(), cancelPluginUpdate: vi.fn(),
  listTableCode: vi.fn(), readTableCode: vi.fn(), createSupportBundle: vi.fn(),
  // Whether the game's own program still holds what the table scans for, read
  // while Review is being prepared. Resolved with the answer a game this device
  // has never launched gets, which is the ordinary one: nothing was checked, so
  // Review is the screen it always was.
  checkTableScans: vi.fn().mockResolvedValue({
    source: "file", present: [], missing: [], ambiguous: [], not_checked: [], elapsed_ms: 0,
    reason: "this device does not know which program this game runs",
  }),
  // What a game's own installed folder holds, read while Review is being
  // prepared. Resolved rather than bare: Review opens without it, and a
  // rejected read must not be what stops a table being authorized.
  listGameExecutables: vi.fn().mockResolvedValue({
    schema: 3, app_id: 10, install_dir: null, executables: [], truncated: false,
    source: null, declared_reason: null, reason: null, cause: null,
  }),
  // Which of the account's library this device holds, read while the game list
  // is built. The default says it could not be read, which is the answer that
  // keeps every entry: a test about something else must not have its list
  // quietly filtered by this.
  readLocalLibrary: vi.fn().mockResolvedValue({
    schema: 1, steam_app_ids: [], unstartable_app_ids: [], shortcut_app_ids: [],
    reason: "not read in this test", shortcuts_reason: "not read in this test",
  }),
  // The panel hands its record to the backend as it goes, so that the record
  // outlives the renderer it lives in. Mocked resolved rather than bare, so a
  // flush that fires mid-test settles instead of rejecting into the run.
  recordPanelLog: vi.fn().mockResolvedValue({ ok: true, accepted: 0 }),
  pollCELaunch: vi.fn(), pollManagedCEInstall: vi.fn(), prepareSession: vi.fn(), prepareTableCopy: vi.fn(), repairOwnedLaunchState: vi.fn(), repairSessionState: vi.fn(), runSelfTest: vi.fn(), saveProfile: vi.fn(),
  setAutoload: vi.fn(), setExecutionConsent: vi.fn(), setPinnedControl: vi.fn(), setRememberedCheats: vi.fn(), startCESelfTest: vi.fn(),
  startManagedCEInstall: vi.fn(), stopCEForGame: vi.fn(),
};
export const steam = { listInstalledGames: vi.fn(), listRunningGames: vi.fn(), readAppDetails: vi.fn() };
export const modalState = {
  nodes: [] as any[], closes: [] as any[], events: [] as string[],
  /** Title of a window to refuse once, as a window that cannot open does. */
  failTitle: null as string | null,
};
export const decky = { openFilePicker: vi.fn(), toast: vi.fn() };
// Whether Steam is showing the quick-access panel. The panel re-reads the
// authority whenever it comes back into view, which is what makes a mutation
// that landed while this browser view was being recreated visible at all.
export const quickAccess = { visible: true, listeners: new Set<() => void>() };
export const runtimeClient = {
  sendRuntimeCommandAndWait: vi.fn(), applyRuntimeSelection: vi.fn(), deactivateAllActiveControls: vi.fn(),
  queryRuntimeControls: vi.fn(), queryRuntimeControlsPartial: vi.fn(),
  // The read that starts inert scripts first is the partial query here: these
  // tests stage what that query answers, and a plain function survives a reset.
  queryReadingInertScripts: (appId: number, _controls: unknown, recordIds: readonly number[], signal?: AbortSignal) =>
    runtimeClient.queryRuntimeControlsPartial(appId, recordIds, undefined, signal),
  // The product limit is a real export the panel reads, not a mock knob.
  MAX_LIVE_CONTROLS: 512,
  RuntimeOperationError: class RuntimeOperationError extends Error {},
  RuntimeOutcomeUnknownError: class RuntimeOutcomeUnknownError extends Error {},
  RuntimeQueryAbortedError: class RuntimeQueryAbortedError extends Error {},
};
