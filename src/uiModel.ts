import { isArchiveFilename } from "./tableImport";
import type { GameSummary } from "./steam/client";
import type { BlockedTable, BlockedTableCause, CELaunchCapability, ConfiguredValue, GameContainerObservation, GameExecutable, GameRunHolds, GameExecutableListing, LocalLibrary, PluginUpdateState, ProviderSearchSummary, ProviderSourceStatus, RuntimeEnvelope, RuntimeResult, SelfTestCheck, StopQuiesce, SelfTestResult, StartupPreference, TableControl, TableDerivation, TableInspection, TableScanCheck, TableStatus } from "./types";

// One 1280x800 Game Mode viewport fits roughly six compact record rows beside
// the modal header, section/filter, pager and Apply/Cancel. Eight overflowed the
// screen and clipped the modal title on the target.
export const CONTROL_PAGE_SIZE = 6;
export const PROVIDER_PAGE_SIZE = 6;
/**
 * The most tables Manage draws on one page, before the screen is measured.
 *
 * It has a filter, a section heading, an explanatory row and a footer beside
 * its tables, which is different chrome from the search results, and a value
 * that happens to match today is not a reason to share a name.
 *
 * Six was written as the answer for a handheld and it is not: the screen was
 * the one paged list here that never measured anything, and on a Steam Deck's
 * 534 pixel page a page of six ran off the bottom. It is the starting point
 * now, and what the screen actually fits is read from the screen, the way the
 * results list and the cheat picker already read theirs.
 *
 * One budget for the whole screen, not one per list. Two sections paging six
 * each is twelve rows plus two pagers, two headings, the file row, the filter
 * and the way out, which is the unreachable screen the paging was added to
 * prevent, and is why Manage shows one ordered sequence rather than two lists.
 */
export const MANAGE_PAGE_SIZE = 6;

/**
 * How tall one table row is, for fitting a page of them to the screen.
 *
 * A constant because the row is a constant: one line of name over one line of
 * state, both clipped to one line and revealed under the controller ring, with
 * the row's own controls beside them.
 */
export const MANAGE_ROW_HEIGHT = 58;

/**
 * The fewest tables a page may hold before the measurement stops taking any.
 *
 * A list of two is still a list to page through. One is a screen that shows a
 * table at a time, which is worse than a page that runs a little long.
 */
export const MIN_MANAGE_ROWS = 2;

/**
 * A release, labelled the way the source wrote it.
 *
 * Three screens each put a `v` in front of whatever the provider advertised,
 * and GitHub advertises a tag verbatim: a repository tagged `v2` was shown as
 * `vv2` on every one of them. Prefixing is only right for a bare number, and it
 * is wrong for a tag that already carries a letter, a word or its own prefix.
 *
 * It formats what is stored rather than what is ingested, because origins
 * written before any of this are on devices now and will be read for as long as
 * those tables are kept.
 */
export function releaseLabel(version: string | null | undefined): string | null {
  const text = (version ?? "").trim();
  if (!text) return null;
  // Already a version label: `v2`, `V2.1`. Left as the source wrote it, apart
  // from the case of the marker itself, so two rows do not disagree on it.
  if (/^[vV]\d+(\.\d+)*$/.test(text)) return `v${text.slice(1)}`;
  // A bare release number, which is the one shape the prefix was written for.
  // Deliberately the whole string and not merely its first character: a tag
  // that starts with a digit is not necessarily a version, and `2026-08` is a
  // date the source chose to release under. Decorating it made this function
  // do the same kind of thing to a source's own label that it exists to stop.
  if (/^\d+(\.\d+)*$/.test(text)) return `v${text}`;
  // Anything else is a name rather than a number: `release-42`, `latest`,
  // `2026-08`, `1.2-rc1`.
  return text;
}
export const MAX_REMEMBERED_CONTROLS = 1024;
export const MAX_EFFECTIVE_STARTUP_ACTIONS = 2048;

// How long after a panel first has state to show it asks the authority once
// more, for the mutation the panel it replaced had already started.
//
// A panel Steam recreates while the quick-access panel is open never sees a
// visibility change, so reading again the moment its first status arrives is
// the only catch-up it gets, and that read is issued one round trip after the
// first one rather than at a moment related to the write. On the target the
// withdrawal landed 340 ms after the replacement panel had read the profile, so
// two reads that close together both miss it. This is one further read, once
// per panel, past the far side of the window that was actually observed. It is
// not polling: nothing repeats it, and a panel hidden or dismounted before it
// fires cancels it, because the next time this panel is shown it re-reads
// anyway.
export const PANEL_CATCH_UP_DELAY_MS = 1200;

const PROCESS_BASENAME_RE = /^[^\\/:*?"<>|\x00-\x1f]{1,255}\.exe$/iu;
const UNSAFE_PROCESS_DISPLAY_CONTROL_RE = /[\p{Cc}\p{Cf}]/u;
const MAX_PROCESS_NAME_BYTES = 1024;

export interface RuntimeAttachCandidate {
  name: string;
  pids: number[];
  /** True for a Wine/Proton/launcher helper that never owns a game's memory. */
  runtimeNoise?: boolean;
}

/** One launcher-scope answer to "who owns Cheat Engine, and is that known". */
export interface LaunchOwnershipView {
  /** Blocks a new launch for the selected game, and every global identity mutation. */
  blockedReason: string | null;
  /**
   * Blocks changing the registered Cheat Engine.
   *
   * Strictly wider than `blockedReason`: the backend refuses an identity change
   * while *any* game owns a live Cheat Engine, the selected one included, so
   * Import, Forget and the self-test were offered against a guaranteed
   * rejection whenever the selected game was the owner.
   */
  identityBlockedReason: string | null;
  /** The selected game holds a live owned Cheat Engine that Stop can act on. */
  ownedBySelected: boolean;
  /** Ownership is known to be incomplete or malformed; every action must fail closed. */
  ambiguous: boolean;
  /** Where the user has to go to clear an ambiguous ownership state. */
  repairHint: string | null;
}

/**
 * Ownership of the one Cheat Engine CE Decky may run is launcher-global, but the
 * panel used to read it three different ways: a same-AppID filter that dropped
 * malformed owners, a per-game live-operation test that only recognized
 * recovered/live records, and a snapshot that could belong to a different game
 * entirely. Each of them could report "clear" while the backend guard treated
 * the same state as owned, so Home offered install, import, forget and Start
 * actions that were guaranteed to be rejected. This is the single authority.
 *
 * `scopeAppId` is the AppID the capability was actually fetched for: launcher
 * scope is `null`, and a snapshot fetched for another game contributes only its
 * launcher-global facts.
 */
export function launchOwnership(input: {
  capability: CELaunchCapability | null;
  scopeAppId: number | null;
  selectedAppId: number | null;
  /** Why the last capability read failed, when it did. */
  readError?: string | null;
  nameOf?: (appId: number) => string | null;
}): LaunchOwnershipView {
  const { capability, scopeAppId, selectedAppId } = input;
  if (!capability) {
    const reason = input.readError
      ? `Cheat Engine launch state could not be read: ${input.readError}`
      : "Cheat Engine launch state could not be read. Refresh and try again.";
    return {
      blockedReason: reason,
      identityBlockedReason: reason,
      ownedBySelected: false,
      ambiguous: true,
      repairHint: "Advanced → Refresh",
    };
  }
  const name = (appId: number) => input.nameOf?.(appId) ?? `AppID ${appId}`;
  const owners = capability.owned_launch_owners ?? [];
  const unreadable = owners.find((owner) => owner.state === "invalid" || owner.state === "unreadable");
  if (capability.ownership_state_error) {
    const reason = `Cheat Engine ownership cannot be read: ${capability.ownership_state_error}`;
    return {
      blockedReason: reason,
      identityBlockedReason: reason,
      ownedBySelected: false,
      ambiguous: true,
      repairHint: "Advanced → Launch ownership",
    };
  }
  if (unreadable) {
    // A malformed record for the selected game used to fall through both
    // guards: the live-operation test did not recognize it and the owner
    // filter dropped it for having the selected AppID.
    const reason = `The Cheat Engine ownership record for ${name(unreadable.app_id)} is malformed and cannot be trusted.`;
    return {
      blockedReason: reason,
      identityBlockedReason: reason,
      ownedBySelected: false,
      ambiguous: true,
      repairHint: "Advanced → Launch ownership cannot be read",
    };
  }
  const elsewhere = owners.find((owner) => owner.app_id !== selectedAppId);
  if (elsewhere) {
    const reason = `Cheat Engine is still running for ${name(elsewhere.app_id)}. Select that game and stop it first.`;
    return {
      blockedReason: reason,
      identityBlockedReason: reason,
      ownedBySelected: false,
      ambiguous: false,
      repairHint: null,
    };
  }
  const sameScope = scopeAppId !== null && scopeAppId === selectedAppId;
  const ownedBySelected = Boolean(
    selectedAppId !== null
    && (
      owners.some((owner) => owner.app_id === selectedAppId)
      || (sameScope && capability.recovered?.app_id === selectedAppId)
      || (sameScope && capability.operations.some((operation) =>
        operation.app_id === selectedAppId && ["starting", "running", "connected"].includes(operation.state)))
    ),
  );
  return {
    blockedReason: null,
    // Only one Cheat Engine may run at a time, and replacing the registered one
    // means replacing what a running process is executing from.
    identityBlockedReason: ownedBySelected
      ? "Cheat Engine is running for this game. Stop it before changing the registered Cheat Engine."
      : null,
    ownedBySelected,
    ambiguous: false,
    repairHint: null,
  };
}

export function isExactRuntimeSession(
  envelope: RuntimeEnvelope | null,
  appId: number,
  tableSha256: string,
): boolean {
  if (!envelope?.connected || !envelope.session_current || !envelope.prepared || !envelope.status) return false;
  if (envelope.prepared.app_id !== appId || envelope.status.app_id !== appId) return false;
  if (envelope.prepared.table_sha256 !== tableSha256 || envelope.status.table_sha256 !== tableSha256) return false;
  if (envelope.prepared.session_id !== envelope.status.session_id) return false;
  if (envelope.prepared.ce_sha256 !== envelope.status.ce_sha256) return false;
  if (envelope.prepared.descriptor_sha256 !== envelope.status.descriptor_sha256) return false;
  return true;
}

/**
 * The live bridge holding this exact table, attached, with the table in it.
 *
 * Attached is not loaded. A Cheat Engine that could not open the table attaches
 * to the game anyway and reports itself perfectly healthy, with an address list
 * that answers "missing" for every record: nothing to switch on, nothing to
 * pin, and no live value to read. Every caller here means "this session can be
 * used now", so a stated load failure is not one of them - Home says so in its
 * own words, and an activation that finds this false starts Cheat Engine again
 * rather than quietly doing nothing. A bridge that states nothing is an older
 * one that never reported this at all, and is unchanged.
 */
export function isExactAttachedRuntime(
  envelope: RuntimeEnvelope | null,
  appId: number,
  tableSha256: string,
): boolean {
  return isExactRuntimeSession(envelope, appId, tableSha256)
    && Boolean(envelope?.status?.attached)
    && (envelope?.status?.opened_process_id ?? 0) > 0
    && envelope?.status?.table_load_state !== "failed";
}

/**
 * The live bridge target when it is not the one the profile will use next time.
 *
 * Advanced -> Retry attach updates the bridge's live target and PID only. The
 * prepared descriptor and the durable profile keep the old basename, so Home
 * could return to a healthy connected state while displaying one target and
 * actually controlling another - and the next session started from the old name
 * and repeated the attachment failure. Returns `null` when they agree.
 */
export function divergentLiveTarget(
  envelope: RuntimeEnvelope | null,
  profileTargetProcess: string | null | undefined,
): string | null {
  const live = envelope?.status?.target_process;
  if (!live || !profileTargetProcess) return null;
  if (!envelope?.status?.attached) return null;
  return live.toLowerCase() === profileTargetProcess.toLowerCase() ? null : live;
}

/**
 * The cap the backend puts on the executables it reports for one game.
 *
 * A list that reached it is a list that may have been cut, and a cut list
 * cannot prove anything is absent from it. The backend's own target-state
 * answer refuses to say `absent` on one for the same reason, and this is that
 * rule again on the panel side rather than a second opinion about it.
 */
const MAX_OBSERVED_WINDOWS_EXECUTABLES = 32;

/**
 * Whether this game is running its own programs and the saved target is not one.
 *
 * The check that catches a target chosen before the game had ever run. A table
 * can be authorized against an executable read out of the game's own folder,
 * which is the only evidence there is when nothing is running, and this is what
 * turns the first real start into the answer: the game is up, these are the
 * Windows programs it started, and the one saved for it is not among them.
 *
 * `divergentLiveTarget` is the other half and a different question: it is about
 * a Cheat Engine that has already attached to something else. This one fires
 * before anything attaches, which is where the wrong name actually costs a
 * press that does nothing.
 *
 * It takes the observation rather than the capability that holds it, because
 * the caller is the only thing that knows whether the snapshot it has was
 * fetched for the game it is describing. Handing it the capability invited the
 * panel to answer about whichever AppID was read last, which is the mistake
 * `index.tsx` records beside its own scoped observation.
 *
 * Everything that could make the absence unprovable answers `null`, because a
 * warning a user cannot act on is worse than none and the press it offers
 * overwrites a working target:
 *
 * - the observation saw nothing, which is a prefix that has not got going;
 * - the raw list reached the backend's own collection cap, so it may have been
 *   cut and cannot prove anything is missing from it. Counted before the
 *   validity filter, because the cap is about what was collected: filtering
 *   first let a full list of 32 lose one malformed name and pass as 31;
 * - nothing is left once the Wine and Proton machinery is dropped. That is the
 *   important one. It is what a prefix mid-startup looks like, and it is also
 *   what a game that has *exited* looks like, because `running` stays true
 *   while `wineserver`, the Proton chain and Steam's reaper still report the
 *   AppID. Returning the unfiltered list there offered `explorer.exe` as a
 *   one-press repair for a game that was not running at all.
 */
export function absentLiveTarget(
  game: GameContainerObservation | null | undefined,
  profileTargetProcess: string | null | undefined,
): readonly string[] | null {
  const target = (profileTargetProcess ?? "").trim();
  if (!game?.running || !target) return null;
  const collected = game.windows_executables ?? [];
  if (collected.length === 0 || collected.length >= MAX_OBSERVED_WINDOWS_EXECUTABLES) return null;
  const observed = collected.filter(isValidProcessBasename);
  if (observed.some((name) => name.toLowerCase() === target.toLowerCase())) return null;
  // What it did start, which is the repair. The Wine and Proton machinery is
  // dropped for the same reason the Review screen drops it: none of it ever
  // owns a game's memory, and a dozen of them turns a fix into a search.
  const candidates = withoutWineRuntimeProcesses(observed);
  return candidates.length > 0 ? candidates : null;
}

/** How long Auto-load leaves a game to load after its program starts. */
export const AUTOLOAD_SETTLE_MS = 10_000;

/**
 * How much longer Auto-load waits before starting Cheat Engine for this game.
 *
 * Counted from when the target program was started, which the backend reads
 * out of the process itself, rather than from when this panel first saw it: a
 * panel opened a minute into the game owes it nothing, and one that saw the
 * game appear owes it the whole wait. A table's scans run against code the game
 * may not have loaded yet in its first seconds, and a failure there is recorded
 * against the table. A start this panel cannot read waits for nothing, which is
 * what Auto-load did before, and a start in the future, which only a clock
 * moved under it can produce, waits no longer than the whole wait.
 */
export function autoloadSettleRemainingMs(
  game: GameContainerObservation | null | undefined,
  profileTargetProcess: string | null | undefined,
  nowMs: number,
): number {
  const target = (profileTargetProcess ?? "").trim().toLowerCase();
  if (!game?.running || !target) return 0;
  const started = Object.entries(game.windows_executable_started ?? {})
    .find(([name]) => name.toLowerCase() === target)?.[1];
  if (typeof started !== "number" || !Number.isFinite(started)) return 0;
  return Math.min(AUTOLOAD_SETTLE_MS, Math.max(0, started * 1000 + AUTOLOAD_SETTLE_MS - nowMs));
}

export function isValidProcessBasename(value: string): boolean {
  return value.normalize("NFC") === value
    && new TextEncoder().encode(value).length <= MAX_PROCESS_NAME_BYTES
    && !UNSAFE_PROCESS_DISPLAY_CONTROL_RE.test(value)
    && PROCESS_BASENAME_RE.test(value);
}

function stableProcessDisplayName(current: string, candidate: string, key: string): string {
  if (current === key) return current;
  if (candidate === key) return candidate;
  return candidate < current ? candidate : current;
}

export function runtimeAttachCandidates(processes: readonly [number, string][]): RuntimeAttachCandidate[] {
  const byName = new Map<string, RuntimeAttachCandidate>();
  for (const [pid, name] of processes) {
    if (!Number.isSafeInteger(pid) || pid < 1 || !isValidProcessBasename(name)) continue;
    const key = name.toLowerCase();
    const existing = byName.get(key);
    if (existing) {
      existing.name = stableProcessDisplayName(existing.name, name, key);
      existing.pids.push(pid);
      continue;
    }
    byName.set(key, { name, pids: [pid], runtimeNoise: isWineRuntimeExecutable(name) });
  }
  return [...byName.entries()]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    // The bridge's process snapshot is deliberately broad, so Wine services,
    // Proton helpers, crash reporters and store launchers all appear here. This
    // is the recovery route for an attachment that chose wrongly, so offering
    // them as equally valid targets is what made that recovery unstable. They
    // stay selectable - one of them can be the right answer for an unusual
    // game - but they are marked and ranked last so the exact-PID list opens on
    // something that can actually own game memory.
    .map(([, candidate]) => ({ ...candidate, pids: [...candidate.pids].sort((a, b) => a - b) }))
    .sort((left, right) => Number(left.runtimeNoise ?? false) - Number(right.runtimeNoise ?? false));
}

export interface ControlSection {
  key: string;
  label: string;
  path: readonly string[] | null;
  pinnedOnly: boolean;
}

function pathStartsWith(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length < path.length && prefix.every((segment, index) => path[index] === segment);
}

/**
 * How long one section may name itself in the picker.
 *
 * The picker is a full-width list and a name past this wraps, so nine of them
 * fill the screen. Measured against that list rather than picked: on the
 * development device an option of 95 characters fills the line exactly, so this
 * is where the line ends rather than a budget with room to spare in it.
 */
export const MAX_SECTION_LABEL = 96;

/**
 * How many times two options that read alike may be given back a group.
 *
 * A bound rather than a loop to exhaustion: every pass is another walk of the
 * whole list, the paths that reach it are pathological already, and a picker
 * that renders is worth more than one that is provably unambiguous. Two rows
 * that still read alike select what their own key says, never the wrong one.
 */
const MAX_SECTION_LABEL_PASSES = 8;

/**
 * One space where the author left several, and nothing at either end.
 *
 * A table author writes a heading, not a label: two spaces before a bracketed
 * note is the ordinary way one of these reads, and on a proportional list that
 * is a gap in the middle of a name rather than emphasis. It also costs
 * characters against the width of the line, which is the thing that decides
 * whether a name has to be cut at all.
 */
export function tidySegment(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * How many leading groups every section here has in common.
 *
 * A table author's own structure routinely begins with instructions rather
 * than with a category: one real table nests every one of its groups under
 * "[STEP 1] Auto Attach Process - Wait until FULLY loaded into game world" and
 * "[STEP 2] Enable / Initialize Table (Enable this SECOND)", so every option in
 * the picker opened with the same hundred and ten characters and the part that
 * told them apart was at the end of the third line.
 *
 * Never the whole of any path, because a section still has to name itself: with
 * one group the shared prefix is that group, and dropping it would leave the
 * option blank.
 */
export function sharedSectionDepth(paths: readonly (readonly string[])[]): number {
  // Nothing is repeated when there is only one of them. Read as "what this
  // section has in common with itself" it is the whole path, and the single
  // group in one real table lost the group it sits under for no gain at all.
  if (paths.length < 2) return 0;
  const limit = Math.min(...paths.map((path) => path.length)) - 1;
  let depth = 0;
  while (depth < limit && paths.every((path) => path[depth] === paths[0][depth])) depth += 1;
  return depth;
}

/**
 * How much of a path is a section that the picker already lists above this one.
 *
 * A group whose own parent is an option two rows up was spelling that parent
 * out again on every child, which is the same repetition `sharedSectionDepth`
 * removes, one branch down: it is what pushed three of this device's eight
 * Neon Bazaar options past the width of the list and made them read
 * `... > <leaf>`. A CT holds a group's descendants directly under it, so the
 * ancestor is always visible immediately above, and the row below reads as
 * what it is - the next level of the same outline.
 *
 * Deepest first: an option nested three groups down drops all of them, not the
 * outermost one.
 */
export function listedAncestorDepth(path: readonly string[], listed: ReadonlySet<string>): number {
  for (let depth = path.length - 1; depth > 0; depth -= 1) {
    if (listed.has(JSON.stringify(path.slice(0, depth)))) return depth;
  }
  return 0;
}

/**
 * What one section is called, once the picker has stopped repeating itself.
 *
 * What is left after the groups this section shares with the ones above it, and
 * then whole groups off the front while it does not fit the line. Nothing marks
 * that: what is dropped is either on the screen already, as the option this one
 * sits under, or is a heading with no cheats of its own that the picker never
 * offers, so a leading `... >` pointed at nothing a reader could go and look
 * at, and it cost two characters of the name to say so.
 *
 * The leaf is the part that tells one section from another, so it is the part
 * that survives. Length is marked once, at the end, and only when the leaf
 * alone is longer than the line: a name past that width wraps and pushes every
 * option below it down the screen, so it is cut where a reader has already
 * stopped rather than allowed to reflow the window.
 */
export function sectionLabel(path: readonly string[], shared: number, max = MAX_SECTION_LABEL): string {
  const rest = path.slice(shared);
  const segments = (rest.length > 0 ? rest : path.slice(-1)).map(tidySegment).filter(Boolean);
  // The separator between two levels of one path is the one this product
  // already uses for that, in the cheat rows on the panel behind this list.
  // What went is the *leading* mark, which was not a path at all.
  for (let start = 0; start < segments.length; start += 1) {
    const candidate = segments.slice(start).join(" \u203a ");
    if (candidate.length <= max) return candidate;
  }
  // Every group in front of it is gone and the section's own name still does
  // not fit the line. Only now is anything actually lost, and it is lost off
  // the end, where a reader has already stopped.
  const leaf = segments[segments.length - 1] ?? "";
  return `${leaf.slice(0, max - 1)}\u2026`;
}

/**
 * How many leading groups every one of these paths repeats, the whole of the
 * shortest included.
 *
 * The picker's own rule stops one short, because a section still has to name
 * itself there. A path shown as context beside a name it does not provide has
 * no such floor: what every row repeats tells the reader nothing, and a row
 * left with no context at all is exactly as informative as the row above it
 * that never had any. Paths with nothing in them are ignored rather than
 * making the answer zero, since a row showing no context repeats nothing.
 */
export function sharedContextDepth(paths: readonly (readonly string[])[]): number {
  const present = paths.filter((path) => path.length > 0);
  if (present.length < 2) return 0;
  const limit = Math.min(...present.map((path) => path.length));
  let depth = 0;
  while (depth < limit && present.every((path) => path[depth] === present[0][depth])) depth += 1;
  return depth;
}

export function controlSections(inspection: TableInspection | null, safeControls: readonly TableControl[]): ControlSection[] {
  const sections: ControlSection[] = [
    { key: "all", label: "All supported controls", path: null, pinnedOnly: false },
    { key: "pinned", label: "Pinned controls", path: null, pinnedOnly: true },
  ];
  if (!inspection) return sections;

  const descendantGroupPaths = new Set<string>();
  for (const candidate of safeControls) {
    for (let depth = 1; depth < candidate.path.length; depth += 1) {
      descendantGroupPaths.add(JSON.stringify(candidate.path.slice(0, depth)));
    }
  }
  const seenGroupPaths = new Set<string>();
  const groups: Array<{ key: string; path: readonly string[] }> = [];
  inspection.controls.forEach((control, index) => {
    if (control.kind !== "group" && !control.group_header) return;
    const pathKey = JSON.stringify(control.path);
    if (!descendantGroupPaths.has(pathKey)) return;
    if (seenGroupPaths.has(pathKey)) return;
    seenGroupPaths.add(pathKey);
    groups.push({ key: `group:${index}`, path: control.path });
  });
  // Named after every group is known, because what a section can leave out
  // depends on what the others say. Dropping the groups they all share and
  // keeping the leaf is what turns nine options that each fill three lines
  // into nine that each name themselves.
  const shared = sharedSectionDepth(groups.map((group) => group.path));
  // And what one section has in common with the section it sits inside, when
  // that one is an option of its own. Measured over the ten tables on the
  // development device: with this and the tidying above, none of their eighty
  // options has to be cut at all, where eight did.
  const listed = new Set(groups.map((group) => JSON.stringify(group.path)));
  const from = groups.map((group) => Math.max(shared, listedAncestorDepth(group.path, listed)));
  // Two options that read the same select different things, and a picker is
  // the one place that cannot be lived with: the row says nothing about which
  // of them it is. Each is given back one more group of its own path until they
  // differ, which is the same rule the table inspector uses for two cheat
  // values that clean down to the same text.
  for (let attempt = 0; attempt < MAX_SECTION_LABEL_PASSES; attempt += 1) {
    const seen = new Map<string, number>();
    const labels = groups.map((group, index) => sectionLabel(group.path, from[index]));
    for (const label of labels) seen.set(label, (seen.get(label) ?? 0) + 1);
    let grew = false;
    labels.forEach((label, index) => {
      if ((seen.get(label) ?? 0) > 1 && from[index] > 0) {
        from[index] -= 1;
        grew = true;
      }
    });
    if (!grew) break;
  }
  groups.forEach((group, index) => {
    sections.push({
      key: group.key,
      label: sectionLabel(group.path, from[index]),
      path: group.path,
      pinnedOnly: false,
    });
  });
  return sections;
}

export function controlsForSection(
  controls: readonly TableControl[],
  section: ControlSection,
  pinned: readonly number[],
): TableControl[] {
  if (section.pinnedOnly) {
    const pinnedIds = new Set(pinned);
    return controls.filter((control) => control.id !== null && pinnedIds.has(control.id));
  }
  if (!section.path) return [...controls];
  return controls.filter((control) => pathStartsWith(control.path, section.path!));
}


export interface RuntimeStateLike {
  record_id: number | null;
  active: boolean | null;
  value: string | null;
}

/**
 * The selection to persist for this exact table after a verified Apply.
 *
 * `pluginManaged` names the records CE Decky decided about itself, which carry
 * no user intent: a script switched on only because a cheat inside it was
 * selected is machinery, not a choice. Remembering one meant a later session
 * restored a running script with every cheat under it off - and it was never
 * needed, because auto-load already derives the scripts a remembered record
 * requires from the table's own structure.
 */
export function rememberedSelection(
  controls: readonly TableControl[],
  states: readonly RuntimeStateLike[],
  previous: readonly StartupPreference[],
  touchedActive: ReadonlySet<number>,
  touchedValues: ReadonlySet<number>,
  pluginManaged: ReadonlySet<number> = new Set(),
): StartupPreference[] {
  const controlById = new Map(controls.flatMap((control) => control.id === null ? [] : [[control.id, control] as const]));
  const stateById = new Map(states.flatMap((state) => state.record_id === null ? [] : [[state.record_id, state] as const]));
  const previousById = new Map(previous.map((item) => [item.record_id, item]));
  const ids = new Set<number>([...previousById.keys(), ...touchedActive, ...touchedValues]);
  const remembered: StartupPreference[] = [];
  for (const recordId of [...ids].sort((a, b) => a - b)) {
    if (pluginManaged.has(recordId)) continue;
    const control = controlById.get(recordId);
    const state = stateById.get(recordId);
    if (!control) continue;
    const prior = previousById.get(recordId);
    if (!state) {
      // The record has no state row because it no longer exists - its enclosing
      // script was switched off, which is what destroys the records it created.
      // Dropping the entry here would silently keep a stale "active" preference
      // for an ID the user just switched off, and the next session would put it
      // back. An explicitly touched record therefore keeps its deliberate
      // inactive choice; an untouched one keeps whatever it had.
      if (touchedActive.has(recordId)) {
        // A switch's value follows its toggle here too. The record is gone, so
        // what is stored now is what the next session replays, and storing the
        // on key beside "off" writes the cheat's own on value into the game and
        // then releases it, which is the cheat on rather than off.
        const value = controlIsSwitch(control) ? switchValueFor(control, false) : prior?.value ?? null;
        remembered.push({ record_id: recordId, active: false, value });
      } else if (prior) {
        remembered.push(prior);
      }
      continue;
    }
    const active = touchedActive.has(recordId) ? state.active : prior?.active ?? null;
    // A switch's toggle is its value, so touching the one touches the other.
    // Remembering `active` alone would replay the activation next session with
    // nothing written, and a flag frozen at whatever the game happens to hold
    // is a cheat that reports itself on and is off.
    const valueTouched = touchedValues.has(recordId)
      || (controlIsSwitch(control) && touchedActive.has(recordId));
    // Cheat Engine reports `??` for a record it cannot read yet. Remembering
    // that would replay a meaningless write on the next session and would erase
    // the value the user actually chose, so keep the previous one instead.
    const read = valueTouched
      ? (control.kind === "value" || control.kind === "dropdown" ? displayableControlValue(state.value) : null)
      : null;
    // A switch's key as the table writes it, because a startup compares it with
    // that key and a record shown as hexadecimal reads back `00000000`.
    const keys = read === null ? undefined : switchValuesFor(control);
    const observed = keys && read !== null
      ? [keys.on, keys.off].find((key) => sameWrittenValue(read, key)) ?? read : read;
    // Where nothing could be read, the key its toggle was just left on, and not
    // the one remembered from before that press.
    const pressed = touchedActive.has(recordId) ? switchValueFor(control, state.active) : null;
    const value = valueTouched ? observed ?? pressed ?? prior?.value ?? null : prior?.value ?? null;
    if (active !== null || value !== null) remembered.push({ record_id: recordId, active, value });
  }
  return remembered;
}

/**
 * The startup action Cheat Engine refused to switch **on**, if any.
 *
 * Startup runs without anyone watching, so its refusals never reached the one
 * place that records a table as not working - and a table written for a
 * different build of the game fails here first, every launch, before the user
 * ever opens the picker.
 *
 * Only a refused enable qualifies, for the same reason it does in the picker: a
 * cheat that would not switch off is very likely still running in the game, and
 * calling the table unusable there misdescribes it.
 *
 * The direction comes from the result, not from the saved selection. The bridge
 * emits `activation_rejected` only after reading the record back and finding it
 * in the state that was *not* asked for, so the reported state is the exact
 * negation of the attempted one: `active: false` is a refused enable. Reading
 * it from the profile instead was wrong twice over - session preparation adds
 * the enclosing scripts a remembered cheat needs, and it also overrides a
 * parent saved as off to on when an active child requires it, so a saved
 * `false` is not evidence that off is what startup attempted. `target_exited`
 * is the same read-back from a game that had closed by then, and the question
 * is put for it too: the cheat may be what closed the game. `address_unresolved`
 * is a refused enable whose address resolved to nothing, and is asked about
 * with that explanation rather than the build one.
 */
export function refusedStartupEnable(results: readonly RuntimeResult[]): RuntimeResult | null {
  return results.find((result) =>
    result.generation === 0
    && !result.ok
    && (result.error_code === "activation_rejected" || result.error_code === "target_exited"
      || result.error_code === "address_unresolved")
    && result.record_id !== null
    // Never `!== true`: a record that reported no state at all says nothing
    // about which direction was attempted.
    && result.active === false,
  ) ?? null;
}

export function effectiveStartupPreferences(
  startup: readonly StartupPreference[],
  remembered: readonly StartupPreference[],
): StartupPreference[] {
  const byId = new Map(startup.map((item) => [item.record_id, { ...item }]));
  for (const item of remembered) {
    const base = byId.get(item.record_id);
    byId.set(item.record_id, {
      record_id: item.record_id,
      active: item.active !== null ? item.active : base?.active ?? null,
      value: item.value !== null ? item.value : base?.value ?? null,
    });
  }
  return [...byId.values()].sort((a, b) => a.record_id - b.record_id);
}

export function rememberedSelectionBudgetError(
  startup: readonly StartupPreference[],
  remembered: readonly StartupPreference[],
): string | null {
  if (remembered.length > MAX_REMEMBERED_CONTROLS) {
    return `This selection would remember ${remembered.length} controls; the safe per-table limit is ${MAX_REMEMBERED_CONTROLS}. Narrow the remembered selection before applying.`;
  }
  const actionCount = effectiveStartupPreferences(startup, remembered)
    .reduce((count, item) => count + Number(item.active !== null) + Number(item.value !== null), 0);
  if (actionCount > MAX_EFFECTIVE_STARTUP_ACTIONS) {
    return `This selection would create ${actionCount} autoload actions; the safe per-session limit is ${MAX_EFFECTIVE_STARTUP_ACTIONS}. Reduce startup/remembered fields before applying.`;
  }
  return null;
}

export interface StartupParentWarning {
  childId: number;
  parentId: number;
}

export function startupParentWarnings(
  controls: readonly TableControl[],
  startup: readonly StartupPreference[],
): StartupParentWarning[] {
  const configured = new Map(startup.map((preference) => [preference.record_id, preference]));
  const controlsByPlace = new Map<string, TableControl[]>();
  for (const control of controls) {
    if (control.id === null) continue;
    const key = JSON.stringify(control.structure);
    controlsByPlace.set(key, [...(controlsByPlace.get(key) ?? []), control]);
  }
  const warnings: StartupParentWarning[] = [];
  for (const child of controls) {
    if (child.id === null || !configured.has(child.id)) continue;
    for (let depth = 1; depth < child.structure.length; depth += 1) {
      const parents = controlsByPlace.get(JSON.stringify(child.structure.slice(0, depth))) ?? [];
      for (const parent of parents) {
        if (parent.id === child.id || configured.get(parent.id!)?.active === true) continue;
        warnings.push({ childId: child.id, parentId: parent.id! });
      }
    }
  }
  return warnings;
}

export function compactSha(value: string | null): string {
  return value ? `${value.slice(0, 12)}…` : "n/a";
}

export function pageCount(total: number, pageSize: number): number {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new Error("page size must be a positive integer");
  return Math.ceil(Math.max(0, total) / pageSize);
}

export function clampPage(page: number, total: number, pageSize: number): number {
  const pages = pageCount(total, pageSize);
  if (!Number.isFinite(page)) return 0;
  return Math.max(0, Math.min(Math.trunc(page), pages - 1));
}

export function pageItems<T>(items: readonly T[], page: number, pageSize: number): T[] {
  const safePage = clampPage(page, items.length, pageSize);
  const start = safePage * pageSize;
  return items.slice(start, start + pageSize);
}

export function stepPage(page: number, total: number, pageSize: number, direction: -1 | 1): number {
  const current = clampPage(page, total, pageSize);
  return clampPage(current + direction, total, pageSize);
}

/**
 * Whether a script this control cannot exist without cannot be addressed.
 *
 * A record inside a script does not exist until that script has run, so
 * switching the record on means switching its enclosing scripts on first. When
 * two MemoryRecords in the exact table share an enclosing script's ID, no
 * command names one of them - and the child was still offered, because
 * ambiguity was only ever checked on the record itself. Switching it on then
 * waits for something Cheat Engine never creates and reports the child as the
 * failure. A dependency that cannot be addressed makes the descendant
 * unactionable, exactly as the backend's startup plan now refuses it.
 */
/** Whether `outer` encloses `inner`, by where they sit rather than by what they are called. */
export function encloses(outer: readonly string[], inner: readonly string[]): boolean {
  return outer.length < inner.length && outer.every((token, index) => inner[index] === token);
}

function sameRecordPlace(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((token, index) => right[index] === token);
}

/**
 * Whether switching this record on is what the records inside it wait for.
 *
 * Only a script creates what is inside it, and one that only attaches Cheat
 * Engine to the game creates nothing: it opens a process by name, which can be
 * another than the exact one CE Decky attached to. So no press starts one for
 * a cheat inside it, and nothing there waits for it. Pressed by itself it is
 * the user's, as it always was.
 */
function createsRecords(control: TableControl): boolean {
  return control.kind === "script" && control.attach_only !== true;
}

function hasUnaddressableEnclosingScript(
  control: TableControl,
  controls: readonly TableControl[],
  ambiguous: ReadonlySet<number>,
): boolean {
  for (let depth = 1; depth < control.structure.length; depth += 1) {
    const prefix = control.structure.slice(0, depth);
    const ancestor = controls.find((candidate) =>
      candidate.id !== null
      && candidate.id !== control.id
      && candidate.kind !== "group"
      && !candidate.group_header
      && sameRecordPlace(candidate.structure, prefix),
    );
    // Only a script is a dependency: a value with records under it creates
    // none of them, so its being unaddressable leaves them reachable.
    // Nor is one that only attaches Cheat Engine, which nothing here starts.
    if (ancestor && ancestor.id !== null && createsRecords(ancestor) && ambiguous.has(ancestor.id)) return true;
  }
  // The script that allocates its address is another matter where two records
  // answer to that script's ID: it cannot be switched on, and the record is
  // drawn and switched as it was before that script was read as its owner,
  // because a cheat remembered on then must stay one that can be switched off
  // (`_with_needed_scripts`). `safeActionableControls` leaves out both records
  // of that ID, so nothing here names it.
  return false;
}

/** The script with this ID that allocates this record's address, where the table files the record outside it. */
function detachedOwner(control: TableControl, scripts: ReadonlyMap<number, TableControl>): TableControl | null {
  if (control.kind === "script") return null;
  const owner = scripts.get(control.owner_script_id ?? -1);
  return owner && !encloses(owner.structure, control.structure) ? owner : null;
}

function scriptsById(controls: readonly TableControl[]): Map<number, TableControl> {
  return new Map(controls.flatMap((control) => control.id !== null && control.kind === "script" ? [[control.id, control] as const] : []));
}

/** Whether two records read and write some of the same memory, as the inspector placed them. */
export function sharesStorage(one: TableControl, other: TableControl): boolean {
  const first = one.storage;
  const second = other.storage;
  return first != null && second != null && first[0] === second[0] && first[1] <= second[2] && second[1] <= first[2];
}

/** Whether what is written at the first of these records is all the second one reads. */
function holdsAllOf(one: TableControl, other: TableControl): boolean {
  return sharesStorage(one, other) && one.storage![1] <= other.storage![1] && other.storage![2] <= one.storage![2];
}

export function safeActionableControls(inspection: TableInspection | null): TableControl[] {
  if (!inspection) return [];
  const ambiguous = new Set(inspection.ambiguous_record_ids);
  return inspection.controls.filter((control) =>
    control.id !== null && control.kind !== "group" && !control.group_header && !ambiguous.has(control.id)
    && !hasUnaddressableEnclosingScript(control, inspection.controls, ambiguous),
  );
}

export function filterControls(controls: readonly TableControl[], query: string): TableControl[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...controls];
  return controls.filter((control) =>
    `${control.description} ${control.path.join(" ")} ${control.id ?? ""}`
      .toLowerCase()
      .includes(normalized),
  );
}

/**
 * Above this many declared values, a dropdown gets a search box of its own.
 *
 * The parser's ceiling on a value list was raised to 16384 for a real table
 * whose pickers declare 6508 items each, and that made those tables parse
 * without giving anyone a way to use them: the values went straight into one
 * Decky dropdown, which a controller walks one item at a time and offers no
 * search, no paging and no jump. A list this size is still walkable; past it
 * the list is narrowed by typing first.
 */
export const DROPDOWN_SEARCH_THRESHOLD = 24;
/** How many values are ever handed to one dropdown at once. */
export const DROPDOWN_VALUE_LIMIT = 24;

export interface DropdownValueMatches {
  /** Exactly the values the table declares, never more than the limit. */
  options: [string, string][];
  /**
   * How many of `options` are answers to the query.
   *
   * Separate from `options.length` because the record's own value is kept on
   * offer whether or not it matches, and it takes the place of a match when it
   * does not: counting the two together said "showing all 24 matching" on a
   * list that was showing 23 of them, and "nothing matches" beside a value
   * that was still on screen.
   */
  shown: number;
  /** How many of the table's values the query matches. */
  matched: number;
  /** How many the table declares in total. */
  total: number;
  /** Whether the record's own value is on offer only because it is that. */
  selectionKept: boolean;
}

/**
 * The values of one large dropdown that are worth offering right now.
 *
 * Matching is on the label and on the value itself, because a table's own item
 * list is written as `1:Fire` and a user looking for item 4211 has the number
 * rather than the name. The chosen value is always among the options even when
 * it does not match, so the dropdown can show what this record is set to; the
 * selection therefore stays one of the table's own declared values, which is
 * the only thing that may be written back to a read-only picker.
 */
export function matchingDropdownValues(
  values: readonly (readonly [string, string])[],
  query: string,
  selected: string | null,
  limit = DROPDOWN_VALUE_LIMIT,
): DropdownValueMatches {
  const normalized = query.trim().toLowerCase();
  const matches: [string, string][] = [];
  let matched = 0;
  let chosen: [string, string] | null = null;
  for (const [value, label] of values) {
    if (selected !== null && value === selected) chosen = [value, label];
    if (normalized && !`${label} ${value}`.toLowerCase().includes(normalized)) continue;
    matched += 1;
    if (matches.length < limit) matches.push([value, label]);
  }
  if (!chosen || matches.some(([value]) => value === chosen![0])) {
    return { options: matches, shown: matches.length, matched, total: values.length, selectionKept: false };
  }
  // The record's own value goes at the top and takes a slot rather than an
  // extra one, so the number of options stays bounded. What it costs is one
  // matching value, and that is counted separately from the total number
  // rendered, because a screen that says it is showing all the matches while
  // one of them was dropped for the selection is telling the user something
  // that is not true about a list they cannot see the end of.
  if (matches.length >= limit) matches.pop();
  return {
    options: [chosen, ...matches],
    shown: matches.length,
    matched,
    total: values.length,
    selectionKept: true,
  };
}

/** What a narrowed value list is showing, and out of how much. */
export function describeValueChoices(choices: DropdownValueMatches): string {
  const kept = choices.selectionKept
    ? " The value this record is set to is kept at the top."
    : "";
  if (choices.matched === 0) {
    return `Nothing matches. This record declares ${choices.total} values.${kept}`;
  }
  const shown = choices.shown < choices.matched
    ? `Showing ${choices.shown} of ${choices.matched} matching`
    : `Showing all ${choices.matched} matching`;
  return `${shown} \u00b7 ${choices.total} declared. Type above to narrow the list.${kept}`;
}

export function sortPinnedControls(controls: readonly TableControl[], pinned: readonly number[]): TableControl[] {
  const pinnedIds = new Set(pinned);
  return controls
    .map((control, index) => ({ control, index }))
    .sort((left, right) => {
      const pinDelta = Number(pinnedIds.has(right.control.id ?? -1)) - Number(pinnedIds.has(left.control.id ?? -1));
      return pinDelta || left.index - right.index;
    })
    .map(({ control }) => control);
}

export function latestRuntimeResult(results: readonly RuntimeResult[], recordId: number): RuntimeResult | null {
  for (let index = results.length - 1; index >= 0; index -= 1) {
    if (results[index].record_id === recordId) return results[index];
  }
  return null;
}

export function runtimeControlDescription(
  control: TableControl,
  results: readonly RuntimeResult[],
  pendingLabel?: string | null,
): string {
  if (control.id === null) return control.kind;
  if (pendingLabel) return `${control.kind} · ID ${control.id} · ${pendingLabel}`;
  const latest = latestRuntimeResult(results, control.id);
  if (!latest) return `${control.kind} · ID ${control.id} · not queried`;
  if (!latest.ok) return `${control.kind} · ID ${control.id} · ERROR ${presentableControlValue(latest.error) ?? "unknown"}`;
  const active = latest.active === null ? "" : latest.active ? " · active" : " · inactive";
  const presentable = latest.value === null ? null : presentableControlValue(latest.value) ?? "";
  const value = presentable === null ? "" : ` · value ${presentable}`;
  return `${control.kind} · ID ${control.id}${active}${value}`;
}

// Third-party stores are often present in the Steam library as their own entry,
// so a game started through one leaves two library apps reporting as running and
// the automatic selection has to give up. These are the launcher executables
// themselves - never a game - so dropping them can leave exactly one real
// candidate. Matching is only on the executable basename: a game can live
// below a store-owned directory such as `GOG Galaxy/Games`, so a parent path is
// not identity evidence and must never make CE Decky drop that game.
const KNOWN_LAUNCHER_EXECUTABLES: readonly string[] = [
  "epicgameslauncher.exe",
  "galaxyclient.exe",
  "gog galaxy.exe",
  "origin.exe",
  "eadesktop.exe",
  "ealauncher.exe",
  "battle.net.exe",
  "battle.net launcher.exe",
  "upc.exe",
  "ubisoftconnect.exe",
  "ubisoftgamelauncher.exe",
  "uplay.exe",
  "rockstarlauncher.exe",
  "socialclubhelper.exe",
  "playgameslauncher.exe",
  "amazon games.exe",
  "itch.exe",
  "playnite.desktopapp.exe",
  "playnite.fullscreenapp.exe",
  "steam.exe",
  "bethesdanetlauncher.exe",
  "glyphclient.exe",
  "riotclientservices.exe",
];

function normalizedPath(value: string): string {
  // Steam stores a shortcut target with its surrounding quotes, so an unquoted
  // basename comparison would silently never match.
  return value.trim().replace(/^"+|"+$/g, "").replace(/\\/g, "/").toLowerCase();
}

/** True when this executable is a store/launcher client rather than a game. */
export function isKnownLauncherExecutable(executable: string | null | undefined): boolean {
  if (!executable) return false;
  const path = normalizedPath(executable);
  const basename = path.slice(path.lastIndexOf("/") + 1);
  return KNOWN_LAUNCHER_EXECUTABLES.includes(basename);
}

// A Proton prefix runs a full Windows environment, so the live process table for
// one game also contains Wine's own services, Proton's helpers and the game's
// crash reporter. None of them ever owns the game's memory, and offering a dozen
// of them turns a controller choice into a guessing game.
//
// The backend already drops everything running out of the prefix's own Windows
// directory, which covers Wine's built-in programs whatever a future Proton
// names them. This list covers only what that rule cannot see: Proton helpers
// that live in the tool directory rather than in the prefix, the crash and
// telemetry helpers a game ships beside its own binary, and the same built-in
// names again as a second net. Names taken from the executables in the
// installed GE-Proton11-2 tree, not from recollection.
//
// Matching is only on the exact executable basename, never a path: a real game
// binary can live anywhere. Generic built-in names such as `find.exe` or
// `net.exe` are deliberately absent, because a game could plausibly ship one and
// the directory rule already covers them.
const WINE_RUNTIME_EXECUTABLES: readonly string[] = [
  // Wine services and identity-bearing programs.
  "explorer.exe",
  "services.exe",
  "winedevice.exe",
  "plugplay.exe",
  "rpcss.exe",
  "svchost.exe",
  "spoolsv.exe",
  "dllhost.exe",
  "conhost.exe",
  "ntoskrnl.exe",
  "winmgmt.exe",
  "wuauserv.exe",
  "wineboot.exe",
  "winebrowser.exe",
  "winecfg.exe",
  "wineconsole.exe",
  "winedbg.exe",
  "winefile.exe",
  "winemenubuilder.exe",
  "winemine.exe",
  "winemsibuilder.exe",
  "winepath.exe",
  "winevdm.exe",
  "winver.exe",
  "winhelp.exe",
  "winhlp32.exe",
  // Windows utilities Wine provides; none is ever a game binary.
  "rundll32.exe",
  "regsvr32.exe",
  "regedit.exe",
  "taskmgr.exe",
  "control.exe",
  "uninstaller.exe",
  "msiexec.exe",
  "tabtip.exe",
  "presentationfontcache.exe",
  "iexplore.exe",
  "wscript.exe",
  "cscript.exe",
  "mshta.exe",
  "powershell.exe",
  "notepad.exe",
  "wordpad.exe",
  "wmplayer.exe",
  "progman.exe",
  "oleview.exe",
  "dxdiag.exe",
  "msinfo32.exe",
  // Proton helpers that run from the tool directory, outside the prefix.
  "xalia.exe",
  "bridge.exe",
  "umu.exe",
  "belauncher.exe",
  "steamerrorreporter.exe",
  "steamwebhelper.exe",
  "steamservice.exe",
  "gameoverlayui.exe",
  // Crash and telemetry helpers games ship beside their own binary.
  "crashpad_handler.exe",
  "crashreportclient.exe",
  "unrealcefsubprocess.exe",
  "epicwebhelper.exe",
];

/**
 * Executables that positively identify a known anti-cheat as part of this game.
 *
 * Exact basenames only, taken from the launcher this project has actually
 * observed. Nothing here is inferred from a game title, and nothing acts on the
 * anti-cheat itself: this list exists so a security-relevant observation the UI
 * already makes reaches the policy layer instead of being consumed as
 * target-selection noise and discarded.
 */
const KNOWN_ANTI_CHEAT_EXECUTABLES: readonly string[] = [
  "belauncher.exe",
];

/** The known anti-cheat basename observed in this process set, if any. */
export function observedAntiCheat(processNames: readonly string[]): string | null {
  for (const name of processNames) {
    const path = normalizedPath(name);
    const basename = path.slice(path.lastIndexOf("/") + 1);
    if (KNOWN_ANTI_CHEAT_EXECUTABLES.includes(basename)) return basename;
  }
  return null;
}

/**
 * The refusal text for a game observed running a known anti-cheat.
 *
 * The documented boundary is offline/single-player use with warning or refusal
 * rather than bypass automation, and this is that refusal. It never disables,
 * hides from, or interferes with the anti-cheat in any way.
 */
export function antiCheatBlockedReason(processNames: readonly string[]): string | null {
  const observed = observedAntiCheat(processNames);
  if (!observed) return null;
  return `This game is running ${observed}, a known anti-cheat. CE Decky is for offline and single-player use and will not attach Cheat Engine to it.`;
}

/** True when this executable belongs to the Wine/Proton runtime rather than the game. */
export function isWineRuntimeExecutable(executable: string | null | undefined): boolean {
  if (!executable) return false;
  const path = normalizedPath(executable);
  const basename = path.slice(path.lastIndexOf("/") + 1);
  return WINE_RUNTIME_EXECUTABLES.includes(basename) || isKnownLauncherExecutable(basename);
}

/**
 * Drop Wine/Proton runtime processes from an observed target-process list.
 *
 * Filtering to nothing is a real answer, not a failure to hand back. Both lists
 * this classifies against are exact basenames, so an empty result means every
 * process observed so far is one that never owns a game's memory - normally
 * because Review was opened during startup, before the game's own binary
 * appeared. Returning the unfiltered list there let an ordinary race default
 * the target to a helper like `xalia.exe`, persist it to the profile on
 * `Use this table`, and then attach the table to that helper in later sessions
 * until the user repaired it by hand. The caller shows "not observed yet"
 * instead, and manual entry stays available as an explicit override.
 */
export function withoutWineRuntimeProcesses(candidates: readonly string[]): readonly string[] {
  return candidates.filter((candidate) => !isWineRuntimeExecutable(candidate));
}

/**
 * Programs that ship inside a game's folder and never own the game's memory.
 *
 * Only for executables read off the disk. The live-process lists above answer
 * the same question for what is actually running, and none of these ever
 * appears there in a healthy session, which is why they were never needed: a
 * crash handler runs after the game has stopped and a redistributable runs once
 * at install. Walking the folder is what puts them in front of a reader, and
 * `UnityCrashHandler64.exe` sits in the root of a Unity title beside the game's
 * own binary, which is the position that otherwise decides a default.
 *
 * Exact basenames, like every other list here, and deliberately short. A name
 * this does not know costs one more row in a picker the user is reading; a name
 * wrongly on it would hide a real game binary, which is the expensive mistake.
 */
const INSTALLED_HELPER_EXECUTABLES: readonly string[] = [
  "unitycrashhandler32.exe",
  "unitycrashhandler64.exe",
  "ueprereqsetup_x64.exe",
  "ueprereqsetup_x86.exe",
  "dxsetup.exe",
  "vcredist_x64.exe",
  "vcredist_x86.exe",
  "vc_redist.x64.exe",
  "vc_redist.x86.exe",
  "oalinst.exe",
  "dotnetfx.exe",
  "directx_setup.exe",
  "touchup.exe",
];

/**
 * The library entries this device can actually do anything with.
 *
 * Steam's library belongs to an account, so a second device lists every title
 * the first one has: a Steam Deck beside a Steam Machine offered 39 non-Steam
 * shortcuts while its own store held 6, and each of the other 33 is a game
 * whose files are on the other machine. Nine of its 22 installed Steam apps
 * were Proton builds and Steam Linux Runtimes, which are installed and are not
 * games. All of that is a thumbstick's worth of scrolling to reach the title
 * somebody actually came for.
 *
 * What is kept is what the device's own files say it has: an `appmanifest` that
 * says fully installed, or an entry in this device's own `shortcuts.vdf`. What
 * Steam calls a tool rather than a game is dropped even though it is installed.
 *
 * A library the backend could not read keeps everything. Hiding a game the user
 * has is the worse mistake of the two, and an unreadable answer is not evidence
 * that a game is missing.
 */
export function gamesOnThisDevice(
  games: readonly GameSummary[],
  library: LocalLibrary | null | undefined,
): readonly GameSummary[] {
  if (!library) return games;
  const installed = new Set(library.steam_app_ids ?? []);
  const unstartable = new Set(library.unstartable_app_ids ?? []);
  const shortcuts = new Set(library.shortcut_app_ids ?? []);
  return games.filter((game) => {
    if (game.isShortcut) {
      // The shortcut store is the only thing that knows a shortcut is this
      // device's, so an unreadable one means every shortcut stays.
      return library.shortcuts_reason !== null || shortcuts.has(game.appId);
    }
    if (library.reason !== null) return true;
    return installed.has(game.appId) && !unstartable.has(game.appId);
  });
}

/**
 * Whether an executable found in a game's folder is one worth offering at all.
 *
 * The Wine and launcher rule first, because a game folder can hold a store
 * client, and then the installers and crash handlers above.
 */
export function isInstalledGameExecutable(name: string): boolean {
  return isValidProcessBasename(name)
    && !isWineRuntimeExecutable(name)
    && !INSTALLED_HELPER_EXECUTABLES.includes(name.toLowerCase());
}

/**
 * The game's own executables, worth offering, best evidence first.
 *
 * Where Steam's own record answered, the order is Steam's: it lists what it
 * starts first and its options after, and `game/bin/win64/cs2.exe` being three
 * directories down says nothing against it.
 *
 * Where a walk of the folder is all there is, depth is the whole of the ranking
 * and it is not a guess about names: the executable that owns a game's memory
 * is at the root far more often than not, and Half-Life 2 is the case that
 * shows what the alternative costs. Its root holds exactly `hl2.exe` while
 * `bin/` holds thirty-odd SDK compilers, all of which read like plausible
 * programs and none of which is the game.
 */
export function installedGameExecutables(
  listing: GameExecutableListing | null | undefined,
): readonly GameExecutable[] {
  // What Steam declares is kept whatever it is called. The list below exists to
  // clean up a walk of a folder, where a crash handler and a redistributable sit
  // beside the game and read exactly like it, and none of those is ever a launch
  // entry. Steam does start some games through a store client of its own, and
  // dropping that left a screen with Steam's answer taken and no walk behind it:
  // no candidates at all, for a game whose program is perfectly well known.
  if (listing?.source === "steam") {
    return (listing.executables ?? []).filter((item) => isValidProcessBasename(item.name));
  }
  const found = (listing?.executables ?? []).filter((item) => isInstalledGameExecutable(item.name));
  return [...found].sort((left, right) =>
    left.depth - right.depth
    || left.directory.localeCompare(right.directory)
    || left.name.localeCompare(right.name));
}

/**
 * The executable Steam itself starts for this game, where Steam says so.
 *
 * This is the strongest thing that can be known about a game that has never
 * run, and it is not read off a disk: the client cannot start a game without
 * knowing what to start, and this is that same record, for the branch this
 * device actually has installed. Half-Life 2 is why it matters. Its folder
 * holds twenty-eight Windows executables and Steam's record holds one line,
 * `hl2.exe`.
 *
 * It is still not a claim that this executable owns the game's memory: a game
 * that starts through a launcher of its own declares the launcher, which is
 * exactly what Steam starts. So it is a default the reader confirms with the
 * press that uses the table, and the first real launch checks it - the panel
 * says so when the game is running and the saved process is not among what it
 * started.
 */
export function declaredLaunchExecutable(
  listing: GameExecutableListing | null | undefined,
): string | null {
  if (listing?.source !== "steam") return null;
  return installedGameExecutables(listing).find((item) => item.declared)?.name ?? null;
}

/**
 * The one executable in a game's own root, where the root holds exactly one.
 *
 * This is the only thing read off a disk that may preselect anything, and the
 * condition is deliberately the strictest one available: one candidate at the
 * top level of the game's own folder, with nothing else there to be confused
 * with. Two of them is not a weaker version of this case, it is a question, and
 * the reader answers it.
 *
 * It is still not a claim that this executable owns the game's memory. Nothing
 * off a disk can be: the game has never run. What it is, is a choice the reader
 * confirms with the press that uses the table, on a screen that says where the
 * name came from, and which the first real launch checks - the panel says so
 * when the game is running and the saved process is not among what it started.
 */
export function soleInstalledExecutable(
  listing: GameExecutableListing | null | undefined,
): string | null {
  const root = installedGameExecutables(listing).filter((item) => item.depth === 0);
  return root.length === 1 ? root[0].name : null;
}

/**
 * Choose the target process the Review modal starts on.
 *
 * The user should not have to know which of a game's Windows executables owns
 * its memory, so a default is always offered when anything at all is known;
 * only a table that names nothing for a game that is not running leaves the
 * manual entry selected.
 *
 * Ranked by how exact the evidence is, never by how a name reads. Matching a
 * game's display name against its executables was considered and rejected on
 * target evidence: for `Lumen Hollow: Voyage 12` it scores the launcher
 * `Voyage12_Steam.exe` highest while the executable that actually owns the
 * game's memory, `LumenHollow-Win64-Shipping.exe`, shares nothing with the title.
 * The launch executable is used as the inverse signal instead, which is exact.
 */
export function defaultTargetProcess(input: {
  confirmed?: string | null;
  tableHints?: readonly string[];
  observed?: readonly string[];
  launchExecutable?: string | null;
  /**
   * What this game holds, ranked below everything observed.
   *
   * Reached only when nothing else says anything: no process confirmed for this
   * game, nothing running, and a table that names none. That is the case this
   * was added for, and before it the screen had no candidate at all and its one
   * press could not be made until the game had been started once. Steam's own
   * launch record answers it exactly where it is available, and a walk of the
   * game's folder is what is left when it is not.
   */
  installed?: GameExecutableListing | null;
}): string {
  const tableHints = (input.tableHints ?? []).filter(isValidProcessBasename);
  const observed = (input.observed ?? []).filter(isValidProcessBasename);
  const launcher = input.launchExecutable ? processBasename(input.launchExecutable) : "";
  const notTheLauncher = (candidates: readonly string[]) =>
    candidates.find((candidate) => candidate.toLowerCase() !== launcher) ?? candidates[0] ?? "";

  // A process the user already confirmed for this game normally stays
  // confirmed. The one exception is stronger fresh evidence that the saved
  // choice is the exact executable Steam asked Proton to launch and another
  // game process is running beside it. This repairs an older automatically
  // accepted launcher default without guessing from names. A table that
  // explicitly names that launcher can still select it in the hinted branch.
  const confirmed = input.confirmed && isValidProcessBasename(input.confirmed) ? input.confirmed : "";
  const confirmedIsLauncher = Boolean(confirmed && launcher && confirmed.toLowerCase() === launcher);
  const runningAlternative = observed.some((candidate) => candidate.toLowerCase() !== launcher);
  if (confirmed && (!confirmedIsLauncher || !runningAlternative)) return confirmed;

  if (observed.length > 0) {
    // A name the table carries that is also running right now. Cheat Engine
    // matches process names case-insensitively, so use the observed spelling.
    const hinted = new Set(tableHints.map((hint) => hint.toLowerCase()));
    const running = observed.filter((candidate) => hinted.has(candidate.toLowerCase()));
    if (running.length > 0) return notTheLauncher(running);
    // The table names something, but nothing running answers to it. Two tables
    // for the same reviewed game name `LumenHollowEos-Win64-Shipping.exe`, which is
    // the Epic build; what the user is running is the truth, not the hint.
    return notTheLauncher(observed);
  }

  // Nothing is running, so the table's own hint is the best evidence there is.
  if (tableHints.length > 0) return notTheLauncher(tableHints);

  // And where the table names nothing either, what Steam starts for this game,
  // which is the exact program the client would run rather than something read
  // off a disk. Failing that, the game's own files under the one condition that
  // leaves no question to answer: exactly one executable in the root of the
  // game's folder.
  return declaredLaunchExecutable(input.installed) ?? soleInstalledExecutable(input.installed) ?? "";
}

function processBasename(value: string): string {
  const path = normalizedPath(value);
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * The executable name inside a launch target, with the spelling it was written
 * with.
 *
 * `processBasename()` exists for evidence matching and lower-cases for it.
 * Steam records a shortcut's target and Proton reports a launch target as the
 * user or the packager spelled it, and that spelling is what a person
 * recognises in a list and what gets stored as the target process.
 */
export function launchExecutableBasename(value: string | null | undefined): string {
  if (!value) return "";
  const text = value.trim().replace(/^"+|"+$/g, "").replace(/\\/g, "/");
  return text.slice(text.lastIndexOf("/") + 1);
}

/**
 * Drop launcher entries from an ambiguous running-game observation.
 *
 * Returns the original list whenever filtering would leave nothing, so a
 * misclassified entry can never hide the only running game.
 */
/**
 * The two ways a search result can be recognised as a table already proved bad.
 *
 * A result carries a provider row always and an advertised content digest only
 * sometimes, so the digest alone left the mark invisible on most rows. Both
 * lookups are built from one record, and built in one place because the panel
 * needs them at open and the search screen needs them again after it clears
 * some: a detached modal never sees its props change.
 */
export interface BlockedMark {
  /** What clears this record: the digest, or the row a digest-less one holds. */
  sha256: string;
  /** The recorded sentence, for a screen with room to read one. */
  reason: string;
  /** The same statement in one token, for a screen that has room for a chip. */
  cause: BlockedTableCause;
  /** When it was recorded, seconds since the epoch, so newest wins by itself. */
  recordedAt: number;
}

export interface BlockedLookups {
  /** Exact table SHA-256 to the mark on it. One digest is one record. */
  byDigest: Record<string, BlockedMark>;
  /**
   * `provider:artifact_id` to every record reached through that row, newest first.
   *
   * A list rather than one mark, because one provider row serves several
   * revisions over the years and each of them can earn its own record: a table
   * that came straight back off in March, and the file being gone in August,
   * are two true statements about the same row and neither replaces the other.
   * Collapsing them let whichever the loop happened to write last stand for all
   * of them, so a source failure could be hidden behind an old exact-byte
   * refusal, and clearing the row's marks took one press per record with the
   * next one appearing only after the first was gone.
   */
  byArtifact: Record<string, BlockedMark[]>;
}

/**
 * Short display names for the providers CE Decky knows by id.
 *
 * A provider id is a lowercase token and reads like one, and a screen that
 * names a provider must never name the wrong one: the download screen was
 * titled after Playground whatever provider the artifact came from, which on
 * this device was FearLess for the whole session.
 */
const SHORT_PROVIDER_NAMES: Record<string, string> = {
  fearless: "FearLess",
  playground: "Playground",
  github: "GitHub",
  thecheatscript: "The Cheat Script",
  vgtimes: "VGTimes",
  // Searched by no version of this plugin any more. The name stays because a
  // table imported while it was still a source keeps its origin, and a row that
  // names where it came from should keep saying it in words.
  opencheattables: "OpenCT",
};

/** The provider's short name, or the best fallback the caller has. */
export function providerShortName(provider: string, fallback?: string | null): string {
  return SHORT_PROVIDER_NAMES[provider] ?? (fallback || provider);
}

/**
 * What one blocked record is identified and cleared by.
 *
 * The backend sends it, and this derives it anyway: the panel and the backend
 * are briefly out of step across a plugin reload, and a record from before this
 * field existed still has to be clearable rather than throwing on a row.
 */
export function blockedKey(entry: BlockedTable): string {
  return entry.key ?? entry.sha256 ?? entry.origins?.[0] ?? "";
}

const BLOCKED_CAUSES: readonly BlockedTableCause[] = ["refused", "unusable", "encrypted", "gone", "unknown"];

/**
 * What one entry in the not-working list is called, game first.
 *
 * A file name is not an answer to "what is this table for". The list spans
 * every game and is read months later, and it was showing rows like
 * `winmm-x64.zip` and a raw `provider:artifact_id` key, neither of which named
 * a game or a table: the user could not tell whether the rows they had just
 * marked in one game's search were even in it. The game leads because that is
 * what the list is scanned by.
 *
 * The fallbacks are what identity the entry actually has: the downloaded file
 * name, else the digest that is its identity, else the provider row that is.
 */
export function blockedRowLabel(entry: BlockedTable): string {
  const name = entry.filename
    ?? (entry.sha256 ? entry.sha256.slice(0, 12) : entry.origins?.[0] ?? blockedKey(entry));
  return entry.game_name ? `${entry.game_name} · ${name}` : name;
}

/**
 * The longest a shortened recorded reason may be before it is cut.
 *
 * Long enough for the whole of the sentence the runtime writes for the failure
 * this record is almost always about, and short enough that a status line puts
 * the reason and the release in front of the reader together.
 */
const SHORT_REASON_MAX = 120;

/**
 * The head of a recorded reason, for a row that has to lead with something else.
 *
 * Two screens show these records and both of them are lists: a row is scanned
 * rather than read, and the durable sentence is written to be read once, in
 * full, by whoever is answering a bug report. The one the runtime writes for a
 * cheat that came straight back off is 230 characters, of which the first
 * clause says what happened and the rest explains why it usually happens - so a
 * row led with a paragraph, and the date, the release and the game it belongs
 * to were past the end of the line.
 *
 * This takes the first sentence and nothing else. The record itself is not
 * touched: it is evidence, the archive carries it whole, and the row still
 * reveals the rest of its own line under focus.
 */
export function shortBlockedReason(reason: string | null | undefined): string | null {
  const text = (reason ?? "").trim();
  if (!text) return null;
  // A sentence end is a full stop followed by a space, never a full stop on its
  // own: a version, a file name and a digest all carry one with no space after
  // it, and cutting there would end a row in the middle of `1.05.01`.
  const end = text.search(/\.\s/);
  const first = end >= 0 ? text.slice(0, end + 1) : text;
  if (first.length <= SHORT_REASON_MAX) return first;
  // Still too long for a row, so it is cut at a word rather than mid-token, and
  // marked as cut. The whole of it is one press or one reveal away.
  const cut = first.slice(0, SHORT_REASON_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > SHORT_REASON_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}\u2026`;
}

/**
 * The release a source stated for a stored table's newest download.
 *
 * One implementation of a rule three screens and the backend all needed, and
 * which the backend's own copy had already drifted from: the newest origin and
 * no other, because a version belonging to an earlier download is a different
 * table's release. A table opened from a local file has no origin and therefore
 * no release, which is the honest answer rather than a gap to fill from the
 * file itself - the `.CT` carries only `CheatEngineTableVersion`, which is the
 * version of Cheat Engine's table format.
 */
export function advertisedRelease(table: Pick<TableStatus, "origins"> | null | undefined): string | null {
  const origins = table?.origins ?? [];
  const newest = origins.length ? origins[origins.length - 1] : null;
  return releaseLabel(newest?.version);
}

/**
 * The release a not-working record was offered under, from wherever it is known.
 *
 * The record's own field first, because it is what was true when the mark was
 * written and it is the only one that survives the table being deleted. A copy
 * still on this device is the fallback, for a record written before the field
 * existed, and it is looked up by digest so it can only ever answer about these
 * exact bytes.
 */
export function blockedRelease(
  entry: BlockedTable,
  tables: readonly TableStatus[] = [],
): string | null {
  const recorded = releaseLabel(entry.table_version);
  if (recorded) return recorded;
  if (!entry.sha256) return null;
  return advertisedRelease(tables.find((table) => table.sha256 === entry.sha256));
}

/**
 * What one not-working row says under its name, in the order it is scanned in.
 *
 * When it happened, which release it was, which build of the game it was tried
 * against, and only then what happened. It used to open with the reason, which
 * for the failure this list is almost always about is a 230 character sentence
 * whose second half explains why that failure is usual: the row therefore led
 * with a paragraph and the three facts that place the record were past the end
 * of the line. The reason is still here and still reveals itself under focus,
 * shortened to its first sentence, and the whole of it is in the support
 * archive where a bug report reads it.
 */
export function blockedRowDetail(
  entry: BlockedTable,
  tables: readonly TableStatus[] = [],
): string {
  return [
    blockedRecordedOn(entry.recorded_at),
    blockedRelease(entry, tables),
    // The build it was tried against is what dates the evidence: a game update
    // is the ordinary reason a table stops working, and the same one is the
    // ordinary reason it starts working again.
    entry.game_version ? `game ${entry.game_version}` : null,
    shortBlockedReason(entry.reason),
  ].filter(Boolean).join(" \u00b7 ");
}

/** The day a record was made, which is all a user needs to place it. */
export function blockedRecordedOn(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const when = new Date(seconds * 1000);
  return Number.isNaN(when.getTime()) ? null : when.toISOString().slice(0, 10);
}

/**
 * What the record of refused tables holds, in one line, for the row above it.
 *
 * The row that summarises this record said how many entries there are and when
 * the newest arrived, and then nothing: the causes are in the help, deliberately,
 * because six lines of prose above three entries is a screen explaining itself.
 * That left the row a heading with no description while every row beside it has
 * one, and on Advanced the entries it stands for are on another screen, so what
 * it can usefully say is what cannot be read off them from here: how far the
 * record spreads, and how far back it goes. The screen that does list them uses
 * the same line, so the two cannot describe different records.
 *
 * The game leads, because that is what this list is scanned by. One game is
 * named; more are counted, since names here are long and the row is one line.
 * An entry keyed by a provider row rather than by bytes is counted apart, as
 * the one kind that never produced a file and so answers for a row instead of a
 * table.
 */
export function blockedRecordShape(tables: readonly BlockedTable[]): string | null {
  if (tables.length === 0) return null;
  const games = new Map<number, string | null>();
  let unattributed = 0;
  let withoutBytes = 0;
  let oldest: number | null = null;
  let newest: number | null = null;
  for (const entry of tables) {
    if (typeof entry.app_id === "number") games.set(entry.app_id, entry.game_name ?? null);
    else unattributed += 1;
    if (!entry.sha256) withoutBytes += 1;
    if (Number.isFinite(entry.recorded_at) && entry.recorded_at > 0) {
      oldest = oldest === null ? entry.recorded_at : Math.min(oldest, entry.recorded_at);
      newest = newest === null ? entry.recorded_at : Math.max(newest, entry.recorded_at);
    }
  }
  const parts: string[] = [];
  if (games.size === 1) {
    const [only] = [...games.values()];
    parts.push(only?.trim() || "one game");
  } else if (games.size > 1) parts.push(`${games.size} games`);
  if (unattributed > 0) parts.push(`${unattributed} for no game of this device's`);
  if (withoutBytes > 0) parts.push(`${withoutBytes} without a file of its own`);
  // Only where it says something the newest does not, which is a record that
  // has been collecting rather than one written this afternoon. The row already
  // carries the newest beside it, so a record made in one day would otherwise
  // print the same date twice.
  const since = oldest === null ? null : blockedRecordedOn(oldest);
  if (since && newest !== null && since !== blockedRecordedOn(newest)) parts.push(`since ${since}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function blockedTableLookups(tables: readonly BlockedTable[]): BlockedLookups {
  const byDigest: Record<string, BlockedMark> = {};
  const byArtifact: Record<string, BlockedMark[]> = {};
  for (const entry of tables) {
    // A record written before the cause was tracked, and one naming a cause
    // this panel does not know, both say only that the table does not work,
    // which is what the panel then says about it. The backend fails soft on the
    // same question for the same reason: the mark is a label on a record that
    // is refusing an import either way.
    const cause: BlockedTableCause = entry.cause !== undefined && BLOCKED_CAUSES.includes(entry.cause)
      ? entry.cause
      : "unknown";
    // A record whose file the source no longer has never produced bytes, so it
    // has no digest to look up by: the provider row is the whole of it. What a
    // row carries here is what clears it, which for those entries is the key.
    const recordedAt = Number.isFinite(entry.recorded_at) ? entry.recorded_at : 0;
    if (entry.sha256) byDigest[entry.sha256] = { sha256: entry.sha256, reason: entry.reason, cause, recordedAt };
    for (const origin of entry.origins ?? []) {
      (byArtifact[origin] ??= []).push({
        sha256: entry.sha256 ?? blockedKey(entry), reason: entry.reason, cause, recordedAt,
      });
    }
  }
  // Newest first, decided here rather than inherited from the order the record
  // arrived in: which of a row's marks drives its badge, its reason and its
  // download is a question about when they were written, and a reader that
  // depends on the caller having sorted them answers it by accident.
  for (const marks of Object.values(byArtifact)) marks.sort((left, right) => right.recordedAt - left.recordedAt);
  return { byDigest, byArtifact };
}

/**
 * The records that stop a download of a row that has not said what it serves.
 *
 * Not every not-working record does. `refused` is a statement about exact
 * bytes: Cheat Engine ran them and the record came straight back off, which is
 * what a table written for an older build of the game does, and which stops
 * being true when the game updates or the author republishes. The provider row
 * those bytes arrived through is how search recognises the post again; it is
 * not a claim that the post still holds them. `unknown` is the same statement
 * from a record that could not say more, and is read the same way.
 *
 * The other three describe what came through the row. The file is gone from it,
 * or what it served was not a table at all, or was an archive nothing here can
 * open. On a source that publishes no digest there is nothing to tell those
 * apart from what the row holds today, so they stop the download and
 * **Retry** is what says to try anyway.
 */
const SOURCE_LEVEL_BLOCKS: readonly BlockedTableCause[] = ["gone", "unusable", "encrypted"];

/**
 * The records that survive the source naming the bytes it will serve.
 *
 * `unusable` and `encrypted` are written against the exact digest of what was
 * downloaded, so a fresh result advertising a different digest is direct
 * evidence that the record is not about these bytes: the row was replaced, and
 * refusing the new file over the old one is refusing bytes nothing here has
 * ever seen. `gone` is the one cause with no digest of its own, because nothing
 * was ever downloaded for it, so it stays a fact about the row.
 */
const ROW_LEVEL_BLOCKS: readonly BlockedTableCause[] = ["gone"];

/**
 * Which half of a row a durable refusal actually refuses.
 *
 * One record is projected into both lookups: a table proven not to work is
 * keyed by its exact SHA and again by every provider row it was downloaded
 * from, so that the mark is visible on a source that advertises no digest.
 * Read as one answer, that projection said two different things at once. The
 * saved copy was refused, correctly, and the download was refused with it,
 * which is wrong: the bytes on this device are not the bytes the row would
 * serve next, and re-downloading is the only way the user finds out that the
 * source has published a fix.
 *
 * So the two are decided apart, and by what each record is about rather than
 * by which revision of the row happens to be on this device now. A row that
 * has served several revisions carries a record per revision, and an exact-byte
 * refusal of any of them, the one currently saved or an older one, refuses only
 * those bytes.
 *
 * What refuses the download depends on whether the source has said what it will
 * serve. Where it advertises a digest, that digest is the answer: bytes already
 * recorded as not working are refused, and every record naming other bytes is
 * about a revision this row no longer offers, so it refuses nothing. Only a
 * record with no digest of its own, which is the file being gone, is still
 * about the row. Where the source advertises nothing, there is nothing to tell
 * an old failure from the current file, so the newest failure of what came
 * through the row stands and **Retry** is what says to try it anyway.
 *
 * `history` is the third answer, and it refuses nothing. It is the newest
 * exact-byte refusal this row has earned that is neither of the other two: a
 * revision that came straight back off, on a row whose source has not been
 * accused of anything. A row that has only that and nothing on this device to
 * offer is worth naming and not worth pressing, because pressing it spends a
 * download to be told by the importer what its own badge already says, and
 * **Retry** is the press that says to try it anyway. A row that does hold a
 * usable copy is a different thing entirely, and this must never reach it.
 */
export function tableRowRefusals(
  lookups: BlockedLookups,
  row: {
    /** The digest the provider advertises for what this row would serve. */
    advertisedSha256?: string | null;
    /** `provider:artifact_id`, where a provider row is in play. */
    artifactKey?: string | null;
    /** The exact SHA of the copy already on this device, where there is one. */
    savedSha256?: string | null;
  },
): { download: BlockedMark | null; saved: BlockedMark | null; history: BlockedMark | null } {
  const saved = row.savedSha256 ? lookups.byDigest[row.savedSha256.toLowerCase()] ?? null : null;
  const origin = row.artifactKey ? lookups.byArtifact[row.artifactKey] ?? [] : [];
  const advertisedKey = row.advertisedSha256 ? row.advertisedSha256.toLowerCase() : null;
  // The source has named the bytes it will serve and they are already known not
  // to work. Nothing else here is that specific about a download.
  const advertised = advertisedKey ? lookups.byDigest[advertisedKey] ?? null : null;
  const blocks = advertisedKey ? ROW_LEVEL_BLOCKS : SOURCE_LEVEL_BLOCKS;
  const download = advertised ?? origin.find((mark) => blocks.includes(mark.cause)) ?? null;
  // History names a row that is not worth pressing. A row whose source has
  // named unblocked bytes is worth pressing whatever happened to the revisions
  // before them, so it has none.
  const history = download || (advertisedKey && !advertised)
    ? null
    : origin.find((mark) => mark.sha256.toLowerCase() !== (row.savedSha256 ?? "").toLowerCase()) ?? null;
  return { download, saved, history };
}

export function withoutKnownLaunchers<T>(
  candidates: readonly T[],
  executableOf: (candidate: T) => string | null | undefined,
): readonly T[] {
  const games = candidates.filter((candidate) => !isKnownLauncherExecutable(executableOf(candidate)));
  return games.length > 0 ? games : candidates;
}


/** Leaf name of a control: the part that identifies it inside its group. */
export function controlRowLabel(control: TableControl): string {
  const leaf = control.path.length ? control.path[control.path.length - 1] : "";
  return leaf.trim() || control.description.trim() || `Record ${control.id ?? "?"}`;
}

/** Parent breadcrumb of a control, empty when it has no enclosing group. */
export function controlRowContext(control: TableControl): string {
  return control.path.slice(0, -1).join(" \u203a ");
}

/**
 * True when this record is drawn as a plain on/off switch.
 *
 * The table itself says it only ever holds two values and which one is on, so a
 * list or a field would be asking the reader to say again what the toggle
 * beside it already says. The backend decides this; see `ct_inspector`.
 */
export function controlIsSwitch(control: TableControl): boolean {
  // A string, not merely "not null": a backend that predates this field sends
  // no field at all, and reading that as a switch would take the list away from
  // every two-entry record in the table.
  return typeof control.switch_on_value === "string"
    && control.switch_on_value !== ""
    && switchOffKey(control) !== null;
}

/**
 * The key that switches this record off, whatever number the author gave it.
 *
 * Sent with the on key, except by a backend from before a record without a list
 * could be a switch, where it is the other entry of the two.
 */
function switchOffKey(control: TableControl): string | null {
  if (typeof control.switch_off_value === "string") return control.switch_off_value || null;
  if (control.dropdown_values.length !== 2) return null;
  return control.dropdown_values.find(([value]) => value !== control.switch_on_value)?.[0] ?? null;
}

/** The key a switch record's toggle writes, or `null` when it is not one. */
export function switchValueFor(control: TableControl, active: boolean | null): string | null {
  if (active === null || !controlIsSwitch(control)) return null;
  // The off key has to be written: a record left at its on value with the
  // freeze released is a cheat still running under a switch that says off.
  return active ? control.switch_on_value : switchOffKey(control);
}

/**
 * Whether a read-back is the value that was written, as the bridge judges it.
 *
 * Cheat Engine answers in the record's own notation, so a `1` written to a
 * record shown as hexadecimal reads back `00000001`, an `ff` reads back
 * `000000FF`, and one written to a float may read back `1.0`. Compared as text
 * with the padding and the case of its digits dropped rather than through a
 * number, which would call two different 64-bit values the same.
 */
export function sameWrittenValue(left: string, right: string): boolean {
  const plain = (text: string) => {
    const digits = /^(-?)0*(\d+?)(?:\.(\d*?)0*)?$/.exec(text.trim());
    if (!digits) return /^0*([\da-f]+)$/i.exec(text.trim())?.[1].toLowerCase() ?? text.trim();
    const number = digits[2] + (digits[3] ? `.${digits[3]}` : "");
    return number === "0" ? "0" : digits[1] + number;
  };
  return plain(left) === plain(right);
}

/**
 * What a switch's row says when the game holds the other answer, else `null`.
 *
 * The toggle is whether Cheat Engine holds the record, and the game can differ:
 * a script starts with its own flags on, and a game writes its own bits. A row
 * reading off over a cheat that is running would otherwise be the only account
 * of it. Any third value is neither, and nothing is claimed about it.
 */
export function switchDisagreement(
  control: TableControl,
  active: boolean | null | undefined,
  live: string | null | undefined,
): string | null {
  if (typeof active !== "boolean" || live == null || !controlIsSwitch(control)) return null;
  if (!sameWrittenValue(live, switchValueFor(control, !active)!)) return null;
  return active ? "off in the game" : "on in the game";
}

/**
 * The one value a record may ever take, where its read-only list has one entry.
 *
 * There is nothing to choose and nothing else it accepts, so switching it on is
 * the whole answer and the value is written with it.
 */
export function soleListedValue(control: TableControl): string | null {
  return control.kind === "dropdown" && control.dropdown_read_only
    && control.dropdown_values.length === 1 && !controlIsSwitch(control)
    ? control.dropdown_values[0][0] : null;
}

/**
 * Toggles a value typed into a field still answers for.
 *
 * Until 0.9.40 a switch without a list of its own was drawn with a field, and
 * the value typed there was written while its script ran, whatever the toggle
 * said. It is still the answer until the toggle is touched, and after that only
 * where the two agree, here as in Auto-load (`_typed_for_startup`). A read-only
 * list with one entry lost its field the same way, and its one value is never
 * an answer for off.
 */
export function switchesStillTyped(
  controls: readonly TableControl[],
  configured: ReadonlyMap<number, string>,
  remembered: readonly StartupPreference[],
): Set<number> {
  const toggled = new Map(remembered.map((item) => [item.record_id, item.active]));
  return new Set(controls.flatMap((control) => {
    const typed = control.id === null ? undefined : configured.get(control.id);
    if (control.id === null || typed === undefined) return [];
    const active = toggled.get(control.id) ?? null;
    if (soleListedValue(control) !== null) return active === null ? [control.id] : [];
    if (!controlIsSwitch(control) || control.switch_source == null || control.switch_source === "list") return [];
    return active === null || (!active && sameWrittenValue(typed, switchValueFor(control, false)!)) ? [control.id] : [];
  }));
}

/**
 * Switches remembered on that are frozen at a number typed there, not at their on key.
 *
 * Freezing a flag at `0` is how such a cheat was kept off while its record had
 * a field, so being remembered on says nothing about the cheat being on.
 * Auto-load goes on writing that number until the toggle is used
 * (`_startup_value`), and a screen that offered the cheat as one left on would
 * switch on what was being kept off. What is remembered beside such a freeze is
 * Cheat Engine's read-back, `00000000` for a `0` typed at a record shown as
 * hexadecimal, so the two are compared as the numbers they are.
 */
export function switchesFrozenAsTyped(
  controls: readonly TableControl[],
  startup: readonly StartupPreference[],
  remembered: readonly StartupPreference[],
  configured: ReadonlyMap<number, string>,
): Set<number> {
  const typedAtStartup = new Map(startup.flatMap((item) => item.active === null && item.value !== null ? [[item.record_id, item.value] as const] : []));
  const merged = new Map(effectiveStartupPreferences(startup, remembered).map((item) => [item.record_id, item]));
  return new Set(controls.flatMap((control) => {
    const preference = control.id === null ? undefined : merged.get(control.id);
    if (control.id === null || preference?.active !== true || !controlIsSwitch(control)
      || control.switch_source == null || control.switch_source === "list") return [];
    const typed = configured.get(control.id) ?? typedAtStartup.get(control.id) ?? null;
    return typed !== null && declaredValue(control, typed) !== null && !sameWrittenValue(typed, control.switch_on_value!)
      && (preference.value === null || sameWrittenValue(preference.value, typed)) ? [control.id] : [];
  }));
}

/** Both keys of a switch record, for a desired state to carry, else undefined. */
export function switchValuesFor(control: TableControl): { on: string; off: string } | undefined {
  const on = switchValueFor(control, true);
  const off = switchValueFor(control, false);
  return on !== null && off !== null ? { on, off } : undefined;
}

/**
 * The switches a script would turn on by itself, and the key that turns each off.
 *
 * A table's Auto Assembler script declares its own defaults, and they are not
 * modest: one real table declares 22 of its 24 flags as on, with damage times
 * ten and enemies that can barely see. Switching that script on because one
 * cheat under it was asked for therefore switched on most of the table, while
 * the panel counted the one cheat and said `1 active`.
 *
 * So every switch a script CE Decky enables declares as on is written to its off
 * key, unless the user asked for that one. It is sent as an ordinary desired
 * state with no active of its own: the record does not exist until the script
 * has run, which is exactly the case the runtime client's deferred path already
 * waits out. Each carries the scripts it waits for in `after`, because its
 * record can exist before they run and read what their last run left there.
 */
export function switchesToHoldOff(
  scripts: readonly TableControl[],
  controls: readonly TableControl[],
  requested: ReadonlySet<number>,
  running?: ReadonlyMap<number, boolean | null>,
): HeldOffSwitch[] {
  // Only a flag whose own code was read and found to survive being written off.
  // A table's hook can turn a pointer into an offset, test the flag and, on the
  // branch taken when it is off, hand the game back the offset: the game then
  // reads it as an address and dies minutes later, with nothing to say a cheat
  // table was involved. What was not established stays on, and `switchesLeftOn`
  // is what names it.
  //
  // And only a flag whose record will exist: one inside an inner script this
  // press leaves off is never created, so its write waited for a record that
  // could not appear and failed the whole press. No script is started for it.
  return settledDefaults(scripts, controls, requested, running).held;
}

/**
 * The defaults a press writes off, and the ones it leaves on.
 *
 * One flag a table lists twice is one flag: it is written through one of its
 * records, and it is not left on because another of them was not written.
 */
function settledDefaults(
  scripts: readonly TableControl[],
  controls: readonly TableControl[],
  requested: ReadonlySet<number>,
  running: ReadonlyMap<number, boolean | null> | undefined,
): { held: HeldOffSwitch[]; left: TableControl[] } {
  const held: HeldOffSwitch[] = [];
  const left: TableControl[] = [];
  // Only a record placed beside another can be one already kept, which keeps a
  // script with thousands of flags from comparing every pair.
  const listed = (kept: readonly TableControl[], control: TableControl) =>
    control.storage != null && kept.some((other) => holdsAllOf(other, control) && holdsAllOf(control, other));
  const heldControls: TableControl[] = [];
  for (const item of switchCandidates(scripts, controls, requested, running)) {
    if (item.control.switch_off_is_safe === true && materializes(item.control, controls, running)) {
      if (!listed(heldControls, item.control)) {
        held.push(item);
        heldControls.push(item.control);
      }
    } else if (!listed(left, item.control)) left.push(item.control);
  }
  return {
    held,
    left: left.filter((control) => control.storage == null || !heldControls.some((other) => holdsAllOf(other, control))),
  };
}

/**
 * Whether every script this record sits inside will be running, so that the
 * record exists to be written. Without an answer about what runs, assumed.
 */
function materializes(
  control: TableControl,
  controls: readonly TableControl[],
  running: ReadonlyMap<number, boolean | null> | undefined,
): boolean {
  return !running || controls.every((candidate) =>
    candidate.id === null
    || !createsRecords(candidate)
    || !encloses(candidate.structure, control.structure)
    || running.get(candidate.id) === true);
}

/**
 * The cheats a script switches on that CE Decky has to leave on.
 *
 * The other half of the same rule, from the same candidates, so the two cannot
 * drift apart. A user who asked for one cheat and got three is owed the list,
 * because those three are running in their game and the panel's own count does
 * not show them: they are values in the game rather than records Cheat Engine
 * has activated.
 */
export function switchesLeftOn(
  scripts: readonly TableControl[],
  controls: readonly TableControl[],
  requested: ReadonlySet<number>,
  running?: ReadonlyMap<number, boolean | null>,
): TableControl[] {
  // Unsafe to write off, or not written because its record will not exist:
  // either way it is on in the game, at the value its script gave it.
  return settledDefaults(scripts, controls, requested, running).left;
}

/**
 * The script this record has to go off ahead of, where that script allocates
 * its address and the table files the record outside it: neither its depth nor
 * its place says so, and after the script its address is gone.
 */
export function scriptToGoOffBefore(control: TableControl, controls: readonly TableControl[]): { before?: number } {
  const owner = detachedOwner(control, scriptsById(controls));
  return owner ? { before: owner.id! } : {};
}

/** A default a script brings with it, the key that holds it off, and what it waits for. */
export interface HeldOffSwitch {
  control: TableControl;
  value: string;
  /** The script whose start brings the default. */
  script: number;
  /** Scripts this press starts that must have run before the write. */
  after?: number[];
}

/**
 * The scripts of `started` this record has to wait for: the ones around it, and
 * the one that allocates it where the table files the record elsewhere.
 */
export function scriptsToWaitFor(
  control: TableControl,
  controls: readonly TableControl[],
  started: readonly TableControl[],
): number[] {
  const around = new Set(enclosingScripts(control, controls).map((script) => script.id));
  return started.flatMap((script) => script.id !== null && script.kind === "script" && script.id !== control.id
    && (around.has(script.id) || control.owner_script_id === script.id) ? [script.id] : []);
}

/**
 * Every switch a script this press starts declares on and nobody asked for.
 *
 * Asked for is a record of the press, or one already on, or any other that
 * stands in the same memory: a table lists one flag twice, and writing it off
 * at the second switched off the cheat just chosen at the first.
 */
function switchCandidates(
  scripts: readonly TableControl[],
  controls: readonly TableControl[],
  requested: ReadonlySet<number>,
  running: ReadonlyMap<number, boolean | null> | undefined,
): HeldOffSwitch[] {
  const held = new Map<number, HeldOffSwitch>();
  const isAsked = (control: TableControl) => control.id !== null && (requested.has(control.id) || running?.get(control.id) === true);
  const asked = controls.filter((control) => control.storage != null && isAsked(control));
  for (const script of scripts) {
    // Only a script declares defaults; a value holding flags runs nothing.
    if (script.id === null || script.kind !== "script") continue;
    for (const control of controls) {
      if (control.id === null || control.id === script.id || isAsked(control)) continue;
      // The script whose start brings this flag's default, as the inspector
      // attributes it and as Auto-load reads it: the nearest script declaring
      // it above the record, or the one script allocating it where the table
      // files the record elsewhere. Never by name, because a sibling script
      // with the same name brings its own flags; and by place only for a
      // record the inspector attributed to no script, which an inspection made
      // before this was recorded leaves every record as.
      const owner = control.owner_script_id ?? null;
      const inside = encloses(script.structure, control.structure);
      if (owner !== null ? owner !== script.id : !inside) continue;
      // Only a flag this script declares as on: its address is a symbol the
      // script itself allocates, so it exists once the script has run, and
      // there is nothing to hold off about one the script leaves off anyway.
      // A declaration that could not be read holds nothing off, which is the
      // table behaving as it did before any of this.
      if (control.declared_default === null || control.declared_default !== control.switch_on_value) continue;
      if (asked.some((other) => sharesStorage(control, other))) continue;
      const off = switchValueFor(control, false);
      // The script that brought it, so a later report can say which one did.
      // Where only place decides, the innermost wins: a flag under two
      // nested scripts is that one's.
      // Its record is there before the script runs, filed inside it or not, and
      // what it reads then is not what the script will leave in it.
      if (off !== null) held.set(control.id, { control, value: off, script: script.id, after: [...new Set([script.id, ...scriptsToWaitFor(control, controls, scripts)])] });
    }
  }
  return [...held.values()];
}

/** What a stop of the owned Cheat Engine established about the game it left. */
export interface OwnedStopVerdict {
  /** Whether an owned Cheat Engine was running and was ended. */
  stopped: boolean;
  /** `true` only where every cheat was put down or the game has exited; `null` where nothing was asked. */
  cleanupConfirmed: boolean | null;
  /** The cheats the stop named as still on. */
  unsettled: readonly string[];
}

/**
 * Why no table may be started in this game now, or nothing where one may.
 *
 * Read from the backend's own hold, which it keeps on disk for every game a
 * stop could not prove clean and lifts only on proof that the run of the game
 * it was taken on is over.
 */
export function dirtyRunRefusal(holds: GameRunHolds | null | undefined): string | null {
  if (holds?.unreadable) {
    return `CE Decky starts no table while ${holds.error ?? "the record of which games have to be restarted could not be read"}. Clear it on Home to go on; nothing was saved or started.`;
  }
  const dirty = holds?.dirty;
  if (!dirty) return null;
  const what = dirty.unsettled > 0
    ? `${dirty.unsettled === 1 ? "One cheat" : `${dirty.unsettled} cheats`} from the last table could not be switched off`
    : "CE Decky could not confirm the cheats from the last table were switched off";
  return `${what}, and nothing can undo them now that its Cheat Engine has stopped. Restart the game before starting a table in it; nothing was saved or started.`;
}

/**
 * What Home says about a game the backend holds, or nothing where it holds none.
 *
 * Said before anything is pressed, because every start in that game is refused
 * until the game has been restarted. Clearing it is offered too: a device whose
 * process table never answers could otherwise hold that game for ever, and the
 * reader is told what clearing it without a restart costs.
 */
export function dirtyRunNotice(holds: GameRunHolds | null | undefined): string | null {
  // The record itself failing is said first, because while it cannot be read
  // every start in every game is refused, and while it cannot be saved a reload
  // would forget a game that has to be restarted.
  if (holds?.unreadable) {
    return `CE Decky starts no table while ${holds.error ?? "the record of which games have to be restarted could not be read"}. Clear starts that record over: a game it held that is still running unrestarted could then have a table started over what was left in it.`;
  }
  if (holds?.error && !holds.dirty) return `Take care: ${holds.error}.`;
  const dirty = holds?.dirty;
  if (!dirty) return null;
  const what = dirty.unsettled > 0
    ? `${dirty.unsettled === 1 ? "One cheat" : `${dirty.unsettled} cheats`} from the last table could not be switched off in this game`
    : "CE Decky could not confirm the last table's cheats were switched off in this game";
  return `${what}, so no table is started in it until it has been restarted. Clear this only if you already have: a table started over what is left may fail and be marked as not working.`;
}

/**
 * The one sentence about the cheats that stayed on, or nothing where none did.
 *
 * Named rather than counted: these are cheats running in somebody's game that
 * they did not ask for, and a number would leave them looking for which.
 */
export function leftOnSentence(left: readonly TableControl[]): string | null {
  if (left.length === 0) return null;
  const named = left.slice(0, 3).map((control) => controlRowLabel(control)).join(", ");
  const rest = left.length - Math.min(3, left.length);
  const which = rest > 0 ? `${named} and ${rest} more` : named;
  return `${left.length === 1 ? "One more cheat from this table is on" : `${left.length} more cheats from this table are on`}: ${which}.`
    + " CE Decky leaves those on because switching them off makes the table's own code hand the game a wrong address,"
    + " or because it could not read that code. Switching them off yourself can stop the game.";
}

/**
 * Whether a listed table's bytes carry the signature this Cheat Engine refuses.
 *
 * Only a recorded `true` says so. A record written before the store read the
 * question carries no answer, and a row that turned that into "not signed"
 * would be making the one claim it has no evidence for; the backend fills those
 * in from the bytes at startup, so the unknown state is brief and quiet.
 */
export function tableIsSigned(table: Pick<TableStatus, "has_signature"> | null | undefined): boolean {
  return table?.has_signature === true;
}

/**
 * The one line a derived row adds, naming the table CE Decky made it from.
 *
 * Twelve characters of the source digest, which is the identity the rest of the
 * product prints and enough to find the row it came from in the same list.
 */
export function derivedFromLabel(table: Pick<TableStatus, "derived_from">): string | null {
  const source = table.derived_from?.sha256;
  return source ? `derived from ${source.slice(0, 12)}` : null;
}

/**
 * The same two facts in the space a row has: what was taken out, and what it cost.
 *
 * A copy CE Decky made carries no origin, because no provider served these
 * bytes, so the row that names where a table came from is absent for exactly
 * the tables whose provenance is the least obvious. This is that row: the table
 * it was made from, what was removed, and whether any cheat went with it. The
 * whole account is one press away rather than on the row, because a screen that
 * explains itself in four lines is a screen that shows less of what it holds.
 */
export function derivedSummaryLine(
  derivation: TableDerivation | null | undefined,
  sourceFilename?: string | null,
): string | null {
  if (!derivation) return null;
  const parts: string[] = [];
  for (const transform of derivation.transforms) {
    if (transform === "remove-signature") parts.push("signature removed");
    else if (transform === "drop-unmatched-scans") {
      const scans = derivation.scans?.length ?? 0;
      parts.push(scans === 0
        ? "code for a missing pattern removed"
        : scans === 1 ? "code for 1 missing pattern removed" : `code for ${scans} missing patterns removed`);
    } else if (transform === "external-repair") parts.push("repaired outside CE Decky");
    else parts.push("a change this version cannot name");
  }
  // A record naming no transform at all is one the store refuses to write and
  // drops when it cannot read it, so this is the belt on that brace. What it
  // may not do is leave the row with a label and nothing under it, which is the
  // state this row exists to end.
  if (parts.length === 0) parts.push("what was changed is not recorded");
  const orphaned = derivation.orphaned?.length ?? 0;
  // The cost belongs on the row rather than behind the press, because it is
  // what makes this copy different from the table somebody chose.
  parts.push(orphaned === 0 ? "no cheat lost" : orphaned === 1 ? "1 cheat gone" : `${orphaned} cheats gone`);
  const source = sourceFilename?.trim() || derivation.sha256.slice(0, 12);
  return [`from ${source}`, ...parts].join(" · ");
}

/**
 * What CE Decky changed in a copy it made, and what that copy cost.
 *
 * Said on the copy rather than on the press that made it, because this is where
 * the consent for these exact bytes is given and they are not the bytes any
 * source served. Both halves are owed: what was removed, so a reader knows why
 * this table is not the one they found, and which of their cheats went with it,
 * so a table quietly missing what they came for is not something they discover
 * later.
 *
 * Every transform this build can apply is named here. An unknown one is
 * possible on a record written by a build that knew a transform this one does
 * not, and it is described as a change this build cannot name rather than
 * passed through as a symbol nobody can read.
 *
 * The long form of `derivedSummaryLine`, which is the row this opens from.
 */
export function derivedChangeSentence(derivation: TableDerivation | null | undefined): string | null {
  if (!derivation) return null;
  const source = derivation.sha256.slice(0, 12);
  // Somebody else's change, imported with its source named. CE Decky can say
  // which of the source's cheats the copy no longer offers, because it reads
  // both, and nothing about what the rest of the copy now does.
  if (derivation.transforms.includes("external-repair")) {
    const gone = derivation.orphaned ?? [];
    const named = gone.slice(0, 2).join(", ");
    const more = gone.length - Math.min(2, gone.length);
    const cost = gone.length === 0
      ? " Every cheat the original offers is in this copy."
      : ` ${gone.length === 1 ? "One cheat of the original is" : `${gone.length} cheats of the original are`} not in this copy: ${more > 0 ? `${named} and ${more} more` : named}.`;
    return `This copy was repaired outside CE Decky from ${source}. CE Decky did not make these changes and has not checked them, so read what it runs before allowing it.${cost}`;
  }
  const parts: string[] = [];
  for (const transform of derivation.transforms) {
    if (transform === "remove-signature") parts.push("removing the signature");
    else if (transform === "drop-unmatched-scans") {
      const scans = derivation.scans ?? [];
      const named = scans.slice(0, 2).join(", ");
      const rest = scans.length - Math.min(2, scans.length);
      const which = rest > 0 ? `${named} and ${rest} more` : named;
      parts.push(scans.length > 0
        ? `taking out the code that needed ${which}, which this game's program does not hold`
        : "taking out the code that needed a pattern this game's program does not hold");
    } else parts.push("making a change this version cannot name");
  }
  // A record carrying no transform at all is not one this can describe. The
  // store refuses to write one and drops one it cannot read, so this is the
  // belt on that brace rather than a case anybody has seen.
  if (parts.length === 0) return null;
  const what = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
  const orphaned = derivation.orphaned ?? [];
  // The cost, in the words the table is read in. No cheat lost is a finding
  // too: it is the difference between a repair and a table quietly missing
  // what somebody came for, and it is the common case.
  const named = orphaned.slice(0, 2).join(", ");
  const rest = orphaned.length - Math.min(2, orphaned.length);
  const cost = orphaned.length === 0
    ? " No cheat was lost."
    : ` ${orphaned.length === 1 ? "One cheat is" : `${orphaned.length} cheats are`} gone from this copy: ${rest > 0 ? `${named} and ${rest} more` : named}.`;
  return `CE Decky made this copy from ${source} by ${what}.${cost}`
    + " Nothing else in the table changed, and no source vouched for these bytes.";
}

/**
 * Whether there is a copy of this table to prepare, and something to prepare it for.
 *
 * Offered for exactly what there is to do. A signature is enough on its own:
 * Cheat Engine will not open the table at all. A missing pattern is enough only
 * when the backend has made the repair and proved it, which it answers before
 * this is asked - a press that refuses itself is the non-information an honest
 * refusal exists to remove. A copy that has already been made gets no press: it
 * is the thing the press produces.
 */
export function canPrepareCopy(
  table: Pick<TableStatus, "derived_from">,
  inspection: Pick<TableInspection, "has_signature"> | null,
  check: TableScanCheck | null | undefined,
): boolean {
  if (table.derived_from) return false;
  if (inspection?.has_signature === true) return true;
  return Boolean(check && check.missing.length > 0 && check.repairable === true);
}

/**
 * What a scan check found, as the one sentence Review says about it.
 *
 * Only a pattern that was looked for and is not there is worth a sentence.
 * A check that could not run, a pattern looked for in another of the game's
 * files and a pattern with no literal first byte to find are all silence here
 * and a line in the log: this screen may not tell a reader their table is
 * broken on the strength of a question nobody answered, and a check that fires
 * on a healthy table is the test every addition to this block has to pass.
 *
 * The names are the author's own symbols. They mean nothing to most readers and
 * everything to the one who opens the script, which is why at most two are
 * printed and the rest are counted.
 */
export function missingScanFinding(
  check: TableScanCheck | null | undefined,
  scanCount: number | null | undefined,
): string | null {
  const missing = check?.missing ?? [];
  if (!check || missing.length === 0) return null;
  const total = scanCount && scanCount > 0 ? scanCount : missing.length;
  // Proved absent from the whole of where its script looks, or merely not found
  // in the file this could read. The second is what a script searching the
  // running game for its pattern produces, and telling a reader their cheats
  // will do nothing on the strength of it sends them away from a table that
  // works.
  const proven = check.proven_missing ?? [];
  const which = (names: string[]): string => {
    const named = names.slice(0, 2).join(", ");
    const rest = names.length - Math.min(2, names.length);
    return rest > 0 ? `${named} and ${rest} more` : named;
  };
  if (proven.length === 0) {
    const found = missing.length === 1 ? "one was" : `${missing.length} were`;
    return `Of this table's ${total} byte patterns, ${found} not found in this game's main program: ${which(missing)}.`
      + " This table looks for those anywhere in the running game, so they may be in another file it loads."
      + " CE Decky reads the files on disk and cannot settle that here.";
  }
  const count = proven.length === 1 ? "one is" : `${proven.length} are`;
  // Three short sentences rather than two long ones, because this wraps on a
  // handheld. The last of them is not a hedge: Cheat Engine searches the
  // running game and this searched the program on disk, and a reader deciding
  // whether to keep looking for a different table is entitled to know that the
  // two can differ.
  return `Of this table's ${total} byte patterns, ${count} not in this copy of the game's program: ${which(proven)}.`
    + " Cheat Engine finds the game's code with those, so every cheat that needs one will do nothing."
    + " This was read from the program on disk, which is not always what Cheat Engine sees in the running game.";
}

/**
 * A pattern that matches in more than one place, as the one sentence about it.
 *
 * Cheat Engine's own documentation of its scanner says it "will return any
 * random match", so making a pattern unique is the table author's job and one
 * that is not unique here is a hook that may land in unrelated code. That is
 * worth a sentence because the table otherwise looks healthy: every pattern is
 * present, and the reader would have no reason to doubt it.
 *
 * Said as what was seen rather than as a count of the table: the check stops
 * looking once it has found a second place, so `3 of 28 are not unique` would
 * be claiming the other 25 are. And said of the game rather than of its
 * program, because a pattern the table names a file for was looked for in that
 * file: naming the program would be putting the finding on the wrong one.
 */
export function ambiguousScanFinding(check: TableScanCheck | null | undefined): string | null {
  const ambiguous = check?.ambiguous ?? [];
  if (!check || ambiguous.length === 0) return null;
  const named = ambiguous.slice(0, 2).join(", ");
  const rest = ambiguous.length - Math.min(2, ambiguous.length);
  const which = rest > 0 ? `${named} and ${rest} more` : named;
  return `${ambiguous.length === 1 ? "One of this table's byte patterns matches" : `${ambiguous.length} of this table's byte patterns match`} more than one place in this copy of the game: ${which}.`
    + " Cheat Engine takes any one of the places it matches, so a cheat built on one of those may change code it was not written for.";
}

/**
 * What this table does on its own, for the one sentence Review says about it.
 *
 * A script's declarations are the author's preset rather than the user's
 * choice, and a reader deciding whether to use a table is entitled to know it
 * switches most of itself on. Counted from what the scripts declare, so a table
 * whose declarations cannot be read says nothing rather than guessing, and a
 * table that declares nothing on says nothing either: there is no finding.
 */
export function scriptDefaultsOn(
  inspection: TableInspection | null,
): { on: number; switches: number; unsafe: number } | null {
  // Counted over what the picker will actually draw, so the number on this
  // screen is the number of switches the reader then meets: a record with a
  // duplicate ID, or one under a script whose address cannot be resolved, is
  // offered nowhere and may not be counted here either.
  const switches = safeActionableControls(inspection).filter((control) => controlIsSwitch(control));
  const declaredOn = switches.filter((control) => control.declared_default === control.switch_on_value);
  // The ones CE Decky will not switch off on the reader's behalf, because their
  // code was not read as surviving it: they stay on whenever their script runs.
  const unsafe = declaredOn.filter((control) => control.switch_off_is_safe !== true).length;
  return declaredOn.length > 0 ? { on: declaredOn.length, switches: switches.length, unsafe } : null;
}

/**
 * The one sentence Review says about what a table switches on by itself.
 *
 * "Only the ones you choose" is a promise, and it is made only where every
 * default can be held off: a flag whose code was not read as surviving that is
 * left on, and a reader told otherwise starts a game with cheats running that
 * the panel does not count.
 */
export function scriptDefaultsSentence(defaults: { on: number; switches: number; unsafe: number } | null): string | null {
  if (!defaults) return null;
  const lead = `Of this table's ${defaults.switches} on/off cheats, ${defaults.on} are switched on by the table itself.`;
  if (defaults.unsafe === 0) return `${lead} CE Decky turns on only the ones you choose.`;
  const one = defaults.unsafe === 1;
  const which = defaults.unsafe === defaults.on
    ? (one ? "It stays" : "They stay")
    : `${defaults.unsafe} of them ${one ? "stays" : "stay"}`;
  const rest = defaults.unsafe === defaults.on ? "" : " The rest are off unless you choose them.";
  return `${lead} ${which} on whenever another cheat from the same script is on, because CE Decky could not prove the game survives switching ${one ? "it" : "them"} off.${rest}`;
}

/**
 * What Disable all says it did: the cheats it switched off, and apart from
 * them the ones that were off already and still held their on value, which it
 * put back. Neither is counted as the other.
 */
export function disableAllSummary(deactivated: number, corrected: number): string {
  const plural = (count: number) => `${count} cheat${count === 1 ? "" : "s"}`;
  if (deactivated === 0 && corrected === 0) return "No cheat was active; Cheat Engine is still running.";
  const parts = [
    deactivated > 0 ? `Switched off ${plural(deactivated)}` : null,
    corrected > 0 ? `${deactivated > 0 ? "put" : "Put"} ${plural(corrected)} that ${corrected === 1 ? "was" : "were"} already off back to off` : null,
  ].filter(Boolean);
  return `${parts.join(" and ")}; Cheat Engine is still running.`;
}

/**
 * The off key a call that only switches things off may write, per record.
 *
 * The backend's answer, the one Stop CE acts on, never one worked out here: a
 * flag a table's script allocates is written off only where its own code was
 * read and found to survive it, and which records a script allocates is
 * something only the backend reads. Every switch's own off key used to be
 * written here, so Disable all wrote the one write that can crash a game a
 * minute later and Stop CE refuses. A switch with no key here is released.
 */
export function switchOffValues(
  inspection: Pick<TableInspection, "switch_off_values">,
  controls: readonly TableControl[],
): Map<number, string> {
  const ids = new Set(controls.flatMap((control) => control.id === null ? [] : [control.id]));
  return new Map((inspection.switch_off_values ?? []).filter(([recordId]) => ids.has(recordId)));
}

/**
 * This value as Cheat Engine may be given it: `null` where a read-only list does not declare it.
 *
 * Applied to what a profile saved, never to what the game holds: the backend
 * refuses such a write live, so sending a saved one failed an Apply part of the
 * way through, and startup leaves it out the same way. A row resolving its
 * value falls through to what the game holds instead.
 */
export function declaredValue(control: TableControl, value: string | null): string | null {
  if (value === null || control.kind !== "dropdown" || !control.dropdown_read_only) return value;
  return control.dropdown_values.some(([declared]) => declared === value) ? value : null;
}

/**
 * A value this profile holds for a record whose read-only list does not declare it.
 *
 * Saved while every list still took a typed value, which lasted until CE Decky
 * read Cheat Engine's read-only mark. Startup never writes it, so the row says
 * so rather than leaving the reader to wonder where their value went. A switch
 * is left out: its toggle is its value, and startup writes its key.
 */
export function storedValueOutsideList(
  control: TableControl,
  stored: readonly (string | null | undefined)[],
): string | null {
  if (control.kind !== "dropdown" || !control.dropdown_read_only || controlIsSwitch(control)) return null;
  const declared = new Set(control.dropdown_values.map(([value]) => value));
  return stored.find((value): value is string => typeof value === "string" && !declared.has(value)) ?? null;
}

/** True when this exact control accepts a typed value. */
export function controlAcceptsTypedValue(control: TableControl): boolean {
  if (controlIsSwitch(control)) return false;
  return control.kind === "value" || (control.kind === "dropdown" && !control.dropdown_read_only);
}

/**
 * How many names a refusal about empty values lists before it stops.
 *
 * Enough to find them on a page, short enough to stay one sentence. Past this
 * the count is the useful part: a user who switched on twelve of these is not
 * reading twelve names off a toast, they are going back to the list.
 */
const MISSING_VALUE_NAMES = 3;

/**
 * The cheats this Apply would switch on without the value they do nothing
 * without.
 *
 * A value or dropdown record is not finished by being switched on: Cheat Engine
 * freezes whatever the game happens to hold at that address, which is not what
 * the user asked for and is indistinguishable, afterwards, from a cheat that
 * did not work. Apply took it anyway, committed it to this table's startup
 * state, and reported success.
 *
 * Scoped to the records this Apply actually switches on. Two states are
 * deliberately outside it. A record that was already on and already had no
 * value is one this screen did not create, and refusing every Apply until it is
 * dealt with would block every other change the user came here to make. And
 * clearing the field of a record that is already on is a supported thing to
 * ask for: it drops the value this table has stored for the next session, and
 * it never writes a blank into a game that is holding a real number right now.
 */
export function controlsMissingRequiredValue(
  controls: readonly TableControl[],
  desired: ReadonlyMap<number, { active: boolean | null; value: string | null }>,
  switchedOn: ReadonlySet<number>,
): readonly TableControl[] {
  return controls.filter((control) => {
    if (control.id === null || !switchedOn.has(control.id)) return false;
    const state = desired.get(control.id);
    if (!state || state.active !== true) return false;
    return controlNeedsValueInput(control) && displayableControlValue(state.value) === null;
  });
}

/**
 * How many of a picker's staged records actually differ from what was confirmed.
 *
 * Counted by comparing, not by counting what the reader touched. Switching a
 * cheat on and off again leaves it in the touched set for the rest of the
 * screen's life, so a form returned to exactly the state it opened in still
 * said "1 unapplied change" and offered to discard it, which is a prompt about
 * nothing and teaches the reader to dismiss the one that matters.
 *
 * A value is compared through `displayableControlValue`, so an empty field, a
 * field of spaces and Cheat Engine's own unreadable placeholder are all the
 * same absence rather than three different edits.
 */
export function unsavedChangeCount(
  staged: Readonly<Record<number, { active: boolean | null; value: string | null }>>,
  confirmed: Readonly<Record<number, { active: boolean | null; value: string | null }>>,
  touched: Iterable<number>,
): number {
  let changed = 0;
  for (const recordId of new Set(touched)) {
    const now = staged[recordId];
    const before = confirmed[recordId];
    const activeChanged = (now?.active ?? null) !== (before?.active ?? null);
    const valueChanged = displayableControlValue(now?.value ?? null)
      !== displayableControlValue(before?.value ?? null);
    if (activeChanged || valueChanged) changed += 1;
  }
  return changed;
}

/**
 * The cheats pinned onto the panel that have no value to send when pressed.
 *
 * A pinned control is a switch on the quick access panel and nothing else:
 * there is no field on it, and there is nowhere to put one in a 300 pixel
 * column. So a value or dropdown record pinned without a value can only ever be
 * switched on empty, which writes nothing and freezes whatever the game holds
 * - the same thing Apply refuses for a cheat switched on here, reached from a
 * screen that has no field to fix it on.
 *
 * Asked of every pinned record rather than only the ones this press touched,
 * and without regard to whether it is switched on, because the press that will
 * switch it on happens somewhere else and later. Pinning itself is never
 * refused: it is committed on its own and is only metadata about which cheats
 * the panel shows, and Apply is the one place on this screen that reports a
 * missing value.
 */
export function pinnedMissingRequiredValue(
  controls: readonly TableControl[],
  desired: ReadonlyMap<number, { active: boolean | null; value: string | null }>,
  pinned: readonly number[],
): readonly TableControl[] {
  const shown = new Set(pinned);
  return controls.filter((control) => {
    if (control.id === null || !shown.has(control.id) || soleListedValue(control) !== null) return false;
    return controlNeedsValueInput(control)
      && displayableControlValue(desired.get(control.id)?.value ?? null) === null;
  });
}

/** The refusal a caller reports for those, naming them where naming helps. */
export function missingRequiredValueReason(missing: readonly TableControl[]): string | null {
  if (missing.length === 0) return null;
  const names = missing.slice(0, MISSING_VALUE_NAMES).map(controlRowLabel);
  const rest = missing.length - names.length;
  const named = rest > 0 ? `${names.join(", ")} and ${rest} more` : names.join(", ");
  // Short enough to read as one line on a handheld, because that is what it is
  // shown as. Where to do it is not said: a record that is switched on and
  // needs a value keeps its editor open whatever else the list is doing, so the
  // field is already on screen on the row this names.
  return missing.length === 1
    ? `${named} needs a value. Enter one, or switch it back off.`
    : `${named} need values. Enter them, or switch them back off.`;
}

/**
 * True when this control does nothing until the user supplies a value.
 *
 * A script record is complete once it is active, but a value or dropdown record
 * only takes effect after something is written to it, so its editor must be on
 * screen the moment the record is switched on rather than behind More.
 */
export function controlNeedsValueInput(control: TableControl): boolean {
  // A switch carries a value by construction: its toggle writes one key or the
  // other, so there is never a moment where it is on with nothing written.
  if (controlIsSwitch(control)) return false;
  return controlAcceptsTypedValue(control)
    || (control.kind === "dropdown" && control.dropdown_values.length > 0);
}

/**
 * A runtime value worth showing, or `null`.
 *
 * Cheat Engine writes the literal `??` for a record it cannot read yet, which
 * is a state, not a value; repeating it on every compact row is noise.
 */
export function displayableControlValue(value: string | null | undefined): string | null {
  const text = (value ?? "").trim();
  return !text || text === "??" ? null : text;
}

/** Invisible and bidirectional formatting characters, replaced before display. */
const UNSAFE_DISPLAY_CONTROL_RE = /[\p{Cc}\p{Cf}]/gu;
const MAX_DISPLAYED_VALUE_LENGTH = 96;

/**
 * A runtime value in a form that is safe to put inside a sentence.
 *
 * Table labels, descriptions and process hints are already rejected by the
 * inspector when they carry invisible or bidirectional formatting, but values
 * are deliberately preserved byte for byte: normalizing one would change what
 * Cheat Engine receives. That exact string must therefore never be interpolated
 * into visible text directly - a value carrying RLO/RLI or zero-width
 * characters can reorder the compact line it sits in and misrepresent which
 * cheat a number belongs to. This is the display copy only; comparisons,
 * persistence and `set_value` keep the semantic string.
 */
export function presentableControlValue(value: string | null | undefined): string | null {
  const text = displayableControlValue(value);
  if (text === null) return null;
  const safe = text.replace(UNSAFE_DISPLAY_CONTROL_RE, "\uFFFD");
  return safe.length > MAX_DISPLAYED_VALUE_LENGTH
    ? `${safe.slice(0, MAX_DISPLAYED_VALUE_LENGTH)}\u2026`
    : safe;
}

/**
 * The one value a pinned control is about.
 *
 * Its row shows this, its switch may not be pressed without it where the record
 * needs one, and pressing that switch writes it. Those were three separate
 * resolutions reading three different sources, so a row could show `100` while
 * the press sent nothing and activated on whatever the game held, or show `40`
 * while the press wrote `100`. A switch has to mean what the row above it says.
 *
 * The configured choice comes first, then current memory, then the remembered
 * readback. Reading current memory first made an off record's saved `8` appear
 * to revert to `2`. Current is shown separately where it differs.
 *
 * Displayability chooses which of the three answers; the answer itself comes
 * back exactly as it was stored. The two are not the same string: a record's
 * value is preserved byte for byte here, because it is what gets written into
 * the game, while `displayableControlValue` trims for a row. Returning the
 * trimmed one meant a switch that only re-applies what the row already shows
 * could rewrite ` 100 ` as `100`.
 */
export function pinnedControlValue(
  live: string | null | undefined,
  remembered: string | null | undefined,
  configured: string | null | undefined,
): string | null {
  for (const source of [configured, live, remembered]) {
    if (source != null && displayableControlValue(source) !== null) return source;
  }
  return null;
}

export interface PinnedCheatRow {
  recordId: number;
  label: string;
  summary: string;
  active: boolean | null;
}

/**
 * Pinned cheats the running table does not have, which the panel cannot draw.
 *
 * Not the ones waiting for a script, which have a row of their own. Counted so
 * the panel can say why a pinned cheat is not there rather than drop it, and
 * so it does not tell somebody whose Cheat Engine is running to connect it.
 */
export function pinnedMissingCount(
  controls: readonly TableControl[],
  pinned: readonly number[],
  results: readonly RuntimeResult[],
): number {
  const pinnedIds = new Set(pinned);
  const waiting = recordsWaitingForScripts(controls, results);
  return controls.filter((control) => control.id !== null
    && pinnedIds.has(control.id)
    && !waiting.has(control.id)
    && latestRuntimeResult(results, control.id)?.error_code === "record_missing").length;
}

/**
 * Pinned controls promoted onto the CE Decky panel, in table order.
 *
 * Only a live exact-session result can be shown here: an unqueried or failed
 * record must never render as a real toggle state, so it is dropped rather than
 * guessed. The list is bounded because the panel is one Decky QAM column.
 */
export function pinnedCheatRows(
  controls: readonly TableControl[],
  pinned: readonly number[],
  results: readonly RuntimeResult[],
  remembered: readonly StartupPreference[] = [],
  configured: readonly ConfiguredValue[] = [],
  limit = CONTROL_PAGE_SIZE,
): PinnedCheatRow[] {
  const pinnedIds = new Set(pinned);
  const rememberedById = new Map(remembered.map((item) => [item.record_id, item]));
  const configuredById = new Map(configured.map((item) => [item.record_id, item]));
  const rows: PinnedCheatRow[] = [];
  // A pinned cheat a script creates is missing while that script is off, and
  // leaving it out took the row off the panel with nothing said. It is shown
  // off and waiting, and pressing it switches its scripts on first. Missing for
  // any other reason, it still has no row: nothing can be said about its state.
  const waiting = recordsWaitingForScripts(controls, results);
  for (const control of controls) {
    if (rows.length >= limit) break;
    if (control.id === null || !pinnedIds.has(control.id)) continue;
    const latest = latestRuntimeResult(results, control.id);
    const isWaiting = waiting.has(control.id);
    if (!latest || (!latest.ok && !isWaiting)) continue;
    const context = controlRowContext(control);
    // A value CE cannot read yet still has a confirmed choice behind it, so show
    // what this table was set to rather than nothing. Resolved once, where the
    // press on this row resolves it too.
    // A switch says what it is by being on or off, so `= 1` beside it is the
    // same fact written twice in the row's own scarcest space.
    const value = controlIsSwitch(control) ? null : presentableControlValue(pinnedControlValue(
      isWaiting ? null : latest.value,
      declaredValue(control, rememberedById.get(control.id)?.value ?? null),
      declaredValue(control, configuredById.get(control.id)?.value ?? null),
    ));
    const currentValue = isWaiting ? null : presentableControlValue(latest.value);
    // Said here too, because this row writes the flag's off key the moment it
    // is pressed and the picker's own warning is two screens away. A cheat its
    // table switches on by itself, whose code could not be proven to survive
    // being written off, is one the reader has to know about before they press
    // rather than after the game has died.
    const unsafeToSwitchOff = typeof control.switch_on_value === "string"
      && control.declared_default === control.switch_on_value
      && control.switch_off_is_safe !== true;
    rows.push({
      recordId: control.id,
      label: controlRowLabel(control),
      summary: [
        context,
        isWaiting ? "its script has not run yet" : null,
        value ? `= ${value}` : null,
        currentValue !== null && currentValue !== value && !controlIsSwitch(control) ? `Current: ${currentValue}` : null,
        isWaiting ? null : switchDisagreement(control, latest.active, latest.value),
        unsafeToSwitchOff ? "not safe to switch off" : null,
      ].filter(Boolean).join(" · "),
      active: isWaiting ? false : latest.active,
    });
  }
  return rows;
}

/**
 * The nearest enclosing control that is switched off, if any.
 *
 * A value inside a Cheat Engine group only has a resolvable address once the
 * script that creates it is enabled. Writing to it first fails verification -
 * Cheat Engine answers `??` - which reads to a user as "my value was ignored".
 * Naming the exact control they have to enable is the difference between a
 * dead end and an obvious next step.
 */
export function inactiveAncestorControl(
  control: TableControl,
  controls: readonly TableControl[],
  activeById: ReadonlyMap<number, boolean | null>,
): TableControl | null {
  const chain = inactiveAncestorControls(control, controls, activeById);
  return chain.length ? chain[chain.length - 1] : null;
}

/**
 * IDs of the controls whose group encloses at least one other control.
 *
 * These are the scripts a table uses to build its real cheats. CE Decky
 * switches them on by itself, so listing them beside the cheats a user
 * recognises just doubles the list they have to page through.
 */
export function enclosingControlIds(controls: readonly TableControl[]): Set<number> {
  const prefixes = new Set<string>();
  for (const control of controls) {
    for (let depth = 1; depth < control.structure.length; depth += 1) {
      prefixes.add(JSON.stringify(control.structure.slice(0, depth)));
    }
  }
  const ids = new Set<number>();
  for (const control of controls) {
    if (control.id !== null && prefixes.has(JSON.stringify(control.structure))) ids.add(control.id);
  }
  return ids;
}

/**
 * Controls listed with the scripts rather than with the cheats.
 *
 * Three different things belong here for the same reason: none is a choice a
 * user makes. A script that holds other scripts is the machinery a table uses
 * to build its real cheats, and CE Decky switches it on by itself. An
 * attach-only record is the table author's own "attach to the game" button,
 * which changes nothing in the game and duplicates what CE Decky already did by
 * exact PID. And a script holding records whose own code was read and proved
 * to change nothing the game runs until one of those records is set
 * (`inert_alone`): a hook that records a pointer the records read, or one
 * whose switches all start off. The records are the cheats, and switching one
 * on starts the script, as does any read while Cheat Engine runs
 * (`inertScriptsToStart`), so the values inside it can be shown. A script that proof did not reach stays a cheat, which is
 * the side to be wrong on: hiding a cheat takes away the one way to switch it
 * on by itself.
 *
 * A table does not say which of its scripts are machinery, so this goes by
 * shape. Every record with others inside it used to be listed here, which hid
 * a cheat with its settings under it (`Infinite Health` holding `Health %`) and
 * hid value records too: over a corpus of 142 real tables that was 1265
 * records, 701 of them not scripts at all, where a script with another script
 * inside it is 189 (`ct_scan_survey.py --scripts`). Hiding only the outermost
 * was measured too: it hides 291 records with no script inside, in 36 of those
 * tables, which are cheats in tables that group their scripts under headers. A record the user pins is taken as a cheat by its
 * callers, whatever its shape.
 *
 * This is the view, not the dependency rule: every enclosing record is still
 * switched on to reach what is inside it, and that stays keyed off
 * `enclosingControlIds`.
 */
export function scriptListedControlIds(controls: readonly TableControl[]): Set<number> {
  const scripts = controls.filter((control) => control.id !== null && control.kind === "script");
  const ids = new Set<number>();
  for (const control of controls) {
    if (control.id === null) continue;
    if (control.attach_only) {
      ids.add(control.id);
      continue;
    }
    if (control.kind !== "script") continue;
    // Another script inside it, at any depth and whatever that one holds. A
    // record merely holding others is not the test: a value holding values is
    // a group of cheats, and a script whose scripts hold nothing is still the
    // script that holds them.
    if (scripts.some((inner) => inner.id !== control.id && encloses(control.structure, inner.structure))) {
      ids.add(control.id);
      continue;
    }
    // Inert by itself and holding a record to start it for. One holding
    // nothing, or only a header, is left a row: hidden, nothing would ever
    // start it.
    if (isInertHolder(control, controls)) ids.add(control.id);
  }
  return ids;
}

/** A script proved inert by itself that holds a record a user can act on. */
function isInertHolder(control: TableControl, controls: readonly TableControl[]): boolean {
  return control.id !== null && control.kind === "script" && control.inert_alone === true
    && controls.some((inner) => inner.id !== control.id && inner.kind !== "group" && !inner.group_header
      && encloses(control.structure, inner.structure));
}

/**
 * The scripts a read switches on so that the records inside them can be read,
 * shallowest first.
 *
 * Cheat Engine creates nothing inside a script, and reads nothing there, until
 * the script runs, so a value under a hook that only records where it lives
 * shows no **Current** until something starts it. Configure cheats puts that
 * hook behind **Scripts**, where nobody starts it by hand, so a read does: it
 * is a script whose own code proves it changes nothing the game runs until a
 * record inside it is set (`inert_alone`), so starting it is no more a change
 * than the read is. It is never a choice and never remembered as one.
 *
 * Once a session, by `seen`: the scripts a read has already started, or found
 * running. One the user then switches off, or one Cheat Engine would not
 * start, is not started again on every read after it.
 */
export function inertScriptsToStart(
  controls: readonly TableControl[],
  states: readonly RuntimeResult[],
  seen: ReadonlySet<number>,
): number[] {
  const stateById = new Map(states.flatMap((state) => state.record_id === null ? [] : [[state.record_id, state] as const]));
  return controls
    .filter((control): control is TableControl & { id: number } => isInertHolder(control, controls)
      && !seen.has(control.id as number) && stateById.get(control.id as number)?.ok === true
      && stateById.get(control.id as number)?.active === false)
    .sort((left, right) => left.structure.length - right.structure.length)
    .map((control) => control.id);
}

/**
 * `N active`, with the scripts that are on said beside the number rather than
 * counted in it: the number is meant to match the switches a reader can see,
 * and the panel and Configure cheats say it the same way.
 */
export function activeCountLabel(cheats: number, scripts: number, word = "active"): string {
  return scripts > 0
    ? `${cheats} ${word} (${scripts} script${scripts === 1 ? "" : "s"})`
    : `${cheats} ${word}`;
}

/**
 * The records still on under a script that is being switched off.
 *
 * Switching a script off used to leave what was inside it on: a frozen value
 * whose address belongs to an outer script went on reading as on, doing
 * nothing, and stayed remembered on, so the next auto-load switched the script
 * back on for it. These go off with the script.
 *
 * `keepsOnKey` marks a switch whose off key is not known to be safe to write
 * (`switch_off_is_safe`): writing a table's own flag off is what killed a game
 * minutes later on the device, so such a switch is only released, never
 * written, and the script going down is what ends it.
 *
 * A flag the table files outside the script that allocates it goes off with
 * that script as well: its address goes with the script, and remembered on it
 * would start the script again.
 */
export function activeCheatsUnder(
  script: TableControl,
  controls: readonly TableControl[],
  activeById: ReadonlyMap<number, boolean | null>,
): { control: TableControl & { id: number }; keepsOnKey: boolean }[] {
  // A value with records under it creates none of them, so switching it off
  // leaves them where they are: they are cheats of their own. So does a script
  // that only attaches Cheat Engine.
  if (!createsRecords(script)) return [];
  const scripts = scriptsById(controls);
  return controls.flatMap((control) => {
    if (control.id === null || activeById.get(control.id) !== true) return [];
    const owner = detachedOwner(control, scripts);
    if (!encloses(script.structure, control.structure)
      && !(owner && (owner.id === script.id || encloses(script.structure, owner.structure)))) return [];
    const keepsOnKey = controlIsSwitch(control) && control.switch_off_is_safe !== true;
    return [{ control: control as TableControl & { id: number }, keepsOnKey }];
  });
}

/** Whether a script encloses this record, which is what can destroy it. */
export function sitsInsideScript(control: TableControl, controls: readonly TableControl[]): boolean {
  return controls.some((candidate) =>
    candidate.id !== null && createsRecords(candidate) && encloses(candidate.structure, control.structure));
}

/**
 * The scripts this record sits inside, outermost first, found exactly as the
 * startup plan finds them (`_enclosing_script_ids` in `session_protocol.py`):
 * the first record at each place above it, groups skipped, counted only when
 * it is a script that creates what is inside it. The live screens and
 * Auto-load decide whether a value is a script's setting from this one answer,
 * so they cannot disagree about it.
 */
export function enclosingScripts(control: TableControl, controls: readonly TableControl[]): TableControl[] {
  const found: TableControl[] = [];
  for (let depth = 1; depth < control.structure.length; depth += 1) {
    const prefix = control.structure.slice(0, depth);
    const candidate = controls.find((other) => other.id !== null && other.id !== control.id
      && other.kind !== "group" && !other.group_header && sameRecordPlace(other.structure, prefix));
    if (candidate && createsRecords(candidate)) found.push(candidate);
  }
  return found;
}

/**
 * The IDs of every script that has to be running for this record to stand at an
 * address: the ones around it, and the one that allocates its address with the
 * ones around that, wherever the table files it.
 *
 * What a value written to a record that stays off waits for
 * (`_scripts_behind_a_setting`): under the scripts around it alone the record
 * is there and stands at nothing, or at what its script's last run left. An
 * owner that is not among `controls` is still named, because it cannot be
 * switched on by ID and so is never known to be running.
 */
export function scriptsBehind(control: TableControl, controls: readonly TableControl[]): number[] {
  const around = enclosingScripts(control, controls).map((script) => script.id!);
  const ownerId = control.owner_script_id ?? null;
  if (ownerId === null || ownerId === control.id || around.includes(ownerId)) return around;
  const owner = controls.find((candidate) => candidate.id === ownerId);
  return [...new Set([...around, ...(owner ? enclosingScripts(owner, controls).map((script) => script.id!) : []), ownerId])];
}

/**
 * The scripts that have to be running for this record's address to be its own,
 * as the desired state of one going off carries them; nothing for the game's
 * own memory.
 *
 * After one stops, the record can go on reading what is left in memory that has
 * been given back. `allocated` is every switch some script of the table
 * allocates. One whose script is not known, because two of them use the name,
 * has no memory while none runs, so any of them will do. Only scripts of
 * `controls` are named: another cannot be asked about, the backend refuses the
 * whole call for it, and a cheat that went on without it has to go off so too.
 */
export function standsOn(
  control: TableControl,
  controls: readonly TableControl[],
  allocated: ReadonlySet<number>,
): { stands_on?: { scripts: number[]; any: boolean } } {
  const behind = scriptsBehind(control, controls);
  if (behind.length > 0) {
    const known = new Set(controls.map((script) => script.id));
    const scripts = behind.filter((scriptId) => known.has(scriptId));
    return scripts.length > 0 ? { stands_on: { scripts, any: false } } : {};
  }
  if (control.id === null || !allocated.has(control.id)) return {};
  return { stands_on: {
    scripts: controls.flatMap((script) => script.id !== null && createsRecords(script) ? [script.id] : []), any: true,
  } };
}

/**
 * Whether what this record reads is known to be its own, by which scripts are
 * running. One behind it that cannot be asked about leaves that unknown.
 */
export function addressStands(
  control: TableControl,
  controls: readonly TableControl[],
  allocated: ReadonlySet<number>,
  activeById: ReadonlyMap<number, boolean | null>,
): boolean {
  const runs = (scriptId: number) => activeById.get(scriptId) === true;
  const behind = scriptsBehind(control, controls);
  if (behind.length > 0) return behind.every(runs);
  const { stands_on } = standsOn(control, controls, allocated);
  return !stands_on || stands_on.scripts.some(runs);
}

/**
 * Whether another record that is on once the press is done holds some of the
 * same memory this one does.
 *
 * A table lists one flag twice. Switched off at the first and on at the second
 * the flag is on, so the first is only released: its off key would be written
 * over the cheat just chosen, and could not be read back while that one holds
 * it. Auto-load leaves out the same write (`_without_writes_under_what_is_on`).
 */
export function heldByAnother(
  control: TableControl,
  controls: readonly TableControl[],
  activeById: ReadonlyMap<number, boolean | null>,
): boolean {
  return control.storage != null && controls.some((other) => other.id !== null && other.id !== control.id
    && activeById.get(other.id) === true && sharesStorage(control, other));
}

/**
 * Whether a value typed for this record is a setting its running scripts read.
 *
 * True only inside at least one script, every one of which is on in
 * `activeById`, and with them the one that allocates its address where the
 * table files that elsewhere. That is where Auto-load writes a typed value for a record it
 * leaves off, once and unfrozen, and where a live session does the same: the
 * script reads it whether or not the record itself is frozen. A record no
 * script encloses is a cheat of its own, and its value waits for it to be
 * switched on. A switch is never a setting, because its value is its toggle.
 */
export function readByRunningScripts(
  control: TableControl,
  controls: readonly TableControl[],
  activeById: ReadonlyMap<number, boolean | null>,
): boolean {
  return !controlIsSwitch(control) && everyScriptAroundRuns(control, controls, activeById);
}

function everyScriptAroundRuns(
  control: TableControl,
  controls: readonly TableControl[],
  activeById: ReadonlyMap<number, boolean | null>,
): boolean {
  return enclosingScripts(control, controls).length > 0
    && scriptsBehind(control, controls).every((scriptId) => activeById.get(scriptId) === true);
}

/**
 * The saved settings a script started by this press has to be given now.
 *
 * Every record left off under one of `started`, with a value saved in
 * Configure cheats, whose scripts are all on once the press is done: what
 * Auto-load writes when it starts the same scripts, once and unfrozen. A
 * record in `skip` is already being written by the press for its own reasons,
 * one whose memory a record switched on holds is frozen there already, and `stillTyped` is `switchesStillTyped`, whose value is an answer of the same kind.
 */
export function settingsForStartedScripts(
  started: readonly TableControl[],
  controls: readonly TableControl[],
  activeById: ReadonlyMap<number, boolean | null>,
  configured: ReadonlyMap<number, string>,
  skip: ReadonlySet<number>,
  stillTyped: ReadonlySet<number> = new Set(),
): { control: TableControl & { id: number }; value: string; running: number[] }[] {
  const startedIds = new Set(started.flatMap((script) => script.id === null ? [] : [script.id]));
  if (startedIds.size === 0) return [];
  const on = controls.filter((control) => control.storage != null && control.id !== null && activeById.get(control.id) === true);
  return controls.flatMap((control) => {
    if (control.id === null || skip.has(control.id) || activeById.get(control.id) === true) return [];
    if (on.some((other) => sharesStorage(control, other))) return [];
    const value = configured.get(control.id);
    if (value == null || displayableControlValue(declaredValue(control, value)) === null
      || !(controlNeedsValueInput(control) && soleListedValue(control) === null || stillTyped.has(control.id))) return [];
    // Whichever of them starts last is the press that writes it: a script the
    // record sits inside, or the one that allocates its address.
    const scripts = scriptsBehind(control, controls);
    if (!scripts.some((scriptId) => startedIds.has(scriptId))) return [];
    if (!everyScriptAroundRuns(control, controls, activeById)) return [];
    return [{
      control: control as TableControl & { id: number },
      value,
      // The scripts that were running before the press, which have to be
      // running still when the value is written.
      running: scripts.filter((scriptId) => !startedIds.has(scriptId)),
    }];
  });
}

/**
 * Records that are missing because a script around them is not running.
 *
 * Proven rather than assumed: the record answered `record_missing`, and a
 * script that encloses it answered, off. Such a record is off by construction,
 * which is what `Disable all` treats it as, so a choice remembered on for it is
 * a choice that call overruled. A record missing for any other reason, such as
 * a top-level one the running table does not have, proves nothing about what
 * the user wants and is left alone.
 */
export function absentUnderStoppedScripts(
  controls: readonly TableControl[],
  results: readonly RuntimeStateLike[],
  unavailable: readonly { record_id: number | null }[],
): Set<number> {
  const stopped = new Set(results.flatMap((result) => result.record_id !== null && result.active === false ? [result.record_id] : []));
  const missing = new Set(unavailable.flatMap((result) => result.record_id === null ? [] : [result.record_id]));
  const scripts = controls.filter((control) => control.id !== null && control.kind === "script" && stopped.has(control.id));
  return new Set(controls.flatMap((control) =>
    control.id !== null && missing.has(control.id)
      && scripts.some((script) => encloses(script.structure, control.structure))
      ? [control.id] : []));
}

/**
 * `absentUnderStoppedScripts` over a snapshot that holds answers and refusals
 * together, reading each record's latest result.
 *
 * Such a record is a cheat that can be switched on: doing so switches on the
 * scripts around it, outermost first, and waits for each to create what is
 * inside it. It is not a broken control and it is not off in the game either;
 * it is waiting for its script.
 */
export function recordsWaitingForScripts(
  controls: readonly TableControl[],
  results: readonly RuntimeResult[],
): Set<number> {
  const answered: RuntimeResult[] = [];
  const missing: RuntimeResult[] = [];
  for (const control of controls) {
    if (control.id === null) continue;
    const latest = latestRuntimeResult(results, control.id);
    if (latest?.ok) answered.push(latest);
    else if (latest?.error_code === "record_missing") missing.push(latest);
  }
  return absentUnderStoppedScripts(controls, answered, missing);
}

/**
 * What to remember for a switch that went off with its script: off, and no
 * key.
 *
 * A switch's value is not something the user typed: it is one of the two keys
 * the table declares, and a switch released with its on key still in the game
 * has that key read back. Remembered beside off, it is replayed by Auto-load
 * under a running script as a write of the on key, which is the cheat on.
 * Every other value is left as it is: forgetting what a cheat held is not
 * this function's to decide, and a value is never written at startup for a
 * record that stays off under a script that stays off, which is the
 * backend's rule, so keeping it costs nothing.
 */
export function offWithoutSwitchKeys(
  remembered: readonly StartupPreference[],
  wentOff: ReadonlySet<number>,
  controls: readonly TableControl[],
): StartupPreference[] {
  const switches = new Set(controls.flatMap((control) =>
    control.id !== null && controlIsSwitch(control) ? [control.id] : []));
  return remembered.map((item) =>
    wentOff.has(item.record_id) && item.active === false && switches.has(item.record_id) ? { ...item, value: null } : item);
}

/**
 * Of the switches that went off (`wentOff`), those whose off key was not seen
 * to hold where it can be trusted: read back as anything else, unreadable or
 * gone, or standing in a script's memory. A key nothing was seen to hold is one
 * the next Auto-load would write for the first time, and for a flag not proven
 * safe to switch off that is the write that was left out.
 */
export function offKeysNotHeld(
  wentOff: ReadonlySet<number>,
  states: readonly RuntimeStateLike[],
  controls: readonly TableControl[],
  allocated: ReadonlySet<number>,
): Set<number> {
  const stateById = new Map(states.map((state) => [state.record_id, state]));
  return new Set(controls.flatMap((control) => {
    if (control.id === null || !wentOff.has(control.id)) return [];
    const off = switchValueFor(control, false);
    const value = stateById.get(control.id)?.value ?? null;
    const held = off !== null && value !== null && sameWrittenValue(value, off);
    return held && !allocated.has(control.id) && !sitsInsideScript(control, controls) ? [] : [control.id];
  }));
}

/**
 * Enclosing scripts this change leaves on with nothing under them on, deepest
 * first.
 *
 * A script exists to create the records inside it, so one left running after
 * the last cheat that needed it was switched off is pure residue: it keeps its
 * patch in the game and, once remembered, switched itself back on in the next
 * session with every cheat under it off. Deepest first is what makes one pass
 * enough - an inner script counts as a user of the one around it, so it has to
 * be released before its parent is judged.
 *
 * Only a script around something this change switches off (`switchedOff`) is
 * judged, because that is the only way residue arises. Judging every script in
 * the table released a script the user had switched on earlier with its
 * settings off the moment anything anywhere else was pressed: on the device,
 * switching on the jump cheat switched infinite health off.
 *
 * Structure alone cannot tell that machinery from a script that is a cheat in
 * its own right with a setting under it, so `chosen` carries what it cannot
 * see: the scripts the user switched on in this press or this Apply, and
 * those remembered on from an earlier one (`rememberedScriptChoices`). One of
 * those is never residue, even when the same Apply switches off something
 * under it, and while it is on it keeps the scripts around it in use. Both are
 * required rather than defaulted, so a caller cannot forget either.
 *
 * A script is around a flag it allocates as much as around a record inside it,
 * wherever the table files that flag: switching the flag on started it, and
 * while the flag is on it is in use.
 *
 * Only a script is judged. A value with records under it creates none of
 * them, so it is never switched on to reach them and is never residue when
 * they go off: releasing it unfroze a cheat the user had switched on.
 */
export function unusedActiveScripts(
  controls: readonly TableControl[],
  activeById: ReadonlyMap<number, boolean | null>,
  change: { chosen: ReadonlySet<number>; switchedOff: ReadonlySet<number> },
): number[] {
  const byId = scriptsById(controls);
  const offPlaces: (readonly string[])[] = [];
  const offOwners = new Set<number | null>();
  const owning = new Set<number | null>();
  for (const control of controls) {
    if (control.id === null) continue;
    const owner = detachedOwner(control, byId);
    if (change.switchedOff.has(control.id)) {
      offPlaces.push(control.structure);
      if (owner) {
        offPlaces.push(owner.structure);
        offOwners.add(owner.id);
      }
    }
    if (owner && activeById.get(control.id) === true) owning.add(owner.id);
  }
  // A script proved inert by itself is never residue: it changes nothing in
  // the game, and releasing it is what took **Current** away from every value
  // inside it the moment the last cheat there went off. Nor is one that only
  // attaches Cheat Engine, which no cheat ever started.
  const scripts = controls
    .filter((control): control is TableControl & { id: number } =>
      control.id !== null && createsRecords(control) && control.inert_alone !== true)
    .filter((script) => offOwners.has(script.id) || offPlaces.some((place) => encloses(script.structure, place)))
    .sort((left, right) => right.structure.length - left.structure.length);
  const active = new Map(activeById);
  const released: number[] = [];
  for (const script of scripts) {
    if (active.get(script.id) !== true) continue;
    if (change.chosen.has(script.id) || owning.has(script.id)) continue;
    const used = controls.some((candidate) =>
      candidate.id !== null
      && candidate.id !== script.id
      && encloses(script.structure, candidate.structure)
      && active.get(candidate.id) === true);
    if (used) continue;
    active.set(script.id, false);
    released.push(script.id);
  }
  return released;
}

/**
 * The scripts the user chose, read from what is remembered for this table.
 *
 * What is remembered is only ever the user's: no public build has written a
 * script CE Decky switched on by itself there. So a script remembered on was
 * switched on by hand, in an earlier press or an earlier session, and stays
 * the user's choice when a later press switches something under it off,
 * exactly as one chosen in the same press does.
 */
export function rememberedScriptChoices(
  controls: readonly TableControl[],
  remembered: readonly StartupPreference[],
): Set<number> {
  const scripts = new Set(controls.flatMap((control) =>
    control.id !== null && control.kind === "script" ? [control.id] : []));
  return new Set(remembered.flatMap((item) => item.active === true && scripts.has(item.record_id) ? [item.record_id] : []));
}

/**
 * Every script this record needs that is switched off, each after what it needs.
 *
 * Switching a cheat on has to switch on the scripts that create it, and a
 * script two levels up is as necessary as the one directly above. Outermost
 * first is the order Cheat Engine has to receive them in, because an inner
 * script does not exist until the one enclosing it has run.
 *
 * And the script that allocates its address, with the scripts around that one,
 * where the table files the record beside it or inside another: the record is
 * there to be pressed, and until that script has run it stands at no address.
 * The startup plan reads the same two dependencies (`_needed_script_ids`).
 */
export function inactiveAncestorControls(
  control: TableControl,
  controls: readonly TableControl[],
  activeById: ReadonlyMap<number, boolean | null>,
): TableControl[] {
  const owner = detachedOwner(control, scriptsById(controls));
  return [...new Set([
    ...inactiveScriptsAround(control, controls, activeById),
    // Last, where it is the one named beside the row: a script around a record
    // is the table's grouping, and this one may be a cheat in its own right.
    ...(owner ? inactiveScriptsAround(owner, controls, activeById) : []),
    ...(owner && activeById.get(owner.id!) === false ? [owner] : []),
  ])];
}

function inactiveScriptsAround(
  control: TableControl,
  controls: readonly TableControl[],
  activeById: ReadonlyMap<number, boolean | null>,
): TableControl[] {
  const chain: TableControl[] = [];
  for (let depth = 1; depth < control.structure.length; depth += 1) {
    const prefix = control.structure.slice(0, depth);
    const ancestor = controls.find((candidate) =>
      candidate.id !== null
      && candidate.id !== control.id
      && sameRecordPlace(candidate.structure, prefix),
    );
    // Only a script: it creates what is inside it. A value with records under
    // it creates none of them, and switching it on would freeze it for a cheat
    // that never needed it.
    if (ancestor && ancestor.id !== null && createsRecords(ancestor) && activeById.get(ancestor.id) === false) {
      chain.push(ancestor);
    }
  }
  return chain;
}

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  fearless: "FearLess Cheat Engine",
  playground: "Playground",
  github: "GitHub",
  thecheatscript: "The Cheat Script",
  vgtimes: "VGTimes",
  // Retired as a source; kept as a name, for the tables it already provided.
  opencheattables: "Open Cheat Tables",
};

/**
 * A provider's own name, or its stored identifier when it has no known one.
 *
 * A table's origin records the provider identifier, which is a lookup key and
 * not something to show a user: "fearless" is not what that site calls itself.
 */
export function tableSourceLabel(
  table: Pick<TableStatus, "origins" | "derived_from"> | null | undefined,
): string {
  const origins = table?.origins ?? [];
  if (origins.length > 0) return origins[origins.length - 1].provider;
  // A copy CE Decky made came from no site, and calling it `Local` said only
  // where the file is - which is true of every table the panel can show. What
  // the reader needs to know about this one is that it is not the table they
  // downloaded: it is that table with what stopped it working taken out.
  return table?.derived_from ? "Fixed" : "Local";
}

export function providerDisplayName(provider: string): string {
  return PROVIDER_DISPLAY_NAMES[provider] ?? provider;
}

/** The provider whose results come out of a listing this device indexes itself. */
const INDEXED_PROVIDER = "fearless";

/** What a source was doing when it failed, as the clause a reason follows. */
const SOURCE_ERROR_KINDS: Record<string, string> = {
  search: "a search",
  download: "a download",
  background: "keeping its listing current",
  linked: "a page another source linked",
};

/** How many failures `recent_errors` keeps per source; the backend's `_MAX_RECENT_ERRORS`. */
const MAX_KEPT_SOURCE_ERRORS = 5;

/**
 * What a source's error count is made of, for its `?`.
 *
 * The count is kept for as long as the source is, and its state word is the
 * last attempt alone, so "Working" beside "3 errors" is two true answers to two
 * questions and says nothing about either error. This says when each one was,
 * what was being done and why it failed, for the few whose reason is kept, and
 * how many of the count have none.
 */
export function sourceErrorsHelp(source: ProviderSourceStatus, nowMs: number): string[] | null {
  const total = source.counters?.errors ?? 0;
  const recent = source.recent_errors ?? [];
  if (!total && !recent.length) return null;
  const counted = `${total} error${total === 1 ? "" : "s"} counted`;
  // Only where the row says Working, which an Off or Waiting source does not
  // whatever its state, and only what that word rests on: a page another
  // source linked can fail after the search that set it, and leaves it alone.
  const working = source.enabled && source.cooldown_seconds <= 0 && source.state === "ready";
  const parts = [working ? `${counted}; Working means its last search or download succeeded.` : `${counted}.`];
  for (const entry of recent) {
    const status = entry.http_status ? `, HTTP ${entry.http_status}` : "";
    const age = coarseAge(nowMs - entry.at * 1000);
    parts.push(`${age[0].toUpperCase()}${age.slice(1)}, ${SOURCE_ERROR_KINDS[entry.kind] ?? "an attempt"}${status}: ${sentence(entry.error)}`);
  }
  const unexplained = total - recent.length;
  if (unexplained > 0) {
    parts.push(`Reasons are kept for the last ${MAX_KEPT_SOURCE_ERRORS} only, and not for errors counted before this version, so ${unexplained === 1 ? "1 has" : `${unexplained} have`} none.`);
  }
  // One line each, because each failure is read on its own and five of them can
  // run past a handheld's screen, which is what `ScrollableHelp` is for.
  return parts;
}

/**
 * How long ago something happened, in the coarsest unit that still reads as one.
 *
 * Shared, because two different scales on one row are two different answers to
 * the same question. Days exist here and the search's own freshness line never
 * needed them; an index page read the day before yesterday did.
 */
export function coarseAge(milliseconds: number): string {
  const minutes = Math.floor(Math.max(0, milliseconds) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes === 1) return "1 minute ago";
  if (minutes < 60) return `${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  const days = Math.floor(hours / 24);
  return `${days} days ago`;
}

/**
 * What the searchable copy of the FearLess listing holds right now.
 *
 * One source here is not searched the way the others are: that forum has no
 * search route this project may use, so CE Decky reads its listing pages and
 * keeps them as an index of its own, a page at a time and re-read by age. What
 * follows from that is the thing a reader cannot guess from a result count: a
 * table on a page this device has not read yet is not missing from the source,
 * it is missing from the copy, and searching again once the index has caught up
 * is what finds it. So the state of that index belongs beside the search it
 * decides, in the words a reader can act on, rather than only in the developer
 * screen where it was already reported.
 *
 * Read from the search's own answer, which carries that source's index state on
 * the row it reports for it, so this costs no call of its own. That answer is
 * as old as the search, and a reopened Search shows the one it kept: so the
 * wait a source asked for is counted down from when the search ran, and a
 * snapshot older than a minute says the counts are that search's. Nothing is said
 * where the search did not include that source, where it failed outright or
 * where this build is answering an older search that carried no index state:
 * silence there is honest, and the source tally on the row already says which
 * sources answered.
 */
export function fearlessIndexSentence(
  sources: readonly ProviderSearchSummary[] | null | undefined,
  nowMs: number = Date.now(),
  searchedAtMs: number | null = null,
): string | null {
  const index = (sources ?? []).find((source) => source.provider === INDEXED_PROVIDER);
  if (!index || typeof index.indexed_pages !== "number") return null;
  const name = providerDisplayName(INDEXED_PROVIDER);
  const topics = typeof index.indexed_topics === "number" ? index.indexed_topics : null;
  const total = typeof index.total_pages === "number" ? index.total_pages : null;
  const owed = typeof index.stale_pages === "number" ? index.stale_pages : 0;
  // Never read and due again are different news: a page that aged out is still
  // in the copy and still searched, so only the first kind hides a table. An
  // answer from before the backend told them apart says nothing about either
  // rather than calling every owed page missing.
  const missing = typeof index.missing_pages === "number" ? Math.min(index.missing_pages, owed) : null;
  const due = missing === null ? 0 : Math.max(0, owed - missing);
  // Held pages can outnumber the listing once it shrinks, so a count alone is
  // not a whole copy while a page of the listing as it is now was never read.
  const complete = total !== null && index.indexed_pages >= total && !(missing !== null && missing > 0);
  const built = `${name} is searched through a copy of its own listing that this device builds a page at a time`;
  // Nothing indexed is a state rather than a count of nothing, and it is the
  // one where the sentences below are the whole of what there is to say: a
  // search of an empty copy finds nothing there whatever that source holds.
  const held = index.indexed_pages === 0
    ? "none of it has been read yet, so a search finds nothing there until it has"
    : complete
      ? `the whole listing is indexed, ${total} page${total === 1 ? "" : "s"}`
      : total !== null
        ? `${missing !== null ? total - missing : Math.min(index.indexed_pages, total)} of its ${total} listing pages are indexed here`
        : `${index.indexed_pages} listing page${index.indexed_pages === 1 ? "" : "s"} are indexed here`;
  const covers = index.indexed_pages === 0 || topics === null
    ? ""
    : `, holding ${topics} table${topics === 1 ? "" : "s"}`;
  const parts = [`${built}, and ${held}${covers}.`];
  if (complete) {
    const refreshed = typeof index.fully_refreshed_at === "number" && index.fully_refreshed_at > 0
      ? `Every page has been read, the oldest of them ${coarseAge(nowMs - index.fully_refreshed_at * 1000)}.`
      : "Every page has been read, though not all of them within one pass.";
    parts.push(refreshed);
    // Between the weekly reads of every page, what keeps the copy current is
    // the front: the forum lists what was posted in first, so reading it until
    // it reaches what the copy holds finds all of it.
    if (typeof index.anchored_at === "number" && index.anchored_at > 0) {
      parts.push(`Its front was last checked for new posts ${coarseAge(nowMs - index.anchored_at * 1000)}, which is where anything new appears.`);
    }
    if (owed > 0) parts.push(`${owed} page${owed === 1 ? " is" : "s are"} due to be read again.`);
  } else {
    if (missing !== null && missing > 0) {
      parts.push(
        `${missing === 1 ? "1 page has" : `${missing} pages have`} still to be read, so a table listed only there cannot be found here yet;`
        + " searching again once the index has caught up is what finds it.",
      );
    }
    if (due > 0) {
      parts.push(`${due} indexed page${due === 1 ? " is" : "s are"} due to be read again, and ${due === 1 ? "is" : "are"} still searched until then.`);
    }
  }
  if (typeof index.last_refresh_at === "number" && index.last_refresh_at > 0) {
    const pages = typeof index.last_refresh_pages === "number" ? index.last_refresh_pages : 0;
    parts.push(`The last pass read ${pages} page${pages === 1 ? "" : "s"} ${coarseAge(nowMs - index.last_refresh_at * 1000)}.`);
  }
  // Two states the numbers above do not explain on their own. A cooldown is the
  // source asking to be left alone, which is why the index stops growing while
  // nothing is wrong; an error is why it stopped without being asked.
  // Counted down from the search, which is when the source said it: the same
  // number read out of a kept answer later is a wait that may already be over.
  const elapsedS = searchedAtMs === null ? 0 : Math.max(0, Math.floor((nowMs - searchedAtMs) / 1000));
  const wait = typeof index.retry_after_seconds === "number" ? index.retry_after_seconds - elapsedS : 0;
  if (wait > 0) {
    parts.push(`${name} asked CE Decky to wait, so nothing is read from it for another ${wait}s.`);
  }
  if (index.error) parts.push(`The last read of the listing did not finish: ${index.error}`);
  // The index goes on growing in the background after a search, so what a kept
  // answer says is that search's account rather than the copy as it is now.
  if (searchedAtMs !== null && nowMs - searchedAtMs >= 60_000) {
    parts.push("These counts are from that search; searching again reads them as they are now.");
  }
  return parts.join(" ");
}

/**
 * Which provider digests already resolve to a table this device already holds.
 *
 * Scoped to the store and deliberately not to the game's own library, which is
 * what it used to ask. "Local" answers whether these bytes have to be fetched
 * again, and content identity settles that on its own: the same table published
 * for two games, the same game reached through a second shortcut, and a first
 * import whose profile step failed after the bytes were already stored all made
 * the user sit through another provider countdown for a file on disk. Which
 * tables a game actually uses is a different question, answered by its imported
 * list and by Home. This screen already treats the other content-addressed fact
 * this way: a table marked as not working is marked in every game's search.
 *
 * The provider's advertised digest identifies the bytes it served. For a direct
 * `.CT` that is the table itself; for an archive it is the archive, whose
 * extracted `.CT` has its own SHA - which is why an already-imported archive
 * result used to be offered for download again. Both are content identity, so
 * both may resolve to this table. A provider artifact ID is not: the same ID can
 * serve changed bytes.
 *
 * An archive holding several tables is the exception: its digest is not the
 * identity of whichever member was imported first, and collapsing it to one made
 * the other members unreachable, because the row opened that table instead of
 * reopening member selection.
 *
 * An origin recorded before cardinality was persisted declares nothing, and
 * reading that silence as "one member" reintroduces exactly that bug for every
 * archive already imported. Only bytes that cannot hold a second table - a
 * direct `.CT` download - are unambiguous without a declared count; an archive
 * without one is reacquired and reinspected.
 */
export function localTableArtifacts(tables: readonly TableStatus[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const table of tables) {
    if (!table.available) continue;
    result[`sha:${table.sha256.toLowerCase()}`] = table.sha256;
    for (const origin of table.origins) {
      const unambiguous = origin.member_count === undefined || origin.member_count === null
        ? !isArchiveFilename(origin.original_filename)
        : origin.member_count <= 1;
      // Keyed in lower case at both ends. Recorded digests are normalised, but
      // what a provider advertises is whatever its page said, and a row whose
      // digest arrives in upper case is the same bytes: reading the two in
      // different cases hid a local copy behind a download.
      if (origin.advertised_sha256 && unambiguous) result[`sha:${origin.advertised_sha256.toLowerCase()}`] = table.sha256;
    }
  }
  return result;
}

/**
 * Which provider rows a table on this device was actually imported from.
 *
 * The weaker of the two answers, and a separate one on purpose. `localTableArtifacts`
 * answers "these are those bytes" and is what lets a press skip the download;
 * this answers only "a table on this device came from this exact row", which
 * two sources of four cannot say any other way: FearLess and every other phpbb
 * attachment advertise no digest at all, so every table already imported from
 * them was offered back with no mark on it and downloaded again to reach a
 * table the device already had.
 *
 * It never becomes the stronger answer, and it is a set of rows rather than a
 * lookup to the table each one produced so that it cannot be made into one. The
 * same artifact ID can serve changed bytes, so a row known only this way is
 * still reacquired on a press and the import still turns on the SHA of what
 * actually arrives; if the bytes have not
 * changed the store recognizes them and nothing is duplicated. What this buys
 * is the one thing the user could not get otherwise: knowing, before pressing,
 * which of twenty rows they have already been through.
 */
export function importedTableArtifacts(tables: readonly TableStatus[]): Set<string> {
  const result = new Set<string>();
  for (const table of tables) {
    if (!table.available) continue;
    for (const origin of table.origins) {
      result.add(`${origin.provider}:${origin.artifact_id}`);
    }
  }
  return result;
}

export type SelfTestVerdict = "pass" | "warn" | "fail";

export interface SelfTestSummary {
  verdict: SelfTestVerdict;
  label: string;
  counts: string;
  failures: SelfTestCheck[];
  toast: string;
}

/**
 * What a self-test result actually says, as opposed to what its `ok` says.
 *
 * The backend's `ok` means "nothing blocking failed", and several checks are
 * deliberately not blocking: the ones that answer whether a later bug report
 * will have any evidence in it, whether the managed root still has room, and
 * whether the registered Cheat Engine is still the one that was registered.
 * A screen that renders `ok` alone says PASS while one of those has failed,
 * and the detail that names the failure is then displayed nowhere at all -
 * which is the diagnostic detecting exactly the condition it was added for and
 * telling the user everything is fine.
 *
 * So there are three states rather than two, and the failed checks travel with
 * them. `ok === false` stays a failure even if no check says it is blocking,
 * because the backend is the authority on its own verdict and a disagreement
 * here must resolve towards the worse answer rather than the better one.
 */
export function selfTestSummary(result: SelfTestResult): SelfTestSummary {
  const checks = Array.isArray(result.checks) ? result.checks : [];
  // Blocking unless it says otherwise, which is the rule the backend derives
  // `ok` by: a check from a newer backend that carries no flag is not a
  // warning by default.
  const failures = checks.filter((check) => !check.ok);
  const blockers = failures.filter((check) => check.blocking !== false);
  const warnings = failures.length - blockers.length;
  const counts = `${checks.filter((check) => check.ok).length}/${checks.length} checks`;
  if (blockers.length > 0 || result.ok === false) {
    return {
      verdict: "fail",
      label: "Self-test FAIL",
      counts,
      failures: [...blockers, ...failures.filter((check) => check.blocking === false)],
      toast: "Plugin self-test found a blocker.",
    };
  }
  if (warnings > 0) {
    return {
      verdict: "warn",
      label: "Self-test WARN",
      counts,
      failures,
      toast: `Plugin self-test found ${warnings} warning${warnings === 1 ? "" : "s"}.`,
    };
  }
  return { verdict: "pass", label: "Self-test PASS", counts, failures: [], toast: "Plugin self-test passed." };
}

/**
 * A self-test check's name as a person reads it.
 *
 * Derived rather than mapped, so a check a later backend adds is readable here
 * without this file knowing about it: a mapping that has to be kept in step
 * would show an unknown check as nothing at all, which is the failure mode this
 * whole summary exists to remove.
 */
export function selfTestCheckLabel(name: string): string {
  const words = name.replace(/[_-]+/g, " ").trim();
  return words === "" ? "unnamed check" : words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The update section's own first line, said in the state the device is in.
 *
 * Five states, and each one leads with the thing a reader acts on. A failed
 * check is the one that must not read as "up to date": a device that could not
 * ask is not a device that has nothing to install, and the two used to look the
 * same on every updater anybody has used.
 */
export function updateSummary(
  state: PluginUpdateState | null,
  currentVersion: string,
): { label: string; description: string } {
  if (!state) {
    return {
      label: `CE Decky v${currentVersion}`,
      description: "This build does not report its update state.",
    };
  }
  const checked = updateCheckedOn(state.checked_at);
  const when = checked ? `Checked ${checked}.` : "Not checked yet.";
  // What was found and whether anything has answered since are two facts, and
  // this line carries the first. The second is a row of its own rather than a
  // clause appended here: these rows are cut to one line until they are opened,
  // so a sentence added to the end of this one is a sentence nobody reads.
  // What this line owes the reader is the date, which is the last check that
  // answered rather than the last one attempted.
  // The newest thing this device knows wins the line, and the newest thing is
  // the attempt that failed. A finding from before it is still true and still
  // worth naming, but as something found then rather than as the state of the
  // project now: with the failure said only in the row below, a device that had
  // not reached GitHub for a week read exactly like one that had just confirmed
  // the offer.
  if (state.last_error && state.update_available && state.latest_version) {
    return {
      label: `v${state.latest_version} was found${checked ? ` on ${checked}` : ""}`,
      description: `This device is on v${state.current_version}. The latest check did not finish, so this may no longer be the newest release.`,
    };
  }
  if (state.update_available && state.latest_version) {
    return {
      label: `v${state.latest_version} is available`,
      description: `This device is on v${state.current_version}. ${when}`,
    };
  }
  if (state.last_error) {
    return {
      label: `CE Decky v${state.current_version}`,
      description: when,
    };
  }
  if (!state.auto_check && !state.checked_at) {
    return {
      label: `CE Decky v${state.current_version}`,
      description: "Automatic checking is off. Check now asks once, without switching it back on.",
    };
  }
  if (!state.checked_at) {
    return {
      label: `CE Decky v${state.current_version}`,
      description: "No check has run yet. One happens after a table search, or press Check now.",
    };
  }
  return { label: `CE Decky v${state.current_version} is up to date`, description: when };
}

/**
 * One sentence, ended, so the next one can follow it.
 *
 * What goes in front of it here is somebody else's message - Decky's, GitHub's,
 * an exception's - and those end where they end. Joining one to a sentence of
 * ours gave the screen "Decky did not report this plugin at the new version The
 * checked release is saved at /home/...".
 */
export function sentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return trimmed;
  // Started as well as ended. These messages are written as clauses, because
  // most of them are read inside one: `this is already the newest release`
  // under a label is a fragment, and on screen it looked like a line that had
  // lost its beginning. Only an ASCII lower-case letter is raised, so a path,
  // a version or a quoted name is left exactly as it was written.
  const opened = /^[a-z]/.test(trimmed) ? `${trimmed[0].toUpperCase()}${trimmed.slice(1)}` : trimmed;
  return /[.!?:;]$/.test(opened) ? opened : `${opened}.`;
}

/** The day a check ran, which is all a user needs to place it. */
export function updateCheckedOn(seconds: number | null): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  const when = new Date(seconds * 1000);
  return Number.isNaN(when.getTime()) ? null : when.toISOString().slice(0, 10);
}

/**
 * The version the home panel offers, which is not the same as the one it knows.
 *
 * Three things have to hold before a press belongs on a 300 pixel panel: there
 * is a newer release, the user has not switched automatic checking off, and
 * this device can actually carry the install out. Advanced shows the finding
 * whatever the last two say, because that is the screen the switch is on and
 * the screen that explains an install this device cannot do.
 */
/** One run of a release note's text, and how it is set. */
export interface ReleaseNoteSpan {
  text: string;
  strong?: boolean;
  code?: boolean;
}

/** One line the update window shows from a release's notes. */
export interface ReleaseNoteBlock {
  kind: "heading" | "item" | "paragraph";
  spans: ReleaseNoteSpan[];
}

/** How many lines of notes the update window gives a release. */
const MAX_RELEASE_NOTE_BLOCKS = 40;

/**
 * The lines of a release's notes, in the shape the update window draws them.
 *
 * Only what `docs/release-notes/README.md` has the notes written in: headings,
 * one-line items, paragraphs, bold and code. A link keeps its words and loses
 * its target, and nothing else is markup: the text is drawn as text, never as
 * HTML, so whatever a release body carries can only ever be read.
 */
export function releaseNoteBlocks(notes: string | null | undefined): ReleaseNoteBlock[] {
  if (!notes) return [];
  const blocks: ReleaseNoteBlock[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", spans: releaseNoteSpans(paragraph.join(" ")) });
    paragraph = [];
  };
  for (const raw of notes.split("\n")) {
    const line = raw.trim();
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const item = /^[-*+]\s+(.*)$/.exec(line);
    if (!line) {
      flush();
    } else if (heading) {
      flush();
      blocks.push({ kind: "heading", spans: releaseNoteSpans(heading[1]) });
    } else if (item) {
      flush();
      blocks.push({ kind: "item", spans: releaseNoteSpans(item[1]) });
    } else {
      paragraph.push(line);
    }
  }
  flush();
  return blocks.filter((block) => block.spans.some((span) => span.text.trim())).slice(0, MAX_RELEASE_NOTE_BLOCKS);
}

/** Bold and code within one line of notes, and the words of any link. */
export function releaseNoteSpans(text: string): ReleaseNoteSpan[] {
  const plain = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  return plain.split(/(\*\*[^*]+\*\*|`[^`]+`)/).flatMap((part): ReleaseNoteSpan[] => {
    if (!part) return [];
    if (part.length > 4 && part.startsWith("**") && part.endsWith("**")) return [{ text: part.slice(2, -2), strong: true }];
    if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) return [{ text: part.slice(1, -1), code: true }];
    return [{ text: part }];
  });
}

export function panelUpdateOffer(update: PluginUpdateState | null): string | null {
  if (!update || !update.update_available || !update.latest_version) return null;
  if (!update.auto_check || !update.install_supported) return null;
  // And not while the newest thing this device tried was a check that failed.
  // The finding behind the press would then be older than what is known about
  // it, and a press on a 300 pixel panel carries none of that: it says a
  // version and offers to install it. Advanced still shows the finding, says
  // the latest check did not finish, and can still start the update from there.
  if (update.last_error) return null;
  return update.latest_version;
}

/**
 * What a stop left changed in the game, as one sentence, or `null` for a clean one.
 *
 * The one outcome of a stop worth interrupting somebody for: a cheat that is
 * still on in a game that has just lost the Cheat Engine which could have
 * switched it off. Nothing later can undo it - the restore reads symbols
 * belonging to a process that is gone - so restarting the game is the whole
 * answer. Not knowing is the same news, and for the same reason: an answer
 * that never came, an address list that could not be read, a bridge that went
 * quiet while the game is still running. Every route that stops Cheat Engine
 * says it in these words.
 */
export function stopLeftChangedNotice(quiesce: StopQuiesce | null | undefined): string | null {
  const left = quiesce?.records_unsettled ?? [];
  if (left.length > 0) {
    return `${left.length === 1 ? "One cheat" : `${left.length} cheats`} could not be switched off before Cheat Engine stopped. Restart the game to clear what they changed.`;
  }
  if (quiesce?.cleanup_confirmed === false) {
    return "Cheat Engine stopped before CE Decky could confirm your cheats were switched off. If anything is still changed in the game, restarting it clears that.";
  }
  return null;
}
