import { addEventListener, removeEventListener, toaster } from "@decky/api";
import { DialogButton, Focusable, ModalRoot, PanelSection, showModal } from "@decky/ui";

import { getCELaunchCapability, launchCEForGame, pollCELaunch, stopCEForGame } from "./api";
import { ModalActions, modalActionStyle } from "./components/ModalActions";
import { DensePanel, PanelRow, SectionHeading } from "./components/PanelDensity";
import { monotonicNow } from "./elapsed";
import { describeError } from "./errors";
import { showActionFailure } from "./modals/ActionFailureModal";
import { logUi, logUiFailure, logUiWarning } from "./supportLog";
import type { CELaunchCapability, CELaunchStatus, CEMemoryWarningLevel } from "./types";
import { traceUiAction } from "./uiActions";
import { stopLeftChangedNotice } from "./uiModel";
import { useUiSurface } from "./useUiSurface";

/**
 * The warning that Cheat Engine itself is what is eating the device.
 *
 * The backend decides it from its own memory samples and says it once per
 * level per launch, through Decky's event channel, because the panel is
 * usually closed while a game is being played and polling for something that
 * almost never happens would cost an RPC every few seconds for nothing. So
 * this lives beside the support log flush rather than inside the panel: a
 * Steam toast, which Game Mode draws over the running game, and a dialog,
 * which stays until it is answered because a toast slides away before it is
 * read on a handheld.
 *
 * Nothing is done for the user. The dialog offers the remedy - restarting
 * Cheat Engine gives back what it holds while the game keeps running - and
 * the user chooses it.
 */
export const MEMORY_WARNING_EVENT = "ce_memory_warning";

/** How long the toast stays, in milliseconds. */
const TOAST_DURATION_MS = 30_000;
/** The panel's own launch deadline, so a restart from here waits no less. */
const LAUNCH_DEADLINE_MS = 330_000;
const LAUNCH_POLL_INTERVAL_MS = 700;
const LAUNCH_POLL_TIMEOUT_MS = 10_000;

export interface MemoryWarning extends CEMemoryWarningLevel {
  app_id: number;
  /** The launch's session prefix, which is what makes a level once per launch. */
  session: string;
  /** Whether a restart switches the remembered cheats back on; `null` where unread. */
  autoload_enabled: boolean | null;
}

const measured = (value: unknown): number | null => (
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
);

/** The event's payload as this frontend reads it, or `null` for one it cannot. */
export function parseMemoryWarning(value: unknown): MemoryWarning | null {
  if (typeof value !== "object" || value === null) return null;
  const item = value as Record<string, unknown>;
  if (item.level !== "warning" && item.level !== "critical") return null;
  if (typeof item.app_id !== "number" || !Number.isSafeInteger(item.app_id) || item.app_id <= 0) return null;
  if (typeof item.session !== "string" || item.session.length === 0) return null;
  return {
    level: item.level,
    app_id: item.app_id,
    session: item.session,
    ce_mib: measured(item.ce_mib),
    grown_mib: measured(item.grown_mib),
    rate_mib_per_hour: measured(item.rate_mib_per_hour),
    available_mib: measured(item.available_mib),
    total_mib: measured(item.total_mib),
    minutes_left: measured(item.minutes_left),
    autoload_enabled: typeof item.autoload_enabled === "boolean" ? item.autoload_enabled : null,
  };
}

/**
 * The warning that still stands for this game, read from the launch capability.
 *
 * What a panel opened after the event, or a frontend that restarted and
 * missed it, shows. Only a live launch carries one, so it goes away with the
 * Cheat Engine it was about.
 */
export function standingMemoryWarning(
  capability: CELaunchCapability | null | undefined,
  appId: number | null | undefined,
  autoloadEnabled: boolean | null,
): MemoryWarning | null {
  if (appId === null || appId === undefined) return null;
  for (const live of capability?.memory?.live ?? []) {
    if (live.app_id !== appId) continue;
    const levels = (live.warnings ?? []).filter((item) => item.level === "warning" || item.level === "critical");
    const last = levels[levels.length - 1];
    if (!last) continue;
    return parseMemoryWarning({ ...last, app_id: appId, session: live.session, autoload_enabled: autoloadEnabled });
  }
  return null;
}

/** A size in the units a person reads, from MiB. */
export function memoryAmount(mib: number | null): string | null {
  if (mib === null) return null;
  return mib >= 1024 ? `${(mib / 1024).toFixed(1)} GB` : `${Math.round(mib)} MB`;
}

function timeLeft(minutes: number): string {
  if (minutes < 2) return "a minute";
  if (minutes < 90) return `${Math.round(minutes)} minutes`;
  return `${Math.round(minutes / 60)} hours`;
}

/** What is happening, in one line. */
export function memoryWarningHeadline(warning: MemoryWarning): string {
  const size = memoryAmount(warning.ce_mib);
  return size ? `Cheat Engine is using ${size} and still growing` : "Cheat Engine keeps using more memory";
}

/** How fast, how much is left, and what running out does. */
export function memoryWarningDetail(warning: MemoryWarning): string {
  const sentences: string[] = [];
  const grown = memoryAmount(warning.grown_mib);
  const rate = memoryAmount(warning.rate_mib_per_hour);
  if (grown) sentences.push(`It has grown by ${grown} since the table loaded${rate ? `, about ${rate} an hour` : ""}.`);
  const left = memoryAmount(warning.available_mib);
  const total = memoryAmount(warning.total_mib);
  if (left) {
    const runsOut = warning.minutes_left !== null ? `, which at this rate runs out in about ${timeLeft(warning.minutes_left)}` : "";
    sentences.push(`The device has ${left}${total ? ` of ${total}` : ""} left${runsOut}.`);
  }
  sentences.push("When it runs out, the game can be closed or the device can stop responding.");
  return sentences.join(" ");
}

/** What a restart gives back, and whether the cheats come with it. */
export function memoryWarningRemedy(warning: MemoryWarning): string {
  const restart = "Restarting Cheat Engine gives that memory back, and the game keeps running.";
  const cheats = warning.autoload_enabled === true
    ? " It switches back on the cheats Load last table & cheats remembers."
    : warning.autoload_enabled === false
      ? " Load last table & cheats is off for this game, so the cheats you had on stay off until you switch them on again."
      : "";
  return `${restart}${cheats} Stopping it switches your cheats off and leaves the game running without it.`;
}

/**
 * Home's row, which has about twenty characters of label beside its button.
 *
 * The sentence the dialog leads with was cut to "Cheat Engine is using 3…" on
 * the device, which drops the one number the row is there for, so the row says
 * it the way the rest of the panel names Cheat Engine, and puts the rate and
 * what is left in its second line.
 */
export function memoryWarningSummary(warning: MemoryWarning): { label: string; description: string } {
  const size = memoryAmount(warning.ce_mib);
  const rate = memoryAmount(warning.rate_mib_per_hour);
  const left = memoryAmount(warning.available_mib);
  const parts = [rate ? `Growing about ${rate} an hour.` : "Still growing.", left ? `${left} left on the device.` : ""];
  return {
    label: size ? `CE is using ${size}` : "CE keeps growing",
    description: parts.filter(Boolean).join(" "),
  };
}

/** The toast: short enough to be read before it slides away. */
export function memoryWarningToast(warning: MemoryWarning): string {
  const rate = memoryAmount(warning.rate_mib_per_hour);
  const left = memoryAmount(warning.available_mib);
  return `${memoryWarningHeadline(warning)}${rate ? `, about ${rate} an hour` : ""}.`
    + `${left ? ` ${left} of memory left.` : ""} Select this to see what to do.`;
}

function warningFields(warning: MemoryWarning): Record<string, unknown> {
  return {
    app_id: warning.app_id, session: warning.session, level: warning.level,
    ce_mib: warning.ce_mib, rate_mib_per_hour: warning.rate_mib_per_hour,
    available_mib: warning.available_mib, minutes_left: warning.minutes_left,
    autoload_enabled: warning.autoload_enabled,
  };
}

interface ModalProps {
  warning: MemoryWarning;
  onRestart: () => void;
  onStop: () => void;
  onClose: () => void;
}

export function MemoryWarningModal({ warning, onRestart, onStop, onClose }: ModalProps) {
  useUiSurface("MemoryWarningModal");
  const fields = { app_id: warning.app_id, level: warning.level };
  return (
    <ModalRoot onCancel={traceUiAction("memory_warning_modal.on_close", onClose, fields)}>
      <Focusable style={{ minWidth: 440, maxWidth: 680 }}>
        <DensePanel>
          <PanelSection>
            <SectionHeading>{warning.level === "critical" ? "The device is running out of memory" : "Cheat Engine keeps using more memory"}</SectionHeading>
            <PanelRow tone="header" testId="memory-warning-dialog" label={memoryWarningHeadline(warning)} description={memoryWarningDetail(warning)} />
            <PanelRow testId="memory-warning-remedy" label="What to do" description={memoryWarningRemedy(warning)} />
          </PanelSection>
        </DensePanel>
        <ModalActions>
          <DialogButton style={modalActionStyle} preferredFocus onClick={traceUiAction("memory_warning_modal.restart", onRestart, fields)}>Restart Cheat Engine</DialogButton>
          <DialogButton style={modalActionStyle} onClick={traceUiAction("memory_warning_modal.stop", onStop, fields)}>Stop Cheat Engine</DialogButton>
          <DialogButton style={modalActionStyle} onClick={traceUiAction("memory_warning_modal.keep_running", onClose, fields)}>Keep running</DialogButton>
        </ModalActions>
      </Focusable>
    </ModalRoot>
  );
}

// Told whenever this module changes what a panel would show: a warning
// arrived, or Cheat Engine was stopped or started from the dialog. A panel
// that is open re-reads the launch capability; one that is not reads it when
// it next mounts.
type ChangeListener = (appId: number) => void;
const changeListeners = new Set<ChangeListener>();

/** Hear that a game's Cheat Engine or its warning changed, until the returned function is called. */
export function subscribeMemoryWarningChanges(listener: ChangeListener): () => void {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}

function notifyChanged(appId: number): void {
  for (const listener of [...changeListeners]) {
    try {
      listener(appId);
    } catch {
      // One panel failing to re-read does not keep another from being told.
    }
  }
}

// One dialog per warning. The toast's press and Steam's queued dialog can both
// ask for it, and the panel's own row can ask again while it is up.
let openDialog: { key: string; close: () => void } | null = null;

const warningKey = (warning: MemoryWarning) => `${warning.session}:${warning.level}`;

/** Show the dialog for this warning. Returns whether it is up. */
export function showMemoryWarning(warning: MemoryWarning): boolean {
  const key = warningKey(warning);
  if (openDialog?.key === key) return true;
  // A critical level replaces the warning it follows rather than stacking on it.
  openDialog?.close();
  try {
    let handle: { Close: () => void } | null = null;
    const entry = {
      key,
      close: () => {
        if (openDialog === entry) openDialog = null;
        handle?.Close();
      },
    };
    handle = showModal(
      <MemoryWarningModal
        warning={warning}
        onRestart={() => { entry.close(); void restartCheatEngine(warning.app_id); }}
        onStop={() => { entry.close(); void stopCheatEngine(warning.app_id); }}
        onClose={() => {
          logUi("memory_warning.kept_running", warningFields(warning));
          entry.close();
        }}
      />,
    );
    openDialog = entry;
    logUi("memory_warning.dialog_shown", warningFields(warning));
    return true;
  } catch (cause) {
    logUiFailure("memory_warning.dialog_unshown", cause, warningFields(warning));
    return false;
  }
}

// One restart or stop at a time. Two dialogs, or a dialog and a second press
// on the panel's row, must not race each other through stop and start.
let acting = false;

async function stopForWarning(appId: number, action: "restart" | "stop"): Promise<void> {
  // Held like the panel's own Stop: Auto-load does not start this Cheat Engine
  // again by itself, so a panel that is open cannot race the restart below. A
  // press is let past that hold, and the restart's start is a press.
  const result = await stopCEForGame(appId, null, true);
  const quiesce = result.quiesce ?? null;
  logUi("memory_warning.stopped", {
    app_id: appId, action, stopped: result.stopped, recovered: result.recovered,
    quiesce_confirmed: quiesce?.cleanup_confirmed ?? null,
    unsettled: (quiesce?.records_unsettled ?? []).join(",") || null,
  });
  notifyChanged(appId);
  const changed = stopLeftChangedNotice(quiesce);
  if (changed) toaster.toast({ title: "CE Decky", body: changed });
  if (result.recovered && !result.stopped) {
    throw new Error("CE Decky could not prove that the owned Cheat Engine process stopped; the session was left unchanged.");
  }
}

async function pollBounded(operationId: string): Promise<CELaunchStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pollCELaunch(operationId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Cheat Engine launch status did not answer in time.")), LAUNCH_POLL_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function awaitLaunch(started: CELaunchStatus): Promise<CELaunchStatus> {
  let operation = started;
  const deadline = monotonicNow() + LAUNCH_DEADLINE_MS;
  while (["starting", "running"].includes(operation.state) && monotonicNow() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, LAUNCH_POLL_INTERVAL_MS));
    try {
      operation = await pollBounded(operation.operation_id);
    } catch {
      // A lost poll is not a lost launch; the deadline is the limit.
    }
  }
  return operation;
}

/**
 * Stop this game's Cheat Engine and start it again for the same table.
 *
 * The same backend calls the panel's own Stop and Start make, and the start
 * says it was pressed (`automatic` is false), because it was: a game with
 * Auto-load off refuses a start that cannot say so. Which cheats come back is
 * the backend's startup plan, the same one any start of this table uses.
 */
export async function restartCheatEngine(appId: number): Promise<void> {
  if (acting) {
    logUiWarning("memory_warning.action_refused_busy", { app_id: appId, action: "restart" });
    return;
  }
  acting = true;
  try {
    logUi("memory_warning.restart_requested", { app_id: appId });
    toaster.toast({ title: "CE Decky", body: "Restarting Cheat Engine. Any cheats still on are switched off first." });
    await stopForWarning(appId, "restart");
    const capability = await getCELaunchCapability(appId);
    if (!capability.ce_ready) throw new Error(capability.reason || "Cheat Engine is not ready.");
    if (!capability.game?.running) {
      throw new Error(capability.game?.reason || "Cheat Engine was stopped, but the game is no longer running, so it was not started again.");
    }
    const tool = capability.observed_proton_tool?.tool_id ?? null;
    logUi("memory_warning.restart_launch", { app_id: appId, proton: tool });
    const started = await launchCEForGame(appId, tool, false);
    notifyChanged(appId);
    const outcome = await awaitLaunch(started);
    notifyChanged(appId);
    if (outcome.state !== "connected") {
      logUiWarning("memory_warning.restart_not_connected", {
        app_id: appId, state: outcome.state, message: outcome.message, error: outcome.error,
      });
      throw new Error(outcome.error || outcome.message || "Cheat Engine did not connect to the game again.");
    }
    logUi("memory_warning.restarted", { app_id: appId, session: outcome.session_id.slice(0, 12) });
    toaster.toast({ title: "CE Decky", body: "Cheat Engine restarted; the game kept running." });
  } catch (cause) {
    logUiFailure("memory_warning.restart_failed", cause, { app_id: appId });
    if (!showActionFailure("Restarting Cheat Engine", cause)) {
      toaster.toast({ title: "CE Decky", body: describeError(cause) });
    }
  } finally {
    acting = false;
  }
}

/** Stop this game's Cheat Engine, as the panel's own Stop does. */
export async function stopCheatEngine(appId: number): Promise<void> {
  if (acting) {
    logUiWarning("memory_warning.action_refused_busy", { app_id: appId, action: "stop" });
    return;
  }
  acting = true;
  try {
    logUi("memory_warning.stop_requested", { app_id: appId });
    toaster.toast({ title: "CE Decky", body: "Stopping Cheat Engine. Any cheats still on are switched off first." });
    await stopForWarning(appId, "stop");
  } catch (cause) {
    logUiFailure("memory_warning.stop_failed", cause, { app_id: appId });
    if (!showActionFailure("Stopping Cheat Engine", cause)) {
      toaster.toast({ title: "CE Decky", body: describeError(cause) });
    }
  } finally {
    acting = false;
  }
}

// Each level of each launch is announced once by this module, however many
// times the plugin factory that registered it has run.
const announced = new Set<string>();

function onMemoryWarning(payload: unknown): void {
  const warning = parseMemoryWarning(payload);
  if (!warning) {
    logUiWarning("memory_warning.unreadable", {});
    return;
  }
  const key = warningKey(warning);
  if (announced.has(key)) return;
  announced.add(key);
  logUi("memory_warning.received", warningFields(warning));
  notifyChanged(warning.app_id);
  try {
    toaster.toast({
      title: "CE Decky",
      body: memoryWarningToast(warning),
      critical: true,
      duration: TOAST_DURATION_MS,
      onClick: () => {
        logUi("memory_warning.toast_pressed", warningFields(warning));
        showMemoryWarning(warning);
      },
    });
    logUi("memory_warning.toast_shown", warningFields(warning));
  } catch (cause) {
    logUiFailure("memory_warning.toast_unshown", cause, warningFields(warning));
  }
  showMemoryWarning(warning);
}

let registrations = 0;

/**
 * Listen for the backend's memory warning until the returned function is called.
 *
 * Counted, because Decky can run the plugin factory twice for one loaded
 * module, and two listeners would put up two toasts and two dialogs.
 */
export function startMemoryWarningListener(): () => void {
  registrations += 1;
  if (registrations === 1) addEventListener(MEMORY_WARNING_EVENT, onMemoryWarning);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    registrations -= 1;
    if (registrations === 0) removeEventListener(MEMORY_WARNING_EVENT, onMemoryWarning);
  };
}
