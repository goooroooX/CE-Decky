import { logUi, logUiWarning } from "./supportLog";
import { confirmTableWorking, getRuntimeStatus, writeRuntimeCommands } from "./api";
import type { RuntimeEnvelope, RuntimeResult, TableControl } from "./types";
import { displayableControlValue, inertScriptsToStart, sameWrittenValue } from "./uiModel";
import { describeError, leadWithCause } from "./errors";
import { isPreCommitRefusal } from "./durableWrite";
import { monotonicNow } from "./elapsed";

export interface RuntimeCommandSpec {
  kind: string;
  record_id?: number | null;
  value?: string | null;
  target_pid?: number | null;
}

export interface RuntimeBatchResult {
  envelope: RuntimeEnvelope;
  results: RuntimeResult[];
}

export interface DeactivateAllResult {
  queried: number;
  active: number;
  deactivated: number;
  /** The exact records this call switched off, so the caller remembers only those. */
  deactivatedIds: readonly number[];
  /** Records already off that still held their on key, written back to their off key. */
  corrected: number;
  correctedIds: readonly number[];
  /** Every record written to its off key that read it straight afterwards. */
  writtenOffIds: readonly number[];
  /**
   * Switches that did not read their off key after it was written, and what to
   * say about the first. Handed back rather than thrown, because everything
   * else is off by then and the caller still has that to remember.
   */
  notPutBack?: { recordIds: readonly number[]; error: RuntimeOperationError };
  envelope: RuntimeEnvelope;
}

export interface RuntimeDesiredState {
  record_id: number;
  active: boolean | null;
  value: string | null;
  /**
   * Where the record sits in the table (`TableControl.structure`), used only to
   * order parents before children and to know which record a script creates.
   */
  structure?: readonly string[];
  /** Human name for this record, used in any message the user has to read. */
  label?: string;
  /**
   * The two keys a switch record's toggle writes, when this record is one.
   *
   * Present, `active` decides the value and `value` is ignored: the record's
   * list is the switch, so on writes one key and off writes the other. Off has
   * to write: releasing the freeze on a record still holding its on value
   * leaves the cheat running in the game under a switch that says it is off.
   */
  switch_values?: { on: string; off: string };
  /**
   * Whether CE Decky asked for this record rather than the user.
   *
   * A table's script declares its own flags as on, so switching the script on
   * for one cheat brings the rest with it, and the press writes each of those
   * to its off key. They are ordinary desired states and are held to the same
   * read-back as everything else - a flag that would not go down is a cheat
   * running that nobody asked for. What it changes is the sentence: a reader
   * met a bare flag name they had never seen, reported as having kept no
   * readable value, from a press where they switched nothing on.
   */
  held_off?: boolean;
  /**
   * Scripts this call switches on that must have run before this record is
   * read for its value and written: the ones around it, and the one that
   * allocates it where the table files the record elsewhere, which neither its
   * depth nor its place orders. Named by the caller, because only a script is
   * waited for, and a place does not say what kind of record sits there. A
   * record switched off here is released without waiting; only its write waits.
   */
  after?: readonly number[];
  /**
   * The script that allocates this record's address, where the table files the
   * record outside it. Switched off in one call, the record goes first: its
   * off key can only be written while its script runs.
   */
  before?: number;
  /**
   * Records that must already be on when this value is written, read in the
   * same query that precedes every write: the record itself for a value edit
   * on a cheat that is on, and the scripts it belongs to for a setting of
   * running scripts. One that has since gone off refuses the whole call before
   * anything is sent, because the value would freeze nothing, or land on an
   * address its script no longer holds.
   */
  requires_active?: readonly number[];
  /**
   * For a record switched off: the scripts that hold its address, all of them,
   * or any one where which of them does is not known. Read in that same query.
   * With its memory gone the record is only released: what it reads is nothing
   * or somebody else's, so nothing is written there and nothing is owed.
   */
  stands_on?: { scripts: readonly number[]; any: boolean };
}

export class RuntimeOperationError extends Error {
  envelope: RuntimeEnvelope | null;
  /**
   * Cheat Engine ran the cheat and it came straight back off.
   *
   * This is the one runtime failure that is about the table rather than about
   * the session, so it is the one a caller can act on: it is what a table
   * written for a different build of the game does, every time, and the panel
   * offers to stop using that table because of it. A game that closed while the
   * cheat was switching on counts too: the cheat may be what closed it.
   */
  tableRefused: boolean;

  constructor(message: string, envelope: RuntimeEnvelope | null = null, tableRefused = false) {
    super(message);
    this.name = "RuntimeOperationError";
    this.envelope = envelope;
    this.tableRefused = tableRefused;
  }
}

/** A command was accepted durably but its result has not arrived yet. */
export class RuntimeOutcomeUnknownError extends RuntimeOperationError {
  readonly pendingGenerations: readonly number[];

  constructor(message: string, envelope: RuntimeEnvelope, pendingGenerations: readonly number[]) {
    super(message, envelope);
    this.name = "RuntimeOutcomeUnknownError";
    this.pendingGenerations = pendingGenerations;
  }
}

/**
 * How many controls one live operation may address.
 *
 * The static inspector accepts up to 100k entries, which is the right ceiling
 * for a parser but not for a Game Mode workflow: each 64-command batch is a
 * status read, a durable write and acknowledgement polling, so the parser
 * ceiling alone is over 1500 sequential round-trips for a single snapshot. This
 * is the product limit, chosen so a full refresh stays inside a controller
 * latency budget rather than taking minutes.
 */
export const MAX_LIVE_CONTROLS = 512;

const ACK_POLL_INTERVAL_MS = 125;
// What one command may take in the bridge before its answer is published: a
// tick to pick it up, an asynchronous activation held for up to
// `MAX_ACTIVATION_WAIT_TICKS`, a refusal held for `REFUSAL_GRACE_TICKS` while
// the game is asked about, then the next heartbeat. `tests/test_bridge_asset.py`
// holds it to the bridge's own numbers.
//
// It bounds one command, never a batch. The bridge answers a batch one command
// after another, publishing what it has answered before each switch it starts
// and starting none that could hold its callback while a refusal waits to be
// answered, and every answer earns the next command this budget again, as
// Auto-load's startup wait does: a
// refused cheat takes about a second and a half, so a fixed wait for the whole
// batch reported eight refusals in one Apply as a batch still pending, every
// time the user pressed Apply again.
const BRIDGE_COMMAND_BUDGET_MS = 12_000;
// Counted in polls rather than on a clock, so no clock correction can stretch or
// cut it. Every poll but the first after a write follows a wait of at least the
// interval, so one poll more than the budget holds intervals is at least the
// budget, whichever poll the silence starts at.
const ACK_IDLE_POLLS = Math.ceil(BRIDGE_COMMAND_BUDGET_MS / ACK_POLL_INTERVAL_MS) + 1;
const BUDGET_SECONDS = Math.round(BRIDGE_COMMAND_BUDGET_MS / 1000);
// Cheat Engine builds a script's records after the script runs, so the first
// query after an activation can legitimately still find nothing.
const MATERIALIZATION_ATTEMPTS = 6;
const MATERIALIZATION_DELAY_MS = 250;
const COMMAND_BATCH_SIZE = 64;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

// How long a press waits for a bridge that is busy rather than gone before it
// reports the silence. The bridge's own bounded allowance for an asynchronous
// activation is ten seconds and a synchronous one blocks its timer for as long
// as Cheat Engine takes to assemble and inject, so a press arriving during
// either used to be refused outright three seconds in.
const BUSY_BRIDGE_WAIT_MS = 12_000;
const BUSY_BRIDGE_POLL_MS = 250;

/**
 * The current envelope, having given a busy bridge a bounded moment to answer.
 *
 * Nothing here is fail-open: it returns whatever it last read, and the caller
 * still refuses to issue a command against an envelope that is not connected.
 * The wait only exists so that the refusal describes a bridge that is actually
 * gone rather than one that was in the middle of running a script.
 */
async function readConnectedEnvelope(appId: number): Promise<RuntimeEnvelope> {
  const deadline = monotonicNow() + BUSY_BRIDGE_WAIT_MS;
  let envelope = await getRuntimeStatus(appId);
  while (!envelope.connected && bridgeMayStillBeWorking(envelope, appId) && monotonicNow() < deadline) {
    await delay(BUSY_BRIDGE_POLL_MS);
    envelope = await getRuntimeStatus(appId);
  }
  return envelope;
}

/**
 * Why this envelope is not a connected bridge, in the user's terms, or `null`.
 *
 * There are four different things a disconnected bridge can be and the screen
 * used to say the same sentence for all of them: no session at all, a session
 * whose state cannot be read, a Cheat Engine that has exited, and a Cheat
 * Engine that is alive and has simply not written a heartbeat for a moment.
 * Only the third is a session that is over, and only the fourth is worth
 * waiting for, so a reader who is told "disconnected or its heartbeat is stale"
 * cannot tell whether to start the game again or to press the same button once
 * more. The backend already distinguishes all four; this is what carries that
 * distinction to the person reading it.
 */
function disconnectedReason(envelope: RuntimeEnvelope): string | null {
  if (envelope.status_unreadable || envelope.session_state_reason) {
    return `This game's runtime session state cannot be read: ${envelope.session_state_reason ?? "the bridge's own status file does not parse"}. Repair it under Advanced.`;
  }
  if (!envelope.prepared) {
    return envelope.session_stale_reason
      ?? "No Cheat Engine session is prepared for this game. Start Cheat Engine for this table first.";
  }
  if (envelope.terminal_reason === "owned_bridge_process_exited") {
    return "Cheat Engine has exited, so this table is no longer loaded. Start it again for this game.";
  }
  if (!envelope.session_current) {
    return envelope.session_stale_reason ?? "This game's prepared session is no longer the current one.";
  }
  if (!envelope.status) {
    return "Cheat Engine has not reported its state for this session yet.";
  }
  if (envelope.status_clock_skew) {
    return "Cheat Engine's last heartbeat is dated in the future, so its age cannot be judged. This device's clock changed while the session was running.";
  }
  if (!envelope.status_fresh) {
    const seconds = typeof envelope.status_age_ms === "number" ? Math.round(envelope.status_age_ms / 1000) : null;
    return `Cheat Engine has not answered for ${seconds === null ? "some time" : `${seconds}s`}. It stops answering while it runs the table's own script, so this is usually worth one more press; if it keeps saying this, Cheat Engine is no longer running.`;
  }
  if (!envelope.connected) return "The resident bridge is not connected for this session.";
  return null;
}

/**
 * Whether the bridge is merely not answering right now, rather than gone.
 *
 * Cheat Engine's heartbeat is written from a timer on the same thread that runs
 * a table's Auto Assembler and Lua, so a script that takes longer than the
 * heartbeat's own three seconds to assemble and inject stops the heartbeat for
 * exactly as long as it runs. That is a bridge doing what it was asked to do,
 * and treating it as a bridge that has gone is what turned "switch this cheat
 * on" into "Resident bridge is disconnected" on tables whose scripts are large.
 *
 * This never authorizes a write: a command is still only issued against a
 * connected envelope. It authorizes waiting for one.
 */
function bridgeMayStillBeWorking(envelope: RuntimeEnvelope, appId: number): boolean {
  return Boolean(
    // Only ever a reason to wait, never a way past a check: an envelope that is
    // connected is judged by the identity comparison in full, exactly as
    // before.
    !envelope.connected
    && envelope.prepared
    && envelope.status
    && envelope.session_current
    && !envelope.status_unreadable
    && !envelope.session_state_reason
    && !envelope.status_clock_skew
    && !envelope.terminal_reason
    && envelope.prepared.app_id === appId
    && envelope.status.app_id === appId
    && envelope.prepared.session_id === envelope.status.session_id
    && envelope.prepared.table_sha256 === envelope.status.table_sha256
    && envelope.prepared.ce_sha256 === envelope.status.ce_sha256
    && envelope.prepared.descriptor_sha256 === envelope.status.descriptor_sha256,
  );
}

function assertConnected(envelope: RuntimeEnvelope, appId: number): void {
  if (!envelope.connected || !envelope.prepared || !envelope.status) {
    throw new Error(disconnectedReason(envelope) ?? "Resident bridge is disconnected or its heartbeat is stale.");
  }
  if (!envelope.session_current || envelope.prepared.app_id !== appId || envelope.status.app_id !== appId) {
    throw new Error("Runtime session identity is stale or does not match the selected AppID.");
  }
  if (
    envelope.prepared.session_id !== envelope.status.session_id
    || envelope.prepared.table_sha256 !== envelope.status.table_sha256
    || envelope.prepared.ce_sha256 !== envelope.status.ce_sha256
    || envelope.prepared.descriptor_sha256 !== envelope.status.descriptor_sha256
  ) {
    throw new Error("Runtime bridge identity does not match the prepared exact session.");
  }
}

/**
 * The same exact session, still. `allowBusy` waits out a silent heartbeat.
 *
 * Identity is compared either way: what `allowBusy` permits is a bridge that
 * has not written for a moment, never a different session, a different table or
 * a Cheat Engine that is proven gone.
 */
function assertSameSession(before: RuntimeEnvelope, after: RuntimeEnvelope, appId: number, allowBusy = false): void {
  if (!(allowBusy && bridgeMayStillBeWorking(after, appId))) {
    try {
      assertConnected(after, appId);
    } catch (cause) {
      throw new RuntimeOperationError(
        describeError(cause),
        after,
      );
    }
  }
  if (
    before.prepared?.session_id !== after.prepared?.session_id
    || before.prepared?.table_sha256 !== after.prepared?.table_sha256
    || before.prepared?.ce_sha256 !== after.prepared?.ce_sha256
    || before.prepared?.descriptor_sha256 !== after.prepared?.descriptor_sha256
  ) {
    throw new RuntimeOperationError(
      "Runtime session changed while waiting for bridge acknowledgement.",
      after,
    );
  }
}

function resultsForCommands(
  envelope: RuntimeEnvelope,
  commands: ReadonlyArray<{ generation: number; record_id?: number | null }>,
): RuntimeResult[] | null {
  const results = envelope.status?.results ?? [];
  const byGeneration = new Map<number, RuntimeResult>();
  for (const result of results) byGeneration.set(result.generation, result);
  const selected: RuntimeResult[] = [];
  for (const command of commands) {
    const result = byGeneration.get(command.generation);
    if (!result) return null;
    const expectedRecordId = command.record_id ?? null;
    if (result.record_id !== expectedRecordId) {
      throw new RuntimeOperationError(
        `Resident bridge acknowledgement identity mismatch for generation ${command.generation}.`,
        envelope,
      );
    }
    selected.push(result);
  }
  return selected;
}

// One batch at a time per game. Each batch claims the next generation from
// the control log it read, so two in flight at once claimed the same one and
// the backend refused the second as stale: a press made while the panel was
// reading its live state in the background was lost. Batches queue in order,
// and a multi-batch read takes its place again for each batch, so a press waits
// for at most the one batch already sent.
const runtimeLanes = new Map<number, Promise<void>>();

function inRuntimeLane<T>(appId: number, work: () => Promise<T>): Promise<T> {
  const previous = runtimeLanes.get(appId) ?? Promise.resolve();
  const run = previous.then(work);
  const settled = run.then(() => undefined, () => undefined);
  runtimeLanes.set(appId, settled);
  void settled.then(() => {
    if (runtimeLanes.get(appId) === settled) runtimeLanes.delete(appId);
  });
  return run;
}

/** How many generations this session has issued that the bridge has not answered. */
function unansweredCommands(envelope: RuntimeEnvelope): number {
  const answered = envelope.answered_generation;
  const next = envelope.next_generation;
  if (typeof answered !== "number" || typeof next !== "number") return 0;
  return Math.max(0, next - 1 - answered);
}

/** The highest generation from `first` to `last` this envelope answers, or `first - 1`. */
function highestAnsweredIn(envelope: RuntimeEnvelope, first: number, last: number): number {
  let highest = first - 1;
  for (const result of envelope.status?.results ?? []) {
    if (result.generation >= first && result.generation <= last && result.generation > highest) highest = result.generation;
  }
  return highest;
}

/**
 * Wait for Cheat Engine to finish the batch before this one.
 *
 * The live writer takes a batch only when it starts right after the last
 * generation the bridge answered. A press made while an earlier batch was still
 * running, and the read that follows a batch given up on, were refused at once
 * with "wait for exact bridge acknowledgement", so the panel could not even see
 * what the earlier batch had done. Every answer earns the rest another budget;
 * nothing has been written here, so giving up is a plain refusal.
 */
async function waitForEarlierCommands(appId: number, before: RuntimeEnvelope): Promise<void> {
  let envelope = before;
  let answered = envelope.answered_generation ?? 0;
  let idlePolls = 0;
  logUi("runtime.awaiting_earlier_commands", { app_id: appId, unanswered: unansweredCommands(envelope) });
  for (;;) {
    await delay(ACK_POLL_INTERVAL_MS);
    try {
      envelope = await getRuntimeStatus(appId);
    } catch (cause) {
      throw new RuntimeOperationError(describeError(cause), envelope);
    }
    try {
      assertSameSession(before, envelope, appId, true);
    } catch (cause) {
      if (cause instanceof RuntimeOperationError) throw cause;
      throw new RuntimeOperationError(describeError(cause), envelope);
    }
    const unanswered = unansweredCommands(envelope);
    if (unanswered === 0) return;
    const now = envelope.answered_generation ?? 0;
    if (now > answered) {
      answered = now;
      idlePolls = 0;
    } else if (++idlePolls >= ACK_IDLE_POLLS) {
      logUiWarning("runtime.earlier_commands_unanswered", { app_id: appId, unanswered });
      throw new RuntimeOperationError(
        `Cheat Engine is still finishing an earlier change and has not answered for ${BUDGET_SECONDS}s, so nothing new was sent. Wait a moment and try again; if this keeps happening, stop Cheat Engine and start it again.`,
        envelope,
      );
    }
  }
}

/**
 * How far Cheat Engine has got through the changes one call sent it: how many it
 * has answered, of how many. A batch the bridge answers one cheat at a time can
 * take a minute, and a screen that only greyed itself out for that long looked
 * stuck.
 */
export type RuntimeProgress = (answered: number, total: number) => void;

export function sendRuntimeBatchAndWait(
  appId: number,
  specs: readonly RuntimeCommandSpec[],
  expectedEnvelope?: RuntimeEnvelope,
  onAnswered?: (answered: number) => void,
): Promise<RuntimeBatchResult> {
  return inRuntimeLane(appId, () => sendRuntimeBatchNow(appId, specs, expectedEnvelope, onAnswered));
}

async function sendRuntimeBatchNow(
  appId: number,
  specs: readonly RuntimeCommandSpec[],
  expectedEnvelope?: RuntimeEnvelope,
  onAnswered?: (answered: number) => void,
): Promise<RuntimeBatchResult> {
  if (specs.length < 1) throw new Error("Runtime command batch is empty.");
  if (specs.length > COMMAND_BATCH_SIZE) throw new Error(`Runtime command batch exceeds ${COMMAND_BATCH_SIZE} commands.`);

  const readValidated = async (): Promise<RuntimeEnvelope> => {
    let envelope: RuntimeEnvelope;
    try {
      envelope = await readConnectedEnvelope(appId);
    } catch (cause) {
      throw new RuntimeOperationError(
        describeError(cause),
        null,
      );
    }
    try {
      assertConnected(envelope, appId);
      if (expectedEnvelope) assertSameSession(expectedEnvelope, envelope, appId);
    } catch (cause) {
      if (cause instanceof RuntimeOperationError) throw cause;
      throw new RuntimeOperationError(
        describeError(cause),
        envelope,
      );
    }
    return envelope;
  };
  let before = await readValidated();
  if (unansweredCommands(before) > 0) {
    await waitForEarlierCommands(appId, before);
    // Finishing may have kept Cheat Engine from writing its heartbeat, so the
    // session is read and checked again as any press reads it.
    before = await readValidated();
  }
  const start = before.next_generation;
  if (typeof start !== "number") {
    // The control log this generation would extend cannot be parsed, so there
    // is no generation to claim; repair the session state instead of guessing.
    throw new RuntimeOperationError(
      before.session_state_reason ?? "This game's runtime session state cannot be read.",
      before,
    );
  }
  const commands = specs.map((spec, index) => ({ generation: start + index, ...spec }));
  let receipt: Awaited<ReturnType<typeof writeRuntimeCommands>>;
  try {
    receipt = await writeRuntimeCommands(appId, commands);
  } catch (cause) {
    // The backend validates and then atomically commits the generation before
    // it returns, so a rejection here can mean either "refused before commit"
    // or "committed and the answer was lost". Reporting both as a definite
    // failure told the user nothing had happened when the game may already
    // have changed. A Python traceback is proof the backend itself rejected
    // the batch - except the one it raises after the control file has already
    // been replaced, which Cheat Engine is free to read and execute from that
    // moment on. That and transport loss both leave the outcome unknown.
    if (isPreCommitRefusal(cause)) {
      throw new RuntimeOperationError(describeError(cause), before);
    }
    throw new RuntimeOutcomeUnknownError(
      `${describeError(cause)} The command may already have been accepted; refresh this game's runtime state before retrying.`,
      before,
      commands.map((command) => command.generation),
    );
  }
  if (!receipt.ok || receipt.count !== commands.length || receipt.next_generation !== start + commands.length) {
    throw new RuntimeOperationError(
      "Runtime command write receipt does not match the requested generation batch.",
      before,
    );
  }
  const generations = commands.map((command) => command.generation);
  const last = generations[generations.length - 1];
  let lastEnvelope = before;
  // The highest generation of this batch answered so far. The bridge answers in
  // order, and this stays put even when its result window lets an earlier
  // answer go, so it only ever counts progress.
  let answered = start - 1;
  let idlePolls = 0;

  for (;;) {
    let envelope: RuntimeEnvelope;
    try {
      envelope = await getRuntimeStatus(appId);
    } catch (cause) {
      // The batch was accepted durably, so losing the observation channel says
      // nothing about whether Cheat Engine executed it.
      throw new RuntimeOutcomeUnknownError(
        `${describeError(cause)} The commands were accepted, so their outcome is unknown until this game's runtime state can be read again.`,
        lastEnvelope,
        generations,
      );
    }
    lastEnvelope = envelope;
    // The batch is already durably accepted, and running it is the very thing
    // that stops Cheat Engine writing its heartbeat. Abandoning the wait on a
    // silent heartbeat reported a disconnected bridge for a session that was
    // executing the user's own command; the poll's own bound below is what
    // bounds it, and its outcome is "unknown", not "disconnected".
    assertSameSession(before, envelope, appId, true);
    const results = resultsForCommands(envelope, commands);
    if (results) return { envelope, results };
    const highest = highestAnsweredIn(envelope, start, last);
    if (highest > answered) {
      answered = highest;
      idlePolls = 0;
      onAnswered?.(answered - start + 1);
    } else if (++idlePolls >= ACK_IDLE_POLLS) {
      break;
    }
    await delay(ACK_POLL_INTERVAL_MS);
  }
  const done = answered - start + 1;
  logUiWarning("runtime.batch_unanswered", {
    app_id: appId, first: start, last, answered: done, total: commands.length,
  });
  throw new RuntimeOutcomeUnknownError(
    done > 0
      ? `Cheat Engine stopped answering partway through this change: ${done} of ${commands.length} steps answered, then nothing for ${BUDGET_SECONDS}s. The rest may still take effect, so look again in a moment to see what it did.`
      : `Cheat Engine has not answered this change for ${BUDGET_SECONDS}s. It may still take effect, so look again in a moment to see what it did.`,
    lastEnvelope,
    generations,
  );
}

export async function sendRuntimeCommandAndWait(
  appId: number,
  spec: RuntimeCommandSpec,
): Promise<{ envelope: RuntimeEnvelope; result: RuntimeResult }> {
  const batch = await sendRuntimeBatchAndWait(appId, [spec]);
  const result = batch.results[0];
  if (!result.ok) {
    throw new RuntimeOperationError(
      result.error ?? "Resident bridge rejected the runtime command.",
      batch.envelope,
    );
  }
  return { envelope: batch.envelope, result };
}

/** Raised when the UI that owns a multi-batch query is disposed while it runs. */
export class RuntimeQueryAbortedError extends Error {
  constructor() {
    super("The runtime query was cancelled before it finished.");
    this.name = "RuntimeQueryAbortedError";
  }
}

async function runForRecordChunks(
  appId: number,
  recordIds: readonly number[],
  build: (recordId: number) => RuntimeCommandSpec,
  validateChunk?: (results: readonly RuntimeResult[], completedBefore: number, envelope: RuntimeEnvelope) => void,
  expectedEnvelope?: RuntimeEnvelope,
  signal?: AbortSignal,
): Promise<{ envelope: RuntimeEnvelope; results: RuntimeResult[] }> {
  if (recordIds.length === 0) {
    let envelope: RuntimeEnvelope | null = null;
    try {
      envelope = await getRuntimeStatus(appId);
      assertConnected(envelope, appId);
      if (expectedEnvelope) assertSameSession(expectedEnvelope, envelope, appId);
    } catch (cause) {
      if (cause instanceof RuntimeOperationError) throw cause;
      throw new RuntimeOperationError(
        describeError(cause),
        envelope,
      );
    }
    return { envelope, results: [] };
  }
  let envelope: RuntimeEnvelope | null = null;
  const allResults: RuntimeResult[] = [];
  for (let offset = 0; offset < recordIds.length; offset += COMMAND_BATCH_SIZE) {
    // Cancellation is checked between batches, never inside one: a generation
    // that has been written has to be waited out or the next action would race
    // its acknowledgement. Closing the picker used to leave the whole remaining
    // query issuing generations against the same control log while the user was
    // already pressing something else on Home.
    if (signal?.aborted) throw new RuntimeQueryAbortedError();
    const chunk = recordIds.slice(offset, offset + COMMAND_BATCH_SIZE);
    let batch: RuntimeBatchResult;
    try {
      batch = await sendRuntimeBatchAndWait(appId, chunk.map(build), expectedEnvelope);
    } catch (cause) {
      if (cause instanceof RuntimeOperationError && !cause.envelope && envelope) {
        throw new RuntimeOperationError(cause.message, envelope);
      }
      throw cause;
    }
    if (envelope) assertSameSession(envelope, batch.envelope, appId);
    validateChunk?.(batch.results, allResults.length, batch.envelope);
    envelope = batch.envelope;
    allResults.push(...batch.results);
  }
  return { envelope: envelope!, results: allResults };
}

export async function queryRuntimeControls(
  appId: number,
  recordIds: readonly number[],
  expectedEnvelope?: RuntimeEnvelope,
): Promise<RuntimeBatchResult> {
  const unique = [...new Set(recordIds)];
  const queried = await runForRecordChunks(
    appId,
    unique,
    (recordId) => ({ kind: "query", record_id: recordId }),
    (results, _completedBefore, envelope) => {
      const failed = results.find((result) => !result.ok);
      if (failed) {
        throw new RuntimeOperationError(
          failed.error ?? `MemoryRecord ${failed.record_id ?? "unknown"} query failed.`,
          envelope,
        );
      }
    },
    expectedEnvelope,
  );
  return { envelope: queried.envelope, results: queried.results };
}

/**
 * Query records without letting one unavailable record invalidate the rest.
 *
 * A record inside a script does not exist until that script has run, which this
 * UI models deliberately. Treating the first unsuccessful record as a failure of
 * the whole call therefore turned an expected per-record state into a
 * session-wide one: Home dropped its entire live snapshot and hid pinned
 * controls, and the picker could not build a model at all, even though the
 * bridge and session were healthy and every other record was readable.
 *
 * Session and descriptor mismatches stay fatal - those really are whole-session
 * failures. Only the bridge's typed `record_missing` result is a per-record
 * state; detach, AddressList and read failures remain fatal.
 */
export async function queryRuntimeControlsPartial(
  appId: number,
  recordIds: readonly number[],
  expectedEnvelope?: RuntimeEnvelope,
  signal?: AbortSignal,
): Promise<RuntimeBatchResult & { unavailable: RuntimeResult[] }> {
  const unique = [...new Set(recordIds)];
  if (unique.length > MAX_LIVE_CONTROLS) {
    throw new RuntimeOperationError(
      `This table has ${unique.length} controls CE Decky can act on; live control is limited to ${MAX_LIVE_CONTROLS} so one refresh cannot take minutes of bridge round-trips.`,
      null,
    );
  }
  const queried = await runForRecordChunks(
    appId,
    unique,
    (recordId) => ({ kind: "query", record_id: recordId }),
    (results, _completedBefore, envelope) => {
      const failed = results.find((result) => !result.ok && result.error_code !== "record_missing");
      if (failed) {
        throw new RuntimeOperationError(
          failed.error ?? `MemoryRecord ${failed.record_id ?? "unknown"} query failed.`,
          envelope,
        );
      }
    },
    expectedEnvelope,
    signal,
  );
  return {
    envelope: queried.envelope,
    results: queried.results.filter((result) => result.ok),
    unavailable: queried.results.filter((result) => !result.ok && result.error_code === "record_missing"),
  };
}

/**
 * The inert scripts each session has already started or found running, by
 * session ID. Module state on purpose: the panel unmounts whenever a modal
 * opens, and a read from either has to know what the other already did.
 */
const inertScriptsSeen = new Map<string, Set<number>>();
const MAX_SESSIONS_REMEMBERED = 8;

/**
 * `queryRuntimeControlsPartial`, with the scripts inside which nothing can be
 * read switched on first where they are proved inert by themselves
 * (`inertScriptsToStart`), and read again.
 *
 * Starting them is not an Apply: no table is confirmed working by it, nothing
 * is remembered, and Auto-load never repeats it. A start that fails is logged
 * and everything is read again all the same, because a value that cannot be
 * shown is no reason to show nothing, and the read from before the start may
 * no longer be what Cheat Engine holds.
 */
export async function queryReadingInertScripts(
  appId: number,
  controls: readonly TableControl[],
  recordIds: readonly number[],
  signal?: AbortSignal,
): Promise<RuntimeBatchResult & { unavailable: RuntimeResult[] }> {
  const first = await queryRuntimeControlsPartial(appId, recordIds, undefined, signal);
  const session = first.envelope.prepared?.session_id;
  if (!session || first.envelope.status?.session_id !== session || !first.envelope.session_current) return first;
  let seen = inertScriptsSeen.get(session);
  if (!seen) {
    if (inertScriptsSeen.size >= MAX_SESSIONS_REMEMBERED) inertScriptsSeen.delete(inertScriptsSeen.keys().next().value as string);
    seen = new Set<number>();
    inertScriptsSeen.set(session, seen);
  }
  const inert = new Set(controls.flatMap((control) => control.id !== null && control.inert_alone ? [control.id] : []));
  for (const result of first.results) {
    if (result.record_id !== null && inert.has(result.record_id) && result.active === true) seen.add(result.record_id);
  }
  const start = inertScriptsToStart(controls, first.results, seen);
  if (start.length === 0) return first;
  try {
    for (let index = 0; index < start.length; index += COMMAND_BATCH_SIZE) {
      if (signal?.aborted) throw new RuntimeQueryAbortedError();
      // Tried once a session means sent once: a script is remembered as its
      // batch goes out, whatever comes back. Remembering every one before the
      // first was sent left a script the closing panel never reached marked
      // as tried, and the values inside it unread until Cheat Engine restarted.
      const sending = start.slice(index, index + COMMAND_BATCH_SIZE);
      for (const recordId of sending) seen.add(recordId);
      const batch = await sendRuntimeBatchAndWait(
        appId,
        sending.map((recordId) => ({ kind: "set_active", record_id: recordId, value: "1" })),
        first.envelope,
      );
      const refused = batch.results.filter((result) => !result.ok || result.active !== true);
      logUi("runtime.inert_scripts_started", {
        app_id: appId,
        session,
        started: batch.results.length - refused.length,
        refused: refused.map((result) => result.record_id),
      });
    }
  } catch (cause) {
    if (cause instanceof RuntimeQueryAbortedError) throw cause;
    // A start that failed may have failed after its command went out, an
    // acknowledgement that never came, so Cheat Engine may hold the script on.
    // What the screen shows is read again rather than the read from before the
    // start: that showed a running script as off. A read that fails too is
    // the caller's to report, never answered with the older one.
    logUiWarning("runtime.inert_scripts_not_started", { app_id: appId, session, reason: describeError(cause) });
  }
  return queryRuntimeControlsPartial(appId, recordIds, first.envelope, signal);
}

/**
 * Whether this refusal says anything about the table itself.
 *
 * The bridge reports one code for a `set_active` that settled in the wrong
 * state, in either direction, because from its side both are the same fact. A
 * cheat that would not switch *on* is what a table written for a different
 * build of the game does. A cheat that would not switch *off* is the opposite
 * situation - the cheat is very likely still running in the game - and calling
 * the table unusable there would both misdescribe it and hide that.
 */
function refusalIsAboutTheTable(
  failed: RuntimeResult,
  desiredById: ReadonlyMap<number, RuntimeDesiredState>,
): boolean {
  // A game that closed while a cheat was being switched on may have been closed
  // by that cheat, so the question about the table is still put; only what it
  // is said to have done changes.
  if (
    failed.error_code !== "activation_rejected"
    && failed.error_code !== "target_exited"
    // Where the cheat points is still the table's to answer for, so the
    // question is put; only what it is said to have done changes.
    && failed.error_code !== "address_unresolved"
  ) return false;
  const desired = failed.record_id === null ? undefined : desiredById.get(failed.record_id);
  return desired?.active === true;
}

/**
 * The message for one mutation Cheat Engine did not carry out.
 *
 * `activation_rejected` is the refusal a user can actually act on: Cheat Engine
 * ran the record and it came back in the state it started in. A cheat table
 * finds the game's code by scanning for byte patterns, so a table written
 * against an older build of the game fails exactly here - and the bridge's own
 * "activation did not settle" tells nobody that. Every other failure already
 * carries a reason from Cheat Engine or the bridge, and that reason stands.
 */
function describeMutationFailure(
  failed: RuntimeResult,
  desiredById: ReadonlyMap<number, RuntimeDesiredState>,
): string {
  const desired = failed.record_id === null ? undefined : desiredById.get(failed.record_id);
  const subject = desired?.label
    ? `\u201c${desired.label}\u201d`
    : `MemoryRecord ${failed.record_id ?? "unknown"}`;
  if (failed.error_code === "activation_rejected") {
    return desired?.active === false
      ? `${subject} did not switch off: Cheat Engine ran its disable step and the cheat stayed on.`
      : `${subject} did not switch on: Cheat Engine ran it and it went straight back off. ${DIFFERENT_BUILD_EXPLANATION}`;
  }
  // Not the build: the game was gone by the time the bridge answered. Whether
  // the cheat is what closed it nobody can tell from here, so the sentence
  // says what would tell.
  if (failed.error_code === "target_exited") {
    return desired?.active === false
      ? `The game closed while ${subject} was being switched off.`
      : `${subject} did not finish switching on: the game closed while it was being switched on. If the game closes every time this cheat is switched on, the cheat may not suit this version of the game.`;
  }
  // Not the build either: Cheat Engine never had an address to switch the
  // cheat on at. The bridge says which module it could not find, where it knows.
  if (failed.error_code === "address_unresolved") {
    return `${subject} did not switch on: ${failed.error ?? "Cheat Engine could not work out this cheat's address in the running game"}.`;
  }
  return failed.error ?? `${subject} mutation failed.`;
}

/**
 * The explanation a refused activation carries before anything was checked.
 *
 * Exported so the refusal dialog can replace it once the table's patterns have
 * been read against the game. On the device every one of them was found, which
 * the dialog does not mention when nothing is missing, so it went on saying
 * the table was written for another build and wrote that into the mark.
 */
export const DIFFERENT_BUILD_EXPLANATION = "A cheat table finds the game's code by scanning for patterns, so this normally means this table was written for a different build of the game.";

/**
 * What replaces `DIFFERENT_BUILD_EXPLANATION` where the table's Auto Assembler
 * scripts declare no pattern CE Decky can read. Limited to that on purpose: a
 * table can still scan from its Lua, which nothing here reads, so this says
 * what was not found rather than that the table scans for nothing.
 */
export const NO_PATTERNS_SCANNED = "CE Decky found no byte pattern declared in this table's scripts, so it cannot point to one this build lacks.";

/**
 * What replaces `DIFFERENT_BUILD_EXPLANATION` when every pattern the check read
 * was found. Only what was read: a scan a script builds in Lua, or a
 * declaration the reader does not take, was never looked for, so a missing
 * pattern is not ruled out.
 */
export const EVERY_PATTERN_FOUND = "Every byte pattern CE Decky could read from this table's scripts was found in this game's main program. A scan the table makes some other way, such as from its Lua, was not checked.";

/**
 * The value this desired state asks for: the switch's key, or what was staged.
 *
 * A switch record's list is its control, so `active` decides what is written
 * and any value staged beside it is ignored. Everything that acts on the value
 * has to agree on this, the write and the verification alike, or a record is
 * written with one and checked against the other.
 */
function wantedValue(desired: RuntimeDesiredState): string | null {
  if (desired.switch_values && desired.active !== null) {
    return desired.active ? desired.switch_values.on : desired.switch_values.off;
  }
  return desired.value;
}

/**
 * A cheat an Apply asked to switch on that did not come on, and why, in words
 * a reader can act on without the record number.
 */
export interface RefusedActivation {
  record_id: number;
  label: string;
  reason: string;
}

export async function applyRuntimeSelection(
  appId: number,
  desiredStates: readonly RuntimeDesiredState[],
  onProgress?: RuntimeProgress,
): Promise<RuntimeBatchResult & {
  compatibilityConfirmed?: boolean;
  compatibilityMayHaveChanged?: boolean;
  /**
   * What did not switch on while something else in the same call did.
   *
   * The bridge runs every command of a batch whatever an earlier one did, so a
   * cheat Cheat Engine ran and saw go straight back off has not stopped the
   * others, which are on by the time its answer arrives. Failing the whole
   * call there reported a working table as one that did not work, saved
   * nothing of what had worked, and asked whether to stop using the table.
   * Only when nothing this call switched on worked is the refusal still
   * thrown, as the table's.
   */
  refused?: RefusedActivation[];
  /** What went off with no value written for it, so none is remembered beside it. */
  offNotWritten?: readonly number[];
}> {
  const byId = new Map<number, RuntimeDesiredState>();
  for (const state of desiredStates) {
    if (!Number.isInteger(state.record_id) || state.record_id < 0) {
      throw new Error("Runtime desired state contains an invalid MemoryRecord ID.");
    }
    if (byId.has(state.record_id)) {
      throw new Error(`Runtime desired state contains duplicate MemoryRecord ${state.record_id}.`);
    }
    byId.set(state.record_id, state);
  }
  if (byId.size === 0) {
    return queryRuntimeControls(appId, []);
  }

  // Mutation order is directional, because a script owns the records inside it.
  // Enabling a nested cheat needs its enclosing scripts on first, so shallow
  // records go first. Disabling one is the mirror image: switching off a parent
  // can destroy the children it created, so the deepest record must be switched
  // off while it still exists. Sorting parent-first unconditionally - which is
  // what Disable all already avoids - meant Configure cheats could destroy a
  // descendant it was about to verify and report a successful runtime change as
  // a failure, leaving the remembered state unsaved.
  const byDepth = (left: { state: RuntimeDesiredState; index: number }, right: { state: RuntimeDesiredState; index: number }, deepestFirst: boolean) => {
    const leftPath = left.state.structure;
    const rightPath = right.state.structure;
    if (leftPath && rightPath) {
      const depth = leftPath.length - rightPath.length;
      if (depth) return deepestFirst ? -depth : depth;
    }
    // Preserve caller/inspection order when no complete path ordering is available.
    return left.index - right.index;
  };
  const indexed = [...byId.values()].map((state, index) => ({ state, index }));
  const enabling = indexed
    .filter(({ state }) => state.active !== false)
    .sort((left, right) => byDepth(left, right, false))
    .map(({ state }) => state);
  const disabling = indexed
    .filter(({ state }) => state.active === false)
    .sort((left, right) => Number(right.state.before !== undefined) - Number(left.state.before !== undefined) || byDepth(left, right, true))
    .map(({ state }) => state);
  // Retire descendants before the ancestors that own them, then build upward.
  const ordered = [...disabling, ...enabling];
  const ids = ordered.map((state) => state.record_id);
  const isAncestorOf = (ancestor: RuntimeDesiredState, descendant: RuntimeDesiredState): boolean =>
    Boolean(ancestor.structure && descendant.structure)
    && ancestor.structure!.length < descendant.structure!.length
    && ancestor.structure!.every((segment, position) => descendant.structure![position] === segment);
  // A record that does not exist yet is expected exactly when an ancestor of it
  // is being enabled in this same call - that ancestor is the script that
  // creates it. Preflighting every ID strictly aborted before the parent
  // activation was ever sent, which is the one case the ordering above exists
  // for: enabling a nested cheat could never work on a dynamic table.
  const createdByAnAncestorHere = (state: RuntimeDesiredState): boolean =>
    ordered.some((other) => other !== state && other.active === true && isAncestorOf(other, state));
  // A record that waits for a script this same call switches on, by name
  // rather than by place, is written once that script has run: with the
  // records it creates, after every activation here has been answered. The
  // bridge answers a script's activation only once it has finished, so by
  // then its allocation is there to write to, at the defaults it wrote. What
  // the record read before that is no answer: a script switched off leaves its
  // old memory readable, so a flag held off the last time still read as off,
  // its write was left out, and the next start brought that cheat back on.
  const switchedOnHere = new Set(ordered.flatMap((state) => state.active === true ? [state.record_id] : []));
  const waitsForAScriptHere = (state: RuntimeDesiredState): boolean =>
    (state.after ?? []).some((recordId) => recordId !== state.record_id && switchedOnHere.has(recordId));

  const required = ordered.flatMap((state) => [
    ...(state.requires_active ?? []),
    ...(state.active === false && wantedValue(state) !== null ? state.stands_on?.scripts ?? [] : []),
  ]);
  const before = await queryRuntimeControlsPartial(appId, [...new Set([...ids, ...required])]);
  const current = new Map(before.results.map((result) => [result.record_id, result]));
  for (const desired of ordered) {
    const stopped = (desired.requires_active ?? []).find((recordId) => current.get(recordId)?.active !== true);
    if (stopped === undefined) continue;
    const name = desired.label ?? `MemoryRecord ${desired.record_id}`;
    throw new RuntimeOperationError(
      stopped === desired.record_id
        ? `${name} is no longer enabled. Its saved value was not written.`
        : `The script ${name} belongs to is no longer running. Its saved value was not written.`,
      before.envelope,
    );
  }
  // What goes off while the script that held its address is not running. Judged
  // on this read rather than on the screen's: a script can stop in between.
  const addressGone = new Set(ordered.flatMap((state) => {
    if (state.active !== false || !state.stands_on || wantedValue(state) === null) return [];
    const { scripts, any } = state.stands_on;
    const runs = (recordId: number) => current.get(recordId)?.active === true;
    return (any ? scripts.some(runs) : scripts.every((recordId) => runs(recordId) || switchedOnHere.has(recordId)))
      ? [] : [state.record_id];
  }));
  // And what goes off while Cheat Engine reads nothing at it: there is no
  // address to write the off key to. Only the key of a switch, which is the
  // table's; a value the user typed is still owed an answer. Found on the read
  // each write is sent from, so for one that waits for a script, after it.
  const readsNoAddress = new Set<number>();
  const noteUnreadable = (state: RuntimeDesiredState | undefined, result: RuntimeResult | undefined): boolean => {
    if (!state || !result || state.active !== false || !state.switch_values || wantedOf(state) === null || !readsNothing(result)) return false;
    readsNoAddress.add(state.record_id);
    return true;
  };
  const wantedOf = (state: RuntimeDesiredState) =>
    addressGone.has(state.record_id) || readsNoAddress.has(state.record_id) ? null : wantedValue(state);
  const missing = new Set(before.unavailable.flatMap((result) => result.record_id === null ? [] : [result.record_id]));
  const alreadyAbsentOff = new Set<number>();
  const deferred: RuntimeDesiredState[] = [];
  // What goes off and also has a value to write under a script this call starts
  // is released with the rest and written once that script has run.
  const releasedFirst = new Set<number>();
  for (const desired of ordered) {
    if (!waitsForAScriptHere(desired)) noteUnreadable(desired, current.get(desired.record_id));
    if (waitsForAScriptHere(desired) && (desired.active !== false || wantedOf(desired) !== null)) {
      deferred.push(desired);
      if (desired.active === false) releasedFirst.add(desired.record_id);
      continue;
    }
    if (!missing.has(desired.record_id)) continue;
    // Already unreachable and wanted off: its enclosing script is not running,
    // so the record is inactive by construction and there is nothing to send.
    if (desired.active === false) {
      alreadyAbsentOff.add(desired.record_id);
      continue;
    }
    if (createdByAnAncestorHere(desired)) {
      deferred.push(desired);
      continue;
    }
    throw new RuntimeOperationError(
      `${desired.label ?? `MemoryRecord ${desired.record_id}`} does not exist in the running table.`,
      before.envelope,
    );
  }

  const activatedHere = new Set<number>();
  const commandsFor = (desired: RuntimeDesiredState, observed: RuntimeResult): RuntimeCommandSpec[] => {
    const specs: RuntimeCommandSpec[] = [];
    const wanted = wantedOf(desired);
    const setValue: RuntimeCommandSpec[] = wanted !== null && observed.value !== wanted
      ? [{ kind: "set_value", record_id: desired.record_id, value: wanted }]
      : [];
    const setActive: RuntimeCommandSpec[] = desired.active !== null && observed.active !== desired.active
      ? [{ kind: "set_active", record_id: desired.record_id, value: desired.active ? "1" : "0" }]
      : [];
    // Only a record this call actually switched on counts as proof it did:
    // one already on was not made to work here.
    if (setActive.length > 0 && desired.active) activatedHere.add(desired.record_id);
    // Switching a record off releases the freeze, and a value written after
    // that is what the game keeps; written before it, Cheat Engine is still
    // holding the record and the write is what the freeze is then released on.
    // The end state is the same either way, and this order is the one where a
    // failed release leaves nothing written.
    specs.push(...(desired.active === false ? [...setActive, ...setValue] : [...setValue, ...setActive]));
    return specs;
  };

  // A cheat Cheat Engine ran and saw go straight back off, kept rather than
  // thrown so the rest of the call goes on; every other failure still ends it.
  const refusals = new Map<number, RuntimeResult>();
  // What waited for one of those to create or allocate it, and so never came.
  // Kept with the refusal behind it, which is what the reader is told.
  const blocked = new Map<number, { state: RuntimeDesiredState; refused: RuntimeDesiredState }>();
  const settle = (batch: RuntimeBatchResult) => {
    for (const result of batch.results) {
      if (result.ok) continue;
      // The address went between the read and the write: off, and no key.
      if (result.active === false && noteUnreadable(byId.get(result.record_id ?? -1), result)) continue;
      // A switch-on whose address resolved to nothing is the same kind of
      // answer: about this one cheat, so the rest of the call goes on as it
      // did when the bridge reported both under one code.
      if (
        (result.error_code === "activation_rejected" || result.error_code === "address_unresolved")
        && result.record_id !== null
        && byId.get(result.record_id)?.active === true
      ) {
        refusals.set(result.record_id, result);
        continue;
      }
      throw new RuntimeOperationError(
        describeMutationFailure(result, byId), batch.envelope, refusalIsAboutTheTable(result, byId),
      );
    }
  };
  // The refusal this record cannot come on past, however many scripts stand
  // between the two: one that was itself blocked never ran either, so what
  // waits for it would be written into memory nothing allocated.
  const refusalBehind = (state: RuntimeDesiredState): RuntimeDesiredState | undefined => {
    for (const other of ordered) {
      if (other === state || other.active !== true
        || !(isAncestorOf(other, state) || (state.after ?? []).includes(other.record_id))) continue;
      if (refusals.has(other.record_id)) return other;
      const behind = blocked.get(other.record_id);
      if (behind) return behind.refused;
    }
    return undefined;
  };

  const mutations: RuntimeCommandSpec[] = [];
  const deferredIds = new Set(deferred.map((state) => state.record_id));
  for (const desired of ordered) {
    const observed = current.get(desired.record_id);
    if (releasedFirst.has(desired.record_id) && observed?.active === true) {
      mutations.push({ kind: "set_active", record_id: desired.record_id, value: "0" });
    }
    if (deferredIds.has(desired.record_id)) continue;
    if (!observed) continue;
    mutations.push(...commandsFor(desired, observed));
  }

  let lastEnvelope = before.envelope;
  // Counted over the whole call: the switches it sends, and the ones it can
  // only send once the scripts that create them are on.
  let sent = 0;
  let total = mutations.length;
  const answeredBatch = async (specs: readonly RuntimeCommandSpec[]) => {
    const offset = sent;
    if (total > 0) onProgress?.(offset, total);
    const batch = await sendRuntimeBatchAndWait(
      appId, specs, before.envelope, (answered) => onProgress?.(offset + answered, total),
    );
    sent += specs.length;
    onProgress?.(sent, total);
    return batch;
  };
  for (let offset = 0; offset < mutations.length; offset += COMMAND_BATCH_SIZE) {
    const batch = await answeredBatch(mutations.slice(offset, offset + COMMAND_BATCH_SIZE));
    assertSameSession(before.envelope, batch.envelope, appId);
    settle(batch);
    lastEnvelope = batch.envelope;
  }

  // The ancestors are on now, so the records they create can be asked for. Wait
  // boundedly for Cheat Engine to build them rather than assuming one round
  // trip is enough, then mutate them shallowest-first like any other enable.
  if (deferred.length > 0) {
    const stillMissing = new Map(deferred.map((state) => [state.record_id, state]));
    // A record whose script went straight back off is never going to appear,
    // and one that waits for it would be written into memory nothing allocated.
    // Asked again before every attempt, since a script refused in the previous
    // attempt is the owner of what this one is waiting for, and until nothing
    // more is dropped, since each one dropped can be what another waits for.
    const dropBlocked = () => {
      for (let dropped = true; dropped;) {
        dropped = false;
        for (const [recordId, state] of stillMissing) {
          const refused = refusalBehind(state);
          if (!refused) continue;
          blocked.set(recordId, { state, refused });
          stillMissing.delete(recordId);
          dropped = true;
        }
      }
    };
    // A script that waits here itself goes first, and what waits for it is
    // asked for in a later round. Only a round that got nowhere is counted.
    for (let attempt = 0; attempt < MATERIALIZATION_ATTEMPTS && stillMissing.size > 0;) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, MATERIALIZATION_DELAY_MS));
      dropBlocked();
      if (stillMissing.size === 0) break;
      const waiting = stillMissing.size;
      const ready = [...stillMissing.values()].filter((state) => !(state.after ?? []).some((recordId) =>
        recordId !== state.record_id && stillMissing.get(recordId)?.active === true));
      const observed = await queryRuntimeControlsPartial(appId, ready.map((state) => state.record_id), before.envelope);
      assertSameSession(before.envelope, observed.envelope, appId);
      lastEnvelope = observed.envelope;
      const pending: RuntimeCommandSpec[] = [];
      for (const result of observed.results) {
        if (result.record_id === null) continue;
        const desired = stillMissing.get(result.record_id);
        if (!desired) continue;
        noteUnreadable(desired, result);
        pending.push(...commandsFor(desired, result));
        stillMissing.delete(result.record_id);
      }
      attempt = stillMissing.size < waiting ? 0 : attempt + 1;
      total += pending.length;
      for (let offset = 0; offset < pending.length; offset += COMMAND_BATCH_SIZE) {
        const batch = await answeredBatch(pending.slice(offset, offset + COMMAND_BATCH_SIZE));
        assertSameSession(before.envelope, batch.envelope, appId);
        settle(batch);
        lastEnvelope = batch.envelope;
      }
    }
    dropBlocked();
    const unresolved = [...stillMissing.values()][0];
    if (unresolved) {
      throw new RuntimeOperationError(
        `${unresolved.label ?? `MemoryRecord ${unresolved.record_id}`} did not appear after its enclosing scripts were switched on.`,
        lastEnvelope,
      );
    }
  }

  // Verification must not require a record this very call deliberately
  // destroyed. Switching a script off removes the records it created, so a
  // descendant of a record we just switched off is expected to be unreadable
  // and its intended state is already known: off.
  const deliberatelyOff = new Set(disabling.map((state) => state.record_id));
  const destroyedByAncestor = (state: RuntimeDesiredState): boolean => {
    if (!state.structure || state.active !== false) return false;
    return ordered.some((other) =>
      other !== state
      && other.active === false
      && Boolean(other.structure)
      && other.structure!.length < state.structure!.length
      && other.structure!.every((segment, position) => state.structure![position] === segment),
    );
  };
  // Refused and blocked records are reported rather than verified: what they
  // read back is exactly the refusal already known.
  const notComing = (recordId: number) => refusals.has(recordId) || blocked.has(recordId);
  const verified = await queryRuntimeControlsPartial(appId, ids, before.envelope);
  assertSameSession(before.envelope, verified.envelope, appId);
  for (const missing of verified.unavailable) {
    if (missing.record_id === null || notComing(missing.record_id)) continue;
    const desired = byId.get(missing.record_id);
    if (
      desired
      && deliberatelyOff.has(missing.record_id)
      && (alreadyAbsentOff.has(missing.record_id) || destroyedByAncestor(desired))
    ) continue;
    // The name the reader saw on the row, where this call carried one. A bare
    // A bare record number is the same non-information as no message at all:
    // it is on no screen the reader has, and the record may be one CE Decky
    // asked about rather than one they chose.
    const named = desired?.label ?? `MemoryRecord ${missing.record_id}`;
    throw new RuntimeOperationError(
      missing.error ?? `${named} could not be read back after the change.`,
      verified.envelope,
    );
  }
  for (const result of verified.results) {
    if (result.record_id === null || notComing(result.record_id)) continue;
    const desired = byId.get(result.record_id);
    if (!desired) continue;
    if (desired.active !== null && result.active !== desired.active) {
      throw new RuntimeOperationError(
        `${desired.label ?? `MemoryRecord ${result.record_id}`} did not switch ${desired.active ? "on" : "off"}. Cheat Engine reported ${describeReadBack(result.active === null ? null : String(result.active))}.`,
        verified.envelope,
      );
    }
    // Against what was actually asked for, which for a switch record is the key
    // its toggle writes rather than whatever value was staged beside it.
    const wanted = wantedOf(desired);
    // Off with the script that allocated its address: there may be nothing
    // left to read, and the write was answered while there was.
    const wentWithScript = desired.active === false && desired.before !== undefined && deliberatelyOff.has(desired.before)
      && displayableControlValue(result.value) === null;
    if (wanted !== null && !wentWithScript && !noteUnreadable(desired, result) && !holdsWritten(result.value, wanted)) {
      const name = desired.label ?? `MemoryRecord ${result.record_id}`;
      throw new RuntimeOperationError(
        desired.held_off
          // Whose ask it was, first. This record is not one the reader chose:
          // the table's own script declares it on, and CE Decky writes it down
          // so switching on one cheat does not switch on the rest of the table.
          ? `${name} is switched on by this table's own script, and CE Decky could not switch it back off: it kept ${describeReadBack(result.value)} instead of ${wanted}. That cheat may be running in the game even though you did not ask for it.`
          : `${name} kept ${describeReadBack(result.value)} instead of ${wanted}.`,
        verified.envelope,
      );
    }
  }
  const proofTarget = ordered.find((candidate) => activatedHere.has(candidate.record_id) && candidate.active === true
    && !notComing(candidate.record_id) && !ordered.some((other) =>
    other !== candidate && other.active === true && candidate.structure && other.structure
    && candidate.structure.length < other.structure.length
    && candidate.structure.every((segment, index) => other.structure![index] === segment),
  ) && !ordered.some((other) => other !== candidate && other.active === true && (other.after ?? []).includes(candidate.record_id)));
  // A refusal with nothing else switched on beside it is the table's answer,
  // thrown as it always was. The scripts switched on only for a refused cheat
  // do not count as something that worked: `proofTarget` already passes over
  // a script whenever a cheat inside it, or one that waited for it, was asked for.
  const firstRefusal = [...refusals.values()][0];
  if (firstRefusal && !proofTarget) {
    throw new RuntimeOperationError(describeMutationFailure(firstRefusal, byId), verified.envelope, true);
  }
  const prepared = verified.envelope?.prepared;
  let compatibilityConfirmed = false;
  // A confirmation that throws has not necessarily written nothing: the record
  // can be committed and visible and still report a durability the backend
  // cannot prove. So the two answers are kept apart - what is known to have
  // been stored, and what may have been - and a caller that shows compatibility
  // history rereads it for either, because the alternative is a panel that
  // disagrees with the backend until it is remounted.
  let compatibilityMayHaveChanged = false;
  if (proofTarget && prepared) {
    compatibilityMayHaveChanged = true;
    try {
      compatibilityConfirmed = await confirmTableWorking(appId, prepared.table_sha256, prepared.session_id, proofTarget.record_id);
    } catch (error) {
      logUiWarning("runtime.compatibility_not_recorded", { app_id: appId, reason: describeError(error) });
    }
  }
  const refused: RefusedActivation[] = [
    ...[...refusals.values()].map((result) => {
      const desired = byId.get(result.record_id as number);
      return {
        record_id: result.record_id as number,
        label: desired?.label ?? `MemoryRecord ${result.record_id}`,
        // The bridge's own sentence where the address never resolved, which
        // names the module it could not find; the old one where it did.
        reason: result.error_code === "address_unresolved"
          ? `${result.error ?? "Cheat Engine could not work out this cheat's address in the running game"}.`
          : "Cheat Engine ran it and it went straight back off.",
      };
    }),
    // Only what was asked to come on: a flag CE Decky would have written down
    // under a refused script, or a setting for one, is nobody's cheat.
    ...[...blocked.values()].filter(({ state }) => state.active === true).map(({ state, refused: needed }) => ({
      record_id: state.record_id,
      label: state.label ?? `MemoryRecord ${state.record_id}`,
      reason: `It needs \u201c${needed.label ?? `MemoryRecord ${needed.record_id}`}\u201d, which did not switch on.`,
    })),
  ];
  const offNotWritten = disabling.flatMap((state) =>
    wantedValue(state) !== null && (wantedOf(state) === null || alreadyAbsentOff.has(state.record_id) || blocked.has(state.record_id))
      ? [state.record_id] : []);
  if (offNotWritten.length > 0) {
    logUi("runtime.released_without_off_key", {
      app_id: appId, count: offNotWritten.length, record_ids: offNotWritten.slice(0, 16),
      scripts_not_running: addressGone.size, reads_nothing: readsNoAddress.size,
    });
  }
  return {
    envelope: verified.envelope ?? lastEnvelope, results: verified.results, compatibilityConfirmed, compatibilityMayHaveChanged,
    ...(refused.length > 0 ? { refused } : {}),
    ...(offNotWritten.length > 0 ? { offNotWritten } : {}),
  };
}

/** Every script of a table, and for each switch standing in a script's memory the ones that have to run for it to be there. */
export interface ScriptMemory {
  scripts: ReadonlySet<number>;
  behind: ReadonlyMap<number, readonly number[]>;
}

/**
 * Switch off everything that is on, and leave every switch at its off key.
 *
 * `offValues` is that key per record. Releasing the freeze is not switching
 * such a cheat off: the record keeps the value it was frozen at, so a table of
 * `0:Disabled/1:Enabled` flags would report nothing active while every flag in
 * the game stayed at 1. A comment inside the parameter list would land in the
 * committed bundle as trailing whitespace, which is why this is here.
 *
 * `memory` says which of those records stand in memory a script of the table
 * allocates, and which scripts have to be running for that memory to be there.
 * Such a flag is put back between the other records going off and the scripts
 * going off, while its address is still its own: after its script the record
 * can answer with nothing, or with what is left in memory given back to the
 * game, and a write there either fails for nothing or lands on it. Where one of
 * those scripts is not running there is nothing to put back at all.
 */
export async function deactivateAllActiveControls(
  appId: number,
  recordIds: readonly number[],
  offValues: ReadonlyMap<number, string> = new Map(),
  onValues: ReadonlyMap<number, string> = new Map(),
  memory: ScriptMemory = { scripts: new Set(), behind: new Map() },
): Promise<DeactivateAllResult> {
  const unique = [...new Set(recordIds)];
  if (unique.length > MAX_LIVE_CONTROLS) {
    throw new RuntimeOperationError(
      `This table has ${unique.length} controls CE Decky can act on; live control is limited to ${MAX_LIVE_CONTROLS}. Switch cheats off from the picker instead.`,
      null,
    );
  }
  if (unique.length === 0) {
    const empty = await queryRuntimeControls(appId, []);
    return { queried: 0, active: 0, deactivated: 0, deactivatedIds: [], corrected: 0, correctedIds: [], writtenOffIds: [], envelope: empty.envelope };
  }

  let queried: Awaited<ReturnType<typeof runForRecordChunks>>;
  let queriedBeforeFailure = 0;
  try {
    queried = await runForRecordChunks(
      appId,
      unique,
      (recordId) => ({ kind: "query", record_id: recordId }),
      (results, completedBefore, envelope) => {
        // A record whose enclosing script is not running does not exist, and it
        // is inactive by construction - which is exactly the state this call
        // wants. Requiring every ID to answer meant one unmaterialized child
        // blocked Disable all before a single command was sent. A record that
        // answers but cannot report an active state is still a real failure.
        const failures = results.filter((result) =>
          (!result.ok && result.error_code !== "record_missing")
          || (result.ok && result.active === null)
        );
        queriedBeforeFailure = completedBefore + (results.length - failures.length);
        if (failures.length === 0) return;
        const first = failures[0];
        throw new RuntimeOperationError(
          `Bulk deactivation stopped before mutation: ${failures.length} state quer${failures.length === 1 ? "y" : "ies"} failed in the current batch; ${first.error ?? `MemoryRecord ${first.record_id ?? "unknown"} did not return an active state`}.`,
          envelope,
        );
      },
    );
  } catch (cause) {
    if (cause instanceof RuntimeOperationError) {
      const prefix = queriedBeforeFailure > 0 && !cause.message.startsWith("Bulk deactivation stopped before mutation:")
        ? `Bulk deactivation stopped before mutation after querying ${queriedBeforeFailure}/${unique.length} control(s); `
        : "";
      throw new RuntimeOperationError(`${prefix}${cause.message}`, cause.envelope);
    }
    throw cause;
  }
  const activeIds = queried.results
    .filter((result) => result.record_id !== null && result.active === true)
    .map((result) => result.record_id as number);
  // A switch already inactive can still hold its on key: releasing a freeze
  // leaves the value it was frozen at, so the record says off while the game
  // runs the cheat. Each one with an off key the backend allows is put back
  // to it after everything active has been switched off. Only a value that is
  // its on key: any other is not a cheat this can prove is running, and may be
  // the off key in another spelling. Numeric records have no keys here and are
  // never touched.
  const holdsOnKey = (result: RuntimeResult): boolean => {
    if (result.record_id === null || !result.ok || result.active !== false) return false;
    const on = onValues.get(result.record_id);
    return offValues.has(result.record_id) && on !== undefined && holdsWritten(result.value, on);
  };
  const running = new Set(activeIds);
  // Whether this flag's memory is a script's, and whether that script holds it now.
  const allocated = (recordId: number): boolean => memory.behind.has(recordId);
  const anyScriptRuns = activeIds.some((recordId) => memory.scripts.has(recordId));
  const addressIsLive = (recordId: number): boolean => {
    const behind = memory.behind.get(recordId) ?? [];
    // Two scripts of one name, or a declaration nothing here attributes: which
    // script holds it is not known, and with none running at all none does.
    return behind.length > 0 ? behind.every((scriptId) => running.has(scriptId)) : anyScriptRuns;
  };
  const holdingOn = queried.results.flatMap((result) => holdsOnKey(result) ? [result.record_id as number] : []);
  const staleAllocated = holdingOn.filter((recordId) => allocated(recordId) && addressIsLive(recordId));
  const staleOff = holdingOn.filter((recordId) => !allocated(recordId));
  const correctedIds: number[] = [];
  const writtenOffIds: number[] = [];
  // Said once everything else is done: what one flag refused is no reason to
  // leave the scripts running or another flag at its on value.
  const notPutBack: { recordId: number; error: RuntimeOperationError }[] = [];
  if (activeIds.length === 0 && staleOff.length === 0 && staleAllocated.length === 0) {
    return { queried: unique.length, active: 0, deactivated: 0, deactivatedIds: [], corrected: 0, correctedIds: [], writtenOffIds: [], envelope: queried.envelope };
  }

  let verified: Awaited<ReturnType<typeof runForRecordChunks>> = queried;
  let deactivatedBeforeFailure = 0;
  const release = async (recordIds: readonly number[]): Promise<RuntimeResult[]> => {
    if (recordIds.length === 0) return [];
    const before = deactivatedBeforeFailure;
    try {
      const released = await runForRecordChunks(
        appId,
        recordIds,
        (recordId) => ({ kind: "set_active", record_id: recordId, value: "0" }),
        (results, completedBefore, envelope) => {
          const failures = results.filter((result) => !result.ok || result.active !== false);
          const successful = results.length - failures.length;
          deactivatedBeforeFailure = before + completedBefore + successful;
          if (failures.length === 0) return;
          const first = failures[0];
          throw new RuntimeOperationError(
            `Bulk deactivation incomplete: ${deactivatedBeforeFailure}/${activeIds.length} command(s) acknowledged inactive; ${first.error ?? `MemoryRecord ${first.record_id ?? "unknown"} did not acknowledge inactive`}. No later batch was sent; refresh/query state before retrying.`,
            envelope,
          );
        },
        queried.envelope,
      );
      return released.results;
    } catch (cause) {
      if (cause instanceof RuntimeOperationError) {
        const prefix = deactivatedBeforeFailure > 0 && !cause.message.startsWith("Bulk deactivation incomplete:")
          ? `Bulk deactivation interrupted after ${deactivatedBeforeFailure}/${activeIds.length} command(s) acknowledged inactive; `
          : "";
        throw new RuntimeOperationError(`${prefix}${cause.message}`, cause.envelope);
      }
      throw cause;
    }
  };
  const released = await release(activeIds.filter((recordId) => !memory.scripts.has(recordId)));
  // Each flag a script allocates, while that script still runs. One that reads
  // nothing has no address, so there is nothing there to put back.
  const puttingBack = [
    ...released.flatMap((result) => result.record_id !== null && allocated(result.record_id) && addressIsLive(result.record_id)
      && offValues.has(result.record_id) && !readsNothing(result) ? [result.record_id] : []),
    ...staleAllocated,
  ];
  const putBackToOff = async (recordIds: readonly number[], from: RuntimeEnvelope): Promise<RuntimeEnvelope> => {
    if (recordIds.length === 0) return from;
    const written = await runForRecordChunks(
      appId,
      recordIds,
      (recordId) => ({ kind: "set_value", record_id: recordId, value: offValues.get(recordId)! }),
      (results, _completedBefore, batchEnvelope) => {
        for (const result of results) {
          if (result.record_id === null) continue;
          const stale = !running.has(result.record_id);
          // By what it reads, not by the acknowledgement: the bridge answers
          // that the assignment was made, whatever the game holds after it.
          if (!result.ok || !holdsWritten(result.value, offValues.get(result.record_id)!)) {
            notPutBack.push({ recordId: result.record_id, error: notPutBackError(result, stale, batchEnvelope) });
            continue;
          }
          writtenOffIds.push(result.record_id);
          if (stale) correctedIds.push(result.record_id);
        }
      },
      from,
    );
    return written.envelope;
  };
  await putBackToOff(puttingBack, queried.envelope);
  await release(activeIds.filter((recordId) => memory.scripts.has(recordId)));

  if (activeIds.length > 0) {
    let verifiedBeforeFailure = 0;
    try {
      verified = await runForRecordChunks(
        appId,
        activeIds,
        (recordId) => ({ kind: "query", record_id: recordId }),
        (results, completedBefore, envelope) => {
          // The mutation phase deliberately switches the deepest record off first,
          // because an enclosing script destroys the records it created. Requiring
          // every one of those records to still answer therefore made the intended
          // successful end state indistinguishable from an error: child off, parent
          // off, parent destroys child, child query returns "MemoryRecord missing",
          // and Disable all threw - so the durable profile kept remembering cheats
          // the user had just switched off. A record that has ceased to exist after
          // its own deactivation was acknowledged is the desired outcome.
          const failures = results.filter((result) =>
            (!result.ok && result.error_code !== "record_missing")
            || (result.ok && result.active !== false)
          );
          const successful = results.length - failures.length;
          verifiedBeforeFailure = completedBefore + successful;
          if (failures.length === 0) return;
          const first = failures[0];
          throw new RuntimeOperationError(
            `Bulk deactivation verification incomplete: ${verifiedBeforeFailure}/${activeIds.length} record(s) re-queried inactive; ${first.error ?? `MemoryRecord ${first.record_id ?? "unknown"} did not verify inactive`}. No later verification batch was sent.`,
            envelope,
          );
        },
        queried.envelope,
      );
    } catch (cause) {
      if (cause instanceof RuntimeOperationError) {
        const prefix = verifiedBeforeFailure > 0 && !cause.message.startsWith("Bulk deactivation verification incomplete:")
          ? `Bulk deactivation verification interrupted after ${verifiedBeforeFailure}/${activeIds.length} record(s) re-queried inactive; `
          : "";
        throw new RuntimeOperationError(`${prefix}${cause.message}`, cause.envelope);
      }
      throw cause;
    }
  }
  // Every record that was switched off and declares an off key is put back to
  // it, after the release rather than before it, so the value the game keeps is
  // the one written last. A record that ceased to exist with its own script is
  // skipped: it has no address to write to and its absence is the desired end.
  // So is one in a script's memory, which was put back before that script went.
  let envelope = verified.envelope;
  // The freshest answer per record, not the first: a record can be read several
  // times in one verification and only the last one says whether it is still
  // there to be written to.
  const latest = new Map<number, RuntimeResult>();
  for (const result of verified.results) {
    if (result.record_id !== null) latest.set(result.record_id, result);
  }
  envelope = await putBackToOff(activeIds.filter((recordId) => {
    const answer = latest.get(recordId);
    return offValues.has(recordId) && !allocated(recordId) && answer?.ok === true && !readsNothing(answer);
  }), envelope);
  // Read again first, in this exact session: switching a script off destroys
  // the records it created, and one that is gone has nothing to write to and
  // its script's own disable is what put it back. Each write is then read back,
  // because a flag the game holds at its on key under a switch that says off is
  // the thing this is here to stop.
  if (staleOff.length > 0) {
    const reread = await queryRuntimeControlsPartial(appId, staleOff, envelope);
    envelope = await putBackToOff(
      reread.results.flatMap((result) => holdsOnKey(result) ? [result.record_id as number] : []), reread.envelope);
  }
  return {
    queried: unique.length,
    active: activeIds.length,
    deactivated: activeIds.length,
    deactivatedIds: activeIds,
    corrected: correctedIds.length,
    correctedIds,
    writtenOffIds,
    ...(notPutBack.length > 0 ? { notPutBack: { recordIds: notPutBack.map((item) => item.recordId), error: notPutBack[0].error } } : {}),
    envelope,
  };
}

/** Whether Cheat Engine answered that this record stands at nothing it can read. */
function readsNothing(result: RuntimeResult): boolean {
  return result.value?.trim() === "??";
}

/** `wasOff` is a switch that was off already and still held its on key. */
function notPutBackError(result: RuntimeResult, wasOff: boolean, envelope: RuntimeEnvelope): RuntimeOperationError {
  return new RuntimeOperationError(
    leadWithCause(
      result.error ?? `MemoryRecord ${result.record_id ?? "unknown"} read back ${describeReadBack(result.value)}`,
      wasOff
        ? "A cheat that was already switched off still held its on value and could not be put back to off, so it may still be running in the game."
        : "Every cheat was switched off, but one could not be put back to its off value, so that cheat may still be running in the game.",
    ),
    envelope,
  );
}

/** Whether a record still reads the value written to it, in any spelling of it. */
function holdsWritten(value: string | null, written: string): boolean {
  return value !== null && sameWrittenValue(value, written);
}

/** How Cheat Engine answered a read-back, in words a user can act on. */
function describeReadBack(value: string | null): string {
  const text = (value ?? "").trim();
  if (!text || text === "??") {
    return "no readable value, which usually means the script that creates this address is not enabled yet";
  }
  return text;
}
