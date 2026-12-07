import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const shared = vi.hoisted(() => ({
  toast: vi.fn(),
  startupLeftOn: vi.fn(),
}));

vi.mock("../src/api", () => ({ startupLeftOn: shared.startupLeftOn }));
vi.mock("@decky/api", () => ({ toaster: { toast: (data: unknown) => shared.toast(data) } }));

import { announceStartupLeftOn, awaitBridgeStartup, BRIDGE_STARTUP_ACTION_BUDGET_MS, StartupInterrupted } from "../src/startupOutcome";
import type { RuntimeEnvelope, TableControl } from "../src/types";

const SESSION = "a".repeat(64);
const OTHER = "b".repeat(64);
const TABLE = "c".repeat(64);

// A runtime read in the shape `get_runtime_status` returns, for one session.
const envelope = (status: Record<string, unknown> | null = {}, overrides: Record<string, unknown> = {}): RuntimeEnvelope => ({
  prepared: { session_id: SESSION, table_sha256: TABLE },
  status: status === null ? null : { session_id: SESSION, attached: true, table_load_state: "loaded", startup_state: "applied", ...status },
  connected: status !== null,
  terminal_reason: null,
  ...overrides,
} as unknown as RuntimeEnvelope);

const control = (id: number, name: string) => ({ id, description: name, path: [name], structure: [name] } as unknown as TableControl);

beforeEach(() => {
  shared.toast.mockReset();
  shared.startupLeftOn.mockReset().mockResolvedValue({ table_sha256: TABLE, record_ids: [] });
  // The budget is read from the monotonic clock, so that clock is faked too.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Run the wait to its end, letting its timers fire. */
async function settle<T>(wait: Promise<T>, ms = BRIDGE_STARTUP_ACTION_BUDGET_MS + 2_000): Promise<T> {
  const outcome = wait.then((value) => ({ value }), (error: unknown) => ({ error }));
  await vi.advanceTimersByTimeAsync(ms);
  const result = await outcome;
  if ("error" in result) throw result.error;
  return result.value;
}

describe("awaitBridgeStartup", () => {
  it("answers applied for a connected session whose table is open and whose startup applied", async () => {
    const read = vi.fn();
    await expect(settle(awaitBridgeStartup(envelope(), read))).resolves.toBe("applied");
    expect(read).not.toHaveBeenCalled();
  });

  it("keeps a bridge from before startup states working, for its own connected session only", async () => {
    const legacy = envelope({ table_load_state: undefined, startup_state: undefined });
    await expect(settle(awaitBridgeStartup(legacy, vi.fn()))).resolves.toBe("applied");
    // The same silence from another session is no answer about this one.
    const read = vi.fn().mockResolvedValue(envelope({ session_id: OTHER, table_load_state: undefined, startup_state: undefined }));
    await expect(settle(awaitBridgeStartup(envelope({ startup_state: "pending" }), read))).rejects.toMatchObject({ reason: "replaced" });
  });

  it("does not call an empty startup plan applied while the table is still opening", async () => {
    // An empty plan reports applied from the first heartbeat; attached can come first too.
    const read = vi.fn()
      .mockResolvedValueOnce(envelope({ table_load_state: "pending" }))
      .mockResolvedValue(envelope());
    await expect(settle(awaitBridgeStartup(envelope({ table_load_state: "pending" }), read))).resolves.toBe("applied");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("says why when the table the bridge was opening fails", async () => {
    const read = vi.fn().mockResolvedValue(envelope({ table_load_state: "failed", table_load_error: "Cheat Engine refused to open the table" }));
    const wait = settle(awaitBridgeStartup(envelope({ table_load_state: "pending" }), read));
    await expect(wait).rejects.toBeInstanceOf(StartupInterrupted);
    await expect(wait).rejects.toMatchObject({ reason: "table_failed", message: "Cheat Engine refused to open the table" });
  });

  it("says the table never opened rather than that cheats are still coming", async () => {
    const read = vi.fn().mockResolvedValue(envelope({ table_load_state: "pending" }));
    await expect(settle(awaitBridgeStartup(envelope({ table_load_state: "pending" }), read)))
      .rejects.toMatchObject({ reason: "table_unopened" });
  });

  it("ends the wait when the owned Cheat Engine exits or its session goes away", async () => {
    const exited = vi.fn().mockResolvedValue(envelope({ startup_state: "pending" }, { connected: false, terminal_reason: "owned_bridge_process_exited" }));
    await expect(settle(awaitBridgeStartup(envelope({ startup_state: "pending" }), exited)))
      .rejects.toMatchObject({ reason: "ended", message: "Cheat Engine stopped before the table finished starting." });
    const retired = vi.fn().mockResolvedValue(envelope(null, { prepared: null }));
    await expect(settle(awaitBridgeStartup(envelope({ startup_state: "pending" }), retired))).rejects.toMatchObject({ reason: "ended" });
  });

  it("never reports a replacing session's applied as this one's", async () => {
    const read = vi.fn().mockResolvedValue({ ...envelope(), prepared: { session_id: OTHER, table_sha256: TABLE } });
    await expect(settle(awaitBridgeStartup(envelope({ startup_state: "pending" }), read)))
      .rejects.toMatchObject({ reason: "replaced" });
  });

  it("waits through a missed heartbeat, and gives up on a bridge that stays silent", async () => {
    const recovers = vi.fn()
      .mockResolvedValueOnce(envelope(null))
      .mockResolvedValueOnce(envelope({ startup_state: "pending" }, { connected: false }))
      .mockResolvedValue(envelope());
    await expect(settle(awaitBridgeStartup(envelope({ startup_state: "pending" }), recovers))).resolves.toBe("applied");
    const silent = vi.fn().mockResolvedValue(envelope(null));
    await expect(settle(awaitBridgeStartup(envelope({ startup_state: "pending" }), silent)))
      .rejects.toMatchObject({ reason: "unanswered" });
  });

  it("does not call a loaded table with an empty plan applied while Cheat Engine is off the game", async () => {
    const detached = vi.fn().mockResolvedValue(envelope({ attached: false }));
    await expect(settle(awaitBridgeStartup(envelope({ attached: false }), detached)))
      .rejects.toMatchObject({ reason: "detached", message: "Cheat Engine is running, but it is not attached to the game." });
    // Lost during the startup, and not back by the end of the budget.
    const lost = vi.fn().mockResolvedValue(envelope({ attached: false, startup_state: "pending" }));
    await expect(settle(awaitBridgeStartup(envelope({ startup_state: "pending" }), lost))).rejects.toMatchObject({ reason: "detached" });
    // Lost for a moment, and back.
    const back = vi.fn()
      .mockResolvedValueOnce(envelope({ attached: false }))
      .mockResolvedValue(envelope());
    await expect(settle(awaitBridgeStartup(envelope({ startup_state: "pending" }), back))).resolves.toBe("applied");
  });

  it("waits through a runtime read the backend did not answer, and gives up on one that never does", async () => {
    const recovers = vi.fn()
      .mockRejectedValueOnce(new Error("RPC timed out"))
      .mockRejectedValueOnce(new Error("RPC timed out"))
      .mockResolvedValue(envelope());
    await expect(settle(awaitBridgeStartup(envelope({ table_load_state: "pending" }), recovers))).resolves.toBe("applied");
    expect(recovers).toHaveBeenCalledTimes(3);
    const lost = vi.fn().mockRejectedValue(new Error("RPC timed out"));
    await expect(settle(awaitBridgeStartup(envelope({ table_load_state: "pending" }), lost)))
      .rejects.toMatchObject({ reason: "unanswered" });
  });

  it("answers pending for a slow startup, and failed for one that failed", async () => {
    const slow = vi.fn().mockResolvedValue(envelope({ startup_state: "pending", startup_completed: 0 }));
    await expect(settle(awaitBridgeStartup(envelope({ startup_state: "pending", startup_completed: 0 }), slow))).resolves.toBe("pending");
    const failed = vi.fn().mockResolvedValue(envelope({ startup_state: "failed_partial" }));
    await expect(settle(awaitBridgeStartup(envelope({ startup_state: "pending" }), failed))).resolves.toBe("failed");
  });
});

describe("announceStartupLeftOn", () => {
  it("names what the startup left on, and asks nothing more when nothing was", async () => {
    vi.useRealTimers();
    const controls = vi.fn().mockResolvedValue([control(12, "Vitals drain"), control(13, "Other")]);
    await announceStartupLeftOn(7, TABLE, controls);
    expect(controls).not.toHaveBeenCalled();
    expect(shared.toast).not.toHaveBeenCalled();
    shared.startupLeftOn.mockResolvedValue({ table_sha256: TABLE, record_ids: [12] });
    await announceStartupLeftOn(7, TABLE, controls);
    expect(shared.toast).toHaveBeenCalledTimes(1);
    expect(shared.toast.mock.calls[0][0].body).toMatch(/^One more cheat from this table is on: Vitals drain\./);
  });

  it("says nothing about another table, or once the session it is about was replaced", async () => {
    vi.useRealTimers();
    shared.startupLeftOn.mockResolvedValue({ table_sha256: "d".repeat(64), record_ids: [12] });
    await announceStartupLeftOn(7, TABLE, [control(12, "Vitals drain")]);
    shared.startupLeftOn.mockResolvedValue({ table_sha256: TABLE, record_ids: [12] });
    const stillCurrent = vi.fn().mockResolvedValue(false);
    await announceStartupLeftOn(7, TABLE, [control(12, "Vitals drain")], stillCurrent);
    expect(stillCurrent).toHaveBeenCalledTimes(1);
    expect(shared.toast).not.toHaveBeenCalled();
  });
});
