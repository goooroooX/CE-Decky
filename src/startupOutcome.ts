import { monotonicNow } from "./elapsed";
import type { RuntimeEnvelope } from "./types";

// What one startup action may take in the bridge before it publishes an
// answer: the wait for its record to appear, the wait for a module it names
// (once across a startup), its own activation and the hold on a refusal, one
// after another, plus a heartbeat. `tests/test_bridge_asset.py` holds it to
// the bridge's own numbers.
export const BRIDGE_STARTUP_ACTION_BUDGET_MS = 26_000;
const STARTUP_OUTCOME_DELAY_MS = 500;

export type StartupOutcome = "applied" | "pending" | "failed";

/**
 * Wait for a started Cheat Engine's startup plan to settle, and say how.
 *
 * Shared by the panel and by anything that starts Cheat Engine while the panel
 * is closed, so both read the same terminal states with the same budget. The
 * caller says how to read the runtime again; the panel's read also publishes
 * what it read.
 */
export async function awaitBridgeStartup(
  connected: RuntimeEnvelope,
  readRuntime: () => Promise<RuntimeEnvelope>,
): Promise<StartupOutcome> {
  // A table can chain many actions, so the budget is per action rather than
  // for the whole startup: every action the bridge finishes is proof it is
  // working rather than stuck, and earns the next one its own budget.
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
  let observed = connected;
  let settled = settledActions(observed);
  let deadline = monotonicNow() + BRIDGE_STARTUP_ACTION_BUDGET_MS;
  for (;;) {
    const state = observed.status?.startup_state;
    // A bridge from before this contract reports nothing. Treating that as a
    // failure would break auto-load for a Cheat Engine still running from
    // before an update, so accept it as the old best-effort behaviour.
    if (state === undefined || state === null || state === "applied") return "applied";
    if (state === "failed" || state === "failed_rolled_back" || state === "failed_partial") return "failed";
    if (monotonicNow() >= deadline) return "pending";
    await new Promise((resolve) => setTimeout(resolve, STARTUP_OUTCOME_DELAY_MS));
    observed = await readRuntime();
    const observedSettled = settledActions(observed);
    if (observedSettled > settled) {
      settled = observedSettled;
      deadline = monotonicNow() + BRIDGE_STARTUP_ACTION_BUDGET_MS;
    }
  }
}
