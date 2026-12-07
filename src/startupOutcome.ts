import { toaster } from "@decky/api";

import { startupLeftOn } from "./api";
import { monotonicNow } from "./elapsed";
import { logUiFailure, logUiWarning } from "./supportLog";
import type { RuntimeEnvelope, TableControl } from "./types";
import { leftOnSentence } from "./uiModel";

// What one startup action may take in the bridge before it publishes an
// answer: the wait for its record to appear, the wait for a module it names
// (once across a startup), its own activation and the hold on a refusal, one
// after another, plus a heartbeat. `tests/test_bridge_asset.py` holds it to
// the bridge's own numbers.
export const BRIDGE_STARTUP_ACTION_BUDGET_MS = 26_000;
const STARTUP_OUTCOME_DELAY_MS = 500;

export type StartupOutcome = "applied" | "pending" | "failed";

/**
 * Why a startup being waited for cannot be reported at all.
 *
 * `ended` and `replaced` are proven: the backend saw the owned Cheat Engine
 * exit, or the game's session is now another one. `unanswered` is a bridge
 * that stopped publishing, or a backend that stopped answering for it, for
 * longer than one action may take. The two table reasons are the bridge's own
 * account of the load it was started for, and `detached` is a Cheat Engine
 * that stayed off the game for that long.
 */
export type StartupInterruption = "ended" | "replaced" | "unanswered" | "table_failed" | "table_unopened" | "detached";

export class StartupInterrupted extends Error {
  readonly reason: StartupInterruption;

  constructor(reason: StartupInterruption, message: string) {
    super(message);
    this.name = "StartupInterrupted";
    this.reason = reason;
  }
}

/** What a started Cheat Engine that could not open its table is told as. */
export const TABLE_NOT_OPENED = "Cheat Engine started and attached to the game, but it could not open this table.";

/**
 * Whether this read is still about `session`, and if not, whether that is proven.
 *
 * `null` is a read that did not arrive, which proves nothing either way.
 */
function sessionVerdict(envelope: RuntimeEnvelope | null, session: string): "current" | "ended" | "replaced" | "unanswered" {
  if (envelope === null) return "unanswered";
  if (envelope.terminal_reason) return "ended";
  if (!envelope.prepared) return "ended";
  if (envelope.prepared.session_id !== session) return "replaced";
  if (envelope.status && envelope.status.session_id !== session) return "replaced";
  if (!envelope.connected || !envelope.status) return "unanswered";
  return "current";
}

const INTERRUPTED: Record<Exclude<StartupInterruption, "table_failed">, string> = {
  ended: "Cheat Engine stopped before the table finished starting.",
  replaced: "Another Cheat Engine took this game over before the table finished starting.",
  unanswered: "CE Decky heard nothing from Cheat Engine before the table finished starting.",
  table_unopened: "Cheat Engine is running, but it has not opened the table.",
  detached: "Cheat Engine is running, but it is not attached to the game.",
};

/**
 * Wait for a started Cheat Engine's table to open and its startup plan to
 * settle, and say how.
 *
 * Shared by the panel and by anything that starts Cheat Engine while the panel
 * is closed, so both read the same terminal states with the same budget. The
 * caller says how to read the runtime again; the panel's read also publishes
 * what it read.
 *
 * Every read is held to the session `connected` was about. A bridge that
 * attached can still be opening its table, and an empty startup plan reports
 * `applied` from its first heartbeat, attached or not, so `applied` is the
 * answer only once the table is open and Cheat Engine is attached to the game.
 * A Cheat Engine that exits, or a session that replaces this one, ends the
 * wait with `StartupInterrupted` rather than with an answer about a startup
 * nobody is running any more; so does a table the bridge could not open. A
 * read the backend did not answer, a missed heartbeat and an attachment lost
 * for a moment are waited through, and end it the same way only if they last
 * until the budget runs out, as does a table still unopened.
 *
 * This is the part of a start that decides whether it may be said to have
 * worked, so a caller must not treat what it throws as advisory.
 */
export async function awaitBridgeStartup(
  connected: RuntimeEnvelope,
  readRuntime: () => Promise<RuntimeEnvelope>,
): Promise<StartupOutcome> {
  const session = connected.prepared?.session_id;
  if (!session) throw new StartupInterrupted("ended", INTERRUPTED.ended);
  // A table can chain many actions, so the budget is per action rather than
  // for the whole startup: every action the bridge finishes is proof it is
  // working rather than stuck, and earns the next one its own budget. The
  // bridge gives up on a table it cannot open well inside one action's budget,
  // so waiting for the table costs no budget of its own.
  //
  // Progress comes from the bridge's own monotonic counter where it publishes
  // one. Counting generation-0 results instead stopped growing after the
  // bridge's 128-result window filled, so a large plan whose later actions
  // needed materialization or async activation looked stalled and was
  // reported pending while it was still advancing.
  const settledActions = (envelope: RuntimeEnvelope) => {
    const published = envelope.status?.startup_completed;
    if (typeof published === "number") return published;
    return (envelope.status?.results ?? []).filter((result) => result.generation === 0).length;
  };
  let observed: RuntimeEnvelope | null = connected;
  let settled = settledActions(connected);
  let deadline = monotonicNow() + BRIDGE_STARTUP_ACTION_BUDGET_MS;
  let unread = 0;
  for (;;) {
    const verdict = sessionVerdict(observed, session);
    if (verdict === "ended" || verdict === "replaced") throw new StartupInterrupted(verdict, INTERRUPTED[verdict]);
    const load = observed?.status?.table_load_state;
    const attached = observed?.status?.attached === true;
    if (verdict === "current") {
      if (load === "failed") {
        throw new StartupInterrupted("table_failed", observed?.status?.table_load_error || TABLE_NOT_OPENED);
      }
      const state = observed?.status?.startup_state;
      if (state === "failed" || state === "failed_rolled_back" || state === "failed_partial") return "failed";
      // A bridge from before this contract reports neither field. Treating
      // that as a failure would break auto-load for a Cheat Engine still
      // running from before an update, so a connected one of this exact
      // session is accepted as the old best-effort behaviour.
      if (attached && load !== "pending" && (state === undefined || state === null || state === "applied")) return "applied";
    }
    if (monotonicNow() >= deadline) {
      if (verdict === "unanswered") throw new StartupInterrupted("unanswered", INTERRUPTED.unanswered);
      if (load === "pending") throw new StartupInterrupted("table_unopened", INTERRUPTED.table_unopened);
      if (!attached) throw new StartupInterrupted("detached", INTERRUPTED.detached);
      return "pending";
    }
    await new Promise((resolve) => setTimeout(resolve, STARTUP_OUTCOME_DELAY_MS));
    try {
      observed = await readRuntime();
    } catch (cause) {
      // A lost reply is not a lost bridge: it is waited through like a missed
      // heartbeat, and only one that lasts the budget ends the wait. Said once
      // per wait, because every half second for the budget would be fifty.
      observed = null;
      unread += 1;
      if (unread === 1) logUiFailure("startup.runtime_unread", cause, { session: session.slice(0, 12) });
      continue;
    }
    const observedSettled = settledActions(observed);
    if (observedSettled > settled) {
      settled = observedSettled;
      deadline = monotonicNow() + BRIDGE_STARTUP_ACTION_BUDGET_MS;
    }
  }
}

/**
 * Name the cheats a successful startup left on that nobody chose.
 *
 * Every path that says a startup succeeded owes this, because what it says is
 * about the cheats the user chose and these are running beside them: a script
 * startup started brought its author's defaults, and the ones whose code was
 * not read as surviving being written off stay on. The backend answers from
 * the same plan the session was prepared from; an answer about another table
 * than the one this path loaded says nothing about it.
 *
 * `controls` is read only when there is something to name, so a caller that
 * has no inspection at hand pays for one only then. `stillCurrent` is asked
 * last, for a caller whose Cheat Engine can be replaced while this is read.
 */
export async function announceStartupLeftOn(
  appId: number,
  tableSha: string,
  controls: readonly TableControl[] | (() => Promise<readonly TableControl[]>),
  stillCurrent: () => Promise<boolean> = async () => true,
): Promise<void> {
  try {
    const answer = await startupLeftOn(appId);
    if (answer.table_sha256 !== tableSha || answer.record_ids.length === 0) return;
    const ids = new Set(answer.record_ids);
    const known = typeof controls === "function" ? await controls() : controls;
    const sentence = leftOnSentence(known.filter((control) => control.id !== null && ids.has(control.id)));
    if (!sentence) return;
    if (!(await stillCurrent())) {
      logUiWarning("startup.left_on_superseded", { app_id: appId, table_sha: tableSha.slice(0, 12) });
      return;
    }
    toaster.toast({ title: "CE Decky", body: sentence });
  } catch (cause) {
    logUiFailure("startup.left_on_unread", cause, { app_id: appId });
  }
}
