import { describe, expect, it } from "vitest";
import {
  releaseNoteBlocks,
  sourceErrorsHelp,
  enclosingScripts,
  readByRunningScripts,
  sitsInsideScript,
  scriptsBehind,
  heldByAnother,
  settingsForStartedScripts,
  sameWrittenValue,
  soleListedValue,
  switchDisagreement,
  switchesFrozenAsTyped,
  switchesStillTyped,
  selfTestCheckLabel,
  selfTestSummary,
  blockedRowLabel,
  blockedRowDetail,
  absentLiveTarget,
  autoloadSettleRemainingMs,
  installedGameExecutables,
  declaredLaunchExecutable,
  gamesOnThisDevice,
  soleInstalledExecutable,
  blockedRelease,
  shortBlockedReason,
  releaseLabel,
  sharedContextDepth,
  blockedTableLookups,
  refusedStartupEnable,
  CONTROL_PAGE_SIZE,
  controlAcceptsTypedValue,
  storedValueOutsideList,
  declaredValue,
  controlIsSwitch,
  DROPDOWN_SEARCH_THRESHOLD,
  DROPDOWN_VALUE_LIMIT,
  describeValueChoices,
  matchingDropdownValues,
  controlNeedsValueInput,
  switchOffValues,
  switchValueFor,
  switchesToHoldOff,
  scriptToGoOffBefore,
  absentUnderStoppedScripts,
  disableAllSummary,
  inactiveAncestorControl,
  inactiveAncestorControls,
  switchValuesFor,
  controlsMissingRequiredValue,
  missingRequiredValueReason,
  pinnedMissingRequiredValue,
  unsavedChangeCount,
  controlRowContext,
  controlRowLabel,
  displayableControlValue,
  presentableControlValue,
  antiCheatBlockedReason,
  observedAntiCheat,
  importedTableArtifacts,
  localTableArtifacts,
  pinnedCheatRows,
  pinnedControlValue,
  providerDisplayName,
  leftOnSentence,
  switchesLeftOn,
  tableSourceLabel,
  derivedSummaryLine,
  derivedChangeSentence,
  fearlessIndexSentence,
  blockedRecordShape,
  providerShortName,
  controlSections,
  sharedSectionDepth,
  sectionLabel,
  MAX_SECTION_LABEL,
  controlsForSection,
  effectiveStartupPreferences,
  filterControls,
  defaultTargetProcess,
  isExactAttachedRuntime,
  isWineRuntimeExecutable,
  isExactRuntimeSession,
  isKnownLauncherExecutable,
  isValidProcessBasename,
  latestRuntimeResult,
  pageCount,
  pageItems,
  rememberedSelection,
  enclosingControlIds,
  scriptListedControlIds,
  inertScriptsToStart,
  unusedActiveScripts,
  activeCheatsUnder,
  offWithoutSwitchKeys,
  rememberedSelectionBudgetError,
  runtimeAttachCandidates,
  safeActionableControls,
  scriptDefaultsOn,
  scriptDefaultsSentence,
  dirtyRunNotice,
  dirtyRunRefusal,
  sortPinnedControls,
  startupParentWarnings,
  withoutKnownLaunchers,
  divergentLiveTarget,
  withoutWineRuntimeProcesses,
} from "../src/uiModel";
import type { TableControl, TableInspection } from "../src/types";

function control(id: number | null, kind: TableControl["kind"], description = `Control ${id}`): TableControl {
  return {
    id,
    description,
    path: ["Root", description], structure: ["Root", description],
    variable_type: kind === "script" ? "Auto Assembler Script" : "4 Bytes",
    kind,
    group_header: kind === "group",
    has_assembler_script: kind === "script",
    dropdown_values: kind === "dropdown" ? [["0", "Off"], ["1", "On"]] : [],
    dropdown_read_only: kind === "dropdown",
  };
}

function inspection(controls: TableControl[], ambiguous: number[] = []): TableInspection {
  return {
    sha256: "1".repeat(64),
    table_version: "45",
    total_entries: controls.length,
    has_lua: false,
    has_auto_assembler: controls.some((item) => item.kind === "script"),
    embedded_files: 0,
    process_candidates: ["game.exe"],
    controls,
    ambiguous_record_ids: ambiguous,
    unsupported_record_id_count: controls.filter((item) => item.id === null).length,
  };
}

describe("the label a release is shown under", () => {
  it("prefixes a bare number and never a tag that already carries one", () => {
    // GitHub advertises its tag verbatim, so a repository tagged v2 was shown
    // as vv2 on the search rows, in Manage and under Advanced alike.
    expect(releaseLabel("2")).toBe("v2");
    expect(releaseLabel("2.1")).toBe("v2.1");
    expect(releaseLabel("v2")).toBe("v2");
    expect(releaseLabel("V2.1")).toBe("v2.1");
  });

  it("leaves a release that is a name rather than a number alone", () => {
    expect(releaseLabel("release-42")).toBe("release-42");
    expect(releaseLabel("latest")).toBe("latest");
    // Starting with a digit does not make it a version. A source that releases
    // by date wrote that date, and decorating it is the same kind of mutation
    // of a source's own label this function exists to stop.
    expect(releaseLabel("2026-08")).toBe("2026-08");
    expect(releaseLabel("1.2-rc1")).toBe("1.2-rc1");
    expect(releaseLabel("v2026-08")).toBe("v2026-08");
  });

  it("claims nothing where the source published nothing", () => {
    expect(releaseLabel(null)).toBeNull();
    expect(releaseLabel(undefined)).toBeNull();
    expect(releaseLabel("   ")).toBeNull();
  });
});

describe("controller UI model", () => {

  it("names The Cheat Script consistently in acquisition and provenance UI", () => {
    expect(providerShortName("thecheatscript")).toBe("The Cheat Script");
    expect(providerDisplayName("thecheatscript")).toBe("The Cheat Script");
  });

  it("names VGTimes consistently in acquisition and provenance UI", () => {
    expect(providerShortName("vgtimes")).toBe("VGTimes");
    expect(providerDisplayName("vgtimes")).toBe("VGTimes");
  });

  it("names GitHub for both of its routes rather than for releases alone", () => {
    // The same provider now answers a search of the repository index and
    // resolves the exact repository another catalog links, and a table it
    // serves may be committed in a tree rather than published as a release.
    expect(providerShortName("github")).toBe("GitHub");
    expect(providerDisplayName("github")).toBe("GitHub");
  });

  it("calls a copy CE Decky made Fixed rather than Local", () => {
    // `Local` says where the file is, which is true of every table the panel
    // can show. What the reader needs to know about this one is that it is not
    // the table they downloaded: it is that table with what stopped it working
    // taken out, and it came from no site at all.
    const derived = { origins: [], derived_from: { sha256: "a".repeat(64), transforms: ["remove-signature"] } };
    expect(tableSourceLabel(derived as any)).toBe("Fixed");
    // A table the device holds and nobody changed keeps the answer it had.
    expect(tableSourceLabel({ origins: [], derived_from: null } as any)).toBe("Local");
    // And one that came from a source is still named by that source, whether
    // or not anything was done to it afterwards.
    expect(tableSourceLabel({ origins: [{ provider: "vgtimes" }], derived_from: null } as any)).toBe("vgtimes");
    expect(tableSourceLabel(null)).toBe("Local");
  });

  it("puts what a fixed copy was made from, and what it cost, on one row", () => {
    // The screen that names where a table came from has nothing to say about a
    // copy CE Decky made: no provider served those bytes. This is that row, and
    // it is a row rather than the whole account, which the press holds.
    const derivation = {
      sha256: "c".repeat(64),
      transforms: ["remove-signature", "drop-unmatched-scans"],
      scans: ["aobHealth", "aobAmmo"],
      orphaned: ["Health"],
    };
    expect(derivedSummaryLine(derivation, "Downloaded.CT"))
      .toBe("from Downloaded.CT · signature removed · code for 2 missing patterns removed · 1 cheat gone");
    // The source table is named by its digest where this device no longer
    // holds it, and no cheat lost is a finding of its own rather than silence.
    expect(derivedSummaryLine({ ...derivation, scans: [], orphaned: [] }, null))
      .toBe(`from ${"c".repeat(12)} · signature removed · code for a missing pattern removed · no cheat lost`);
    // A transform this build cannot name is said to be one, and a table nobody
    // derived has no row at all.
    expect(derivedSummaryLine({ ...derivation, transforms: ["something-later"], orphaned: [] }, "T.CT"))
      .toBe("from T.CT · a change this version cannot name · no cheat lost");
    expect(derivedSummaryLine(null)).toBeNull();
    // A record naming no transform still leaves a row, because a label with
    // nothing under it is the state this row was added to end.
    expect(derivedSummaryLine({ ...derivation, transforms: [], orphaned: [] }, "T.CT"))
      .toBe("from T.CT · what was changed is not recorded · no cheat lost");
  });

  it("calls a copy repaired outside CE Decky Fixed without claiming CE Decky made it", () => {
    // The agent repair procedure imports its copy with the source named. The
    // row is Fixed like any other derived copy, and its account says whose
    // change it is and which of the source's cheats the copy no longer offers.
    const derivation = { sha256: "d".repeat(64), transforms: ["external-repair"], scans: [], orphaned: ["Fly", "Spawn", "Spawn"] };
    expect(tableSourceLabel({ origins: [], derived_from: derivation } as any)).toBe("Fixed");
    expect(derivedSummaryLine(derivation, "Original.CT"))
      .toBe("from Original.CT · repaired outside CE Decky · 3 cheats gone");
    const sentence = derivedChangeSentence(derivation) ?? "";
    expect(sentence).toBe(`This copy was repaired outside CE Decky from ${"d".repeat(12)}. CE Decky did not make these changes `
      + "and has not checked them, so read what it runs before allowing it. 3 cheats of the original are not in this copy: Fly, Spawn and 1 more.");
    expect(sentence).not.toContain("CE Decky made");
    expect(derivedChangeSentence({ ...derivation, orphaned: [] }))
      .toContain("Every cheat the original offers is in this copy.");
  });

  it("says what the indexed source's own copy of the listing holds", () => {
    // One source is not searched the way the others are: that forum has no
    // search route, so this device reads its listing pages and keeps them. A
    // table on a page it has not read yet is absent from the copy rather than
    // from the source, and a result count cannot say that.
    const now = Date.UTC(2026, 8, 22, 12, 0, 0);
    const row = (overrides: Record<string, unknown>) => ([{
      provider: "fearless", provider_display_name: "FearLess Cheat Engine",
      results: 3, status: "indexing", error: null, ...overrides,
    }] as any);

    const indexing = fearlessIndexSentence(row({
      indexed_pages: 12, total_pages: 42, indexed_topics: 900, stale_pages: 30, missing_pages: 30,
      last_refresh_at: now / 1000 - 600, last_refresh_pages: 5,
    }), now);
    expect(indexing).toContain("12 of its 42 listing pages are indexed here, holding 900 tables.");
    expect(indexing).toContain("30 pages have still to be read");
    expect(indexing).toContain("searching again once the index has caught up is what finds it.");
    expect(indexing).toContain("The last pass read 5 pages 10 minutes ago.");
    expect(indexing).not.toContain("due to be read again");

    // Two of the twelve held pages have aged out. They are still in the copy
    // and still searched, so they are not among the pages a table can hide on.
    const aged = fearlessIndexSentence(row({
      indexed_pages: 12, total_pages: 42, indexed_topics: 900, stale_pages: 32, missing_pages: 30,
    }), now);
    expect(aged).toContain("30 pages have still to be read");
    expect(aged).not.toContain("32 pages");
    expect(aged).toContain("2 indexed pages are due to be read again, and are still searched until then.");
    // An answer from before never-read and due-again were told apart names
    // neither, rather than calling every owed page missing.
    const older = fearlessIndexSentence(row({ indexed_pages: 12, total_pages: 42, indexed_topics: 900, stale_pages: 32 }), now);
    expect(older).not.toContain("still to be read");
    expect(older).not.toContain("due to be read again");
    // A listing that shrank leaves more pages held than it has, and a page of
    // it as it is now that was never read still hides whatever it lists.
    const shrunk = fearlessIndexSentence(row({ indexed_pages: 42, total_pages: 40, indexed_topics: 900, stale_pages: 1, missing_pages: 1 }), now);
    expect(shrunk).not.toContain("the whole listing is indexed");
    expect(shrunk).toContain("39 of its 40 listing pages are indexed here");
    expect(shrunk).toContain("1 page has still to be read");

    // A complete index answers the other question: how fresh the whole of it
    // is, which is the age of its least recently read page.
    const whole = fearlessIndexSentence(row({
      status: "ok", indexed_pages: 42, total_pages: 42, indexed_topics: 1200,
      stale_pages: 2, fully_refreshed_at: now / 1000 - 3 * 3600,
    }), now);
    expect(whole).toContain("the whole listing is indexed, 42 pages, holding 1200 tables.");
    expect(whole).toContain("Every page has been read, the oldest of them 3 hours ago.");
    expect(whole).toContain("2 pages are due to be read again.");
    expect(whole).not.toContain("front was last checked");
    // Pages read days ago are current when the front was checked since.
    const anchored = fearlessIndexSentence(row({
      status: "ok", indexed_pages: 42, total_pages: 42, indexed_topics: 1200,
      stale_pages: 0, fully_refreshed_at: now / 1000 - 3 * 86_400, anchored_at: now / 1000 - 2 * 3600,
    }), now);
    expect(anchored).toContain("Its front was last checked for new posts 2 hours ago, which is where anything new appears.");

    // Two states the counts do not explain on their own.
    expect(fearlessIndexSentence(row({ indexed_pages: 4, stale_pages: 1, retry_after_seconds: 90 }), now))
      .toContain("asked CE Decky to wait, so nothing is read from it for another 90s.");
    // A kept answer counts that wait down from when the source said it, and a
    // wait that is over is not one to tell anybody about.
    const cooled = row({ indexed_pages: 4, stale_pages: 1, retry_after_seconds: 90 });
    expect(fearlessIndexSentence(cooled, now, now - 30_000)).toContain("for another 60s.");
    expect(fearlessIndexSentence(cooled, now, now - 30_000)).not.toContain("These counts are from that search");
    const over = fearlessIndexSentence(cooled, now, now - 120_000);
    expect(over).not.toContain("asked CE Decky to wait");
    // And a snapshot old enough for the index to have moved says whose counts these are.
    expect(over).toContain("These counts are from that search; searching again reads them as they are now.");
    expect(fearlessIndexSentence(row({ indexed_pages: 4, stale_pages: 1, error: "HTTP 503" }), now))
      .toContain("The last read of the listing did not finish: HTTP 503");

    // An empty index is a state rather than a count of nothing, and it is what
    // makes a search of that source find nothing whatever the source holds.
    const empty = fearlessIndexSentence(row({
      status: "unavailable", indexed_pages: 0, total_pages: 42, indexed_topics: 0,
      stale_pages: 42, error: "HTTP 403",
    }), now);
    expect(empty).toContain("none of it has been read yet, so a search finds nothing there until it has.");
    expect(empty).not.toContain("holding 0 tables");
    expect(empty).toContain("The last read of the listing did not finish: HTTP 403");

    // Silence where there is nothing to say: no such source in this search, and
    // an answer from a build that carried no index state.
    expect(fearlessIndexSentence([], now)).toBeNull();
    expect(fearlessIndexSentence(null, now)).toBeNull();
    expect(fearlessIndexSentence(row({}), now)).toBeNull();
  });

  it("describes the record of refused tables by what its entries cannot say", () => {
    // The one row on that screen whose list is somewhere else. How many and how
    // recent are already on it; what it was missing is how far the record
    // spreads and how far back it goes.
    const entry = (overrides: Record<string, unknown>) => ({
      key: "k", sha256: "a".repeat(64), reason: "it did not work", filename: "T.CT",
      app_id: 10, game_name: "Example", game_version: null, table_version: null,
      recorded_at: 1_700_000_000, ...overrides,
    }) as any;
    expect(blockedRecordShape([])).toBeNull();
    // One game is named; a single entry says nothing about a span.
    expect(blockedRecordShape([entry({})])).toBe("Example");
    expect(blockedRecordShape([entry({}), entry({ recorded_at: 1_600_000_000 })]))
      .toBe("Example · since 2020-09-13");
    // A record written in one day says nothing about a span: the row beside
    // this already carries the newest, and printing that date twice is not a
    // second fact.
    expect(blockedRecordShape([entry({}), entry({})])).toBe("Example");
    // More games are counted, because a name here is longer than the row.
    expect(blockedRecordShape([entry({}), entry({ app_id: 20, game_name: "Other" })]))
      .toBe("2 games");
    // A row whose file the source no longer has never produced bytes, and an
    // entry belonging to no game of this device's is counted rather than lost.
    expect(blockedRecordShape([entry({}), entry({ app_id: null, game_name: null, sha256: null })]))
      .toBe("Example · 1 for no game of this device's · 1 without a file of its own");
  });

  it("requires prepared/status exact identity before Home treats runtime as attached", () => {
    const exact: any = {
      prepared: { session_id: "s", app_id: 10, ce_sha256: "a".repeat(64), table_sha256: "b".repeat(64), descriptor_sha256: "c".repeat(64) },
      status: { session_id: "s", app_id: 10, ce_sha256: "a".repeat(64), table_sha256: "b".repeat(64), descriptor_sha256: "c".repeat(64), attached: true, opened_process_id: 42 },
      connected: true, session_current: true,
    };
    expect(isExactRuntimeSession(exact, 10, "b".repeat(64))).toBe(true);
    expect(isExactAttachedRuntime(exact, 10, "b".repeat(64))).toBe(true);
    expect(isExactRuntimeSession({ ...exact, status: { ...exact.status, attached: false, opened_process_id: 0 } }, 10, "b".repeat(64))).toBe(true);
    expect(isExactAttachedRuntime({ ...exact, status: { ...exact.status, attached: false, opened_process_id: 0 } }, 10, "b".repeat(64))).toBe(false);
    expect(isExactAttachedRuntime({ ...exact, session_current: false }, 10, "b".repeat(64))).toBe(false);
    expect(isExactAttachedRuntime({ ...exact, status: { ...exact.status, session_id: "other" } }, 10, "b".repeat(64))).toBe(false);
    expect(isExactAttachedRuntime({ ...exact, status: { ...exact.status, descriptor_sha256: "d".repeat(64) } }, 10, "b".repeat(64))).toBe(false);
    expect(isExactAttachedRuntime(exact, 11, "b".repeat(64))).toBe(false);
    expect(isExactAttachedRuntime(exact, 10, "e".repeat(64))).toBe(false);
    // Attached is not loaded. A Cheat Engine that could not open the table
    // attaches anyway and reports itself healthy, with an address list that
    // answers "missing" for every record, so it is not a session anything here
    // can be run from. The session itself is still exactly this session.
    const emptyTable = { ...exact, status: { ...exact.status, table_load_state: "failed", table_load_error: "Cheat Engine refused to open the table" } };
    expect(isExactRuntimeSession(emptyTable, 10, "b".repeat(64))).toBe(true);
    expect(isExactAttachedRuntime(emptyTable, 10, "b".repeat(64))).toBe(false);
    // A bridge that states nothing about the load is an older one, unchanged.
    expect(isExactAttachedRuntime({ ...exact, status: { ...exact.status, table_load_state: "loaded" } }, 10, "b".repeat(64))).toBe(true);
    expect(isExactAttachedRuntime({ ...exact, status: { ...exact.status, table_load_state: "pending" } }, 10, "b".repeat(64))).toBe(true);
  });
  it("makes every safe actionable control reachable across pages without slice truncation", () => {
    const controls = [control(1, "group"), ...Array.from({ length: 37 }, (_, index) => control(index + 2, index % 5 === 0 ? "script" : "value"))];
    const safe = safeActionableControls(inspection(controls));
    const reached = Array.from({ length: pageCount(safe.length, CONTROL_PAGE_SIZE) }, (_, page) => pageItems(safe, page, CONTROL_PAGE_SIZE)).flat();
    expect(reached.map((item) => item.id)).toEqual(safe.map((item) => item.id));
    expect(reached).toHaveLength(37);
  });

  it("reports zero pages for an empty controller list while keeping page helpers stable", () => {
    expect(pageCount(0, CONTROL_PAGE_SIZE)).toBe(0);
    expect(pageItems([], 4, CONTROL_PAGE_SIZE)).toEqual([]);
  });

  it("excludes group headers, unsupported IDs, and ambiguous IDs from mutation controls", () => {
    const safe = safeActionableControls(inspection([
      control(1, "group"),
      control(null, "value"),
      control(7, "value"),
      control(7, "script", "Duplicate"),
      { ...control(8, "value", "Inconsistent legacy group"), group_header: true },
      control(9, "dropdown"),
    ], [7]));
    expect(safe.map((item) => item.id)).toEqual([9]);
  });

  it("excludes a control whose enclosing script is ambiguous in the exact table", () => {
    // A record inside a script does not exist until that script has run, and a
    // script two MemoryRecords share the ID of cannot be named by any command.
    // Offering the unique child means offering something that can only wait for
    // a parent Cheat Engine will never create.
    const parent = control(4, "script", "Master script");
    parent.path = ["Master script"];
    parent.structure = ["Master script"];
    const twin = control(4, "script", "Master script twin");
    twin.path = ["Elsewhere"];
    twin.structure = ["Elsewhere"];
    const child = control(5, "value", "Inside");
    child.path = ["Master script", "Inside"];
    child.structure = ["Master script", "Inside"];
    const sibling = control(6, "value", "Outside");
    sibling.path = ["Outside"];
    sibling.structure = ["Outside"];

    const safe = safeActionableControls(inspection([parent, twin, child, sibling], [4]));
    expect(safe.map((item) => item.id)).toEqual([6]);
  });

  it("keeps search optional and stable while pinned controls sort first", () => {
    const controls = [control(1, "value", "Health"), control(2, "script", "Infinite ammo"), control(3, "dropdown", "Difficulty")];
    expect(filterControls(controls, "").map((item) => item.id)).toEqual([1, 2, 3]);
    expect(filterControls(controls, "AMMO").map((item) => item.id)).toEqual([2]);
    expect(sortPinnedControls(controls, [3, 1]).map((item) => item.id)).toEqual([1, 3, 2]);
  });

  it("exposes nested table groups as controller sections without hiding descendants", () => {
    const root = control(1, "group", "Root");
    root.path = ["Root"];
    root.structure = ["Root"];
    const nested = control(2, "group", "Nested");
    nested.path = ["Root", "Nested"];
    nested.structure = ["Root", "Nested"];
    const rootValue = control(3, "value", "Root value");
    rootValue.path = ["Root", "Root value"];
    rootValue.structure = ["Root", "Root value"];
    const nestedValue = control(4, "value", "Nested value");
    nestedValue.path = ["Root", "Nested", "Nested value"];
    nestedValue.structure = ["Root", "Nested", "Nested value"];
    const outside = control(5, "value", "Outside");
    outside.path = ["Outside"];
    outside.structure = ["Outside"];
    const table = inspection([root, nested, rootValue, nestedValue, outside]);
    const safe = safeActionableControls(table);
    const sections = controlSections(table, safe);

    expect(sections.map((section) => section.label)).toEqual([
      "All supported controls",
      "Pinned controls",
      "Root",
      // Root is the option directly above, so this one says the level it adds
      // rather than spelling its parent out again.
      "Nested",
    ]);
    expect(controlsForSection(safe, sections[2], []).map((item) => item.id)).toEqual([3, 4]);
    expect(controlsForSection(safe, sections[3], []).map((item) => item.id)).toEqual([4]);
    expect(controlsForSection(safe, sections[1], [4, 5]).map((item) => item.id)).toEqual([4, 5]);
  });


  it("stops the section picker repeating what every section has in common", () => {
    // The real paths of one table on this device. Its author nests every group
    // under two instruction steps, so every option in the picker opened with
    // the same 128 characters and the part that told them apart was at the end
    // of the third line; nine options filled the screen.
    const paths: string[][] = [
    ["[STEP 1] Auto Attach Process - Wait until FULLY loaded into game world", "[STEP 2] Enable / Initialize Table (Enable this SECOND)", "Current Player Pointers - Values may take a few seconds to populate  [Credits: Tuuuup!]", "pa::ServerChildOnlyInGameActor  [READ ONLY - do not modify]"],
    ["[STEP 1] Auto Attach Process - Wait until FULLY loaded into game world", "[STEP 2] Enable / Initialize Table (Enable this SECOND)", "Current Player Pointers - Values may take a few seconds to populate  [Credits: Tuuuup!]", "pa::ServerChildOnlyInGameActor  [READ ONLY - do not modify]", "Player Stat Block  [Base: cplayer+68 -> chain below]"],
    ["[STEP 1] Auto Attach Process - Wait until FULLY loaded into game world", "[STEP 2] Enable / Initialize Table (Enable this SECOND)", "Items Don't Decrease & Inventory Scripts  [ONLY 1 ACTIVE AT A TIME]"],
    ["[STEP 1] Auto Attach Process - Wait until FULLY loaded into game world", "[STEP 2] Enable / Initialize Table (Enable this SECOND)", "Items Don't Decrease & Inventory Scripts  [ONLY 1 ACTIVE AT A TIME]", "Items Don't Decrease  (2 Versions) Updated with AOB from Cielos's table and updated the opcodes"],
    ["[STEP 1] Auto Attach Process - Wait until FULLY loaded into game world", "[STEP 2] Enable / Initialize Table (Enable this SECOND)", "Items Don't Decrease & Inventory Scripts  [ONLY 1 ACTIVE AT A TIME]", "Advanced Inventory Scripts  [Credits: Austin / MPElite]"],
    ["[STEP 1] Auto Attach Process - Wait until FULLY loaded into game world", "[STEP 2] Enable / Initialize Table (Enable this SECOND)", "Max Trust  (People / Pets / Horses)"],
    ["[STEP 1] Auto Attach Process - Wait until FULLY loaded into game world", "[STEP 2] Enable / Initialize Table (Enable this SECOND)", "Durability  [ONLY 1 ACTIVE AT A TIME]"],
    ["[STEP 1] Auto Attach Process - Wait until FULLY loaded into game world", "[STEP 2] Enable / Initialize Table (Enable this SECOND)", "Character Body/Head Scale (For Fun!!) [Credits: bobdandy / MPElite]"]
    ];

    expect(sharedSectionDepth(paths)).toBe(2);
    const labels = paths.map((path) => sectionLabel(path, sharedSectionDepth(paths)));

    expect(labels).toContain("Max Trust (People / Pets / Horses)");
    expect(labels).toContain("Durability [ONLY 1 ACTIVE AT A TIME]");
    // The leaf is what tells one section from another, so it is what survives.
    // Nothing marks what was dropped in front of it: those are groups the
    // picker does not offer, so there is nowhere for that mark to point.
    expect(labels[0]).toBe("pa::ServerChildOnlyInGameActor [READ ONLY - do not modify]");
    expect(labels[1]).toBe("Player Stat Block [Base: cplayer+68 -> chain below]");
    expect(labels.every((label) => label.length <= MAX_SECTION_LABEL)).toBe(true);
    // And they still name different things.
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("stops a section spelling out a parent the picker lists above it", () => {
    // The same repetition one branch down, and what was left of the cropping
    // after the shared prefix went: on this device three of the eight options
    // of one table were cut because each carried a group that was an option two
    // rows up. A CT holds a group's descendants directly under it, so that
    // parent is always immediately above.
    const step1 = "[STEP 1] Auto Attach Process - Wait until FULLY loaded into game world";
    const step2 = "[STEP 2] Enable / Initialize Table (Enable this SECOND)";
    const inventory = "Items Don't Decrease & Inventory Scripts  [ONLY 1 ACTIVE AT A TIME]";
    const paths = [
      [step1, step2, inventory],
      [step1, step2, inventory, "Advanced Inventory Scripts  [Credits: Austin / MPElite]"],
      [step1, step2, "Durability  [ONLY 1 ACTIVE AT A TIME]"],
    ];
    const controls = paths.flatMap((path, index) => {
      const group = control(index * 2 + 1, "group", path[path.length - 1]);
      group.path = path;
      const leaf = control(index * 2 + 2, "value", `Value ${index}`);
      leaf.path = [...path, `Value ${index}`];
      leaf.structure = [...path, `Value ${index}`];
      return [group, leaf];
    });
    const table = inspection(controls);
    const labels = controlSections(table, safeActionableControls(table)).map((section) => section.label);

    expect(labels.slice(2)).toEqual([
      // The author's own double spaces go with it: on a proportional list they
      // are a gap in the middle of a name, and they cost width that decides
      // whether the name has to be cut at all.
      "Items Don't Decrease & Inventory Scripts [ONLY 1 ACTIVE AT A TIME]",
      "Advanced Inventory Scripts [Credits: Austin / MPElite]",
      "Durability [ONLY 1 ACTIVE AT A TIME]",
    ]);
    expect(labels.some((label) => label.includes("\u2026"))).toBe(false);
  });

  it("keeps two options that would read the same apart", () => {
    // A picker is the one place identical rows cannot be lived with: the row
    // says nothing about which of the two it is. Each is given back one more
    // group of its own path until they differ.
    const paths = [
      ["Table", "Client", "Filter"],
      ["Table", "Server", "Filter"],
    ];
    const controls = paths.flatMap((path, index) => {
      const group = control(index * 2 + 1, "group", "Filter");
      group.path = path;
      const leaf = control(index * 2 + 2, "value", `Value ${index}`);
      leaf.path = [...path, `Value ${index}`];
      leaf.structure = [...path, `Value ${index}`];
      return [group, leaf];
    });
    const table = inspection(controls);
    const labels = controlSections(table, safeActionableControls(table)).map((section) => section.label);

    expect(labels.slice(2)).toEqual(["Client \u203a Filter", "Server \u203a Filter"]);
  });

  it("cuts a name too long for the list at its end, so the window keeps its shape", () => {
    // A name past the width of the list wraps and pushes every option below it
    // down. It is cut where a reader stops caring instead.
    const huge = "x".repeat(MAX_SECTION_LABEL * 2);
    const label = sectionLabel(["Group", huge], 1);
    expect(label.length).toBe(MAX_SECTION_LABEL);
    expect(label.endsWith("\u2026")).toBe(true);
    // And a path that does not fit only because of the groups in front of it
    // loses those, in whole groups and in silence, never its own name.
    expect(sectionLabel([`Group ${"y".repeat(MAX_SECTION_LABEL)}`, "Leaf"], 0)).toBe("Leaf");
  });

  it("drops the whole of a context path every row repeats", () => {
    // The picker's rule stops one short, because a section still has to name
    // itself there. A path shown beside a name it does not provide has no such
    // floor: on one real table every code row spent its single truncated line
    // on the same 128 characters and cut off the size and the line count.
    const step1 = "[STEP 1] Auto Attach Process";
    const step2 = "[STEP 2] Enable / Initialize Table";
    expect(sharedContextDepth([[step1, step2, "Health"], [step1, step2, "Stamina"]])).toBe(2);
    // A row with no context of its own repeats nothing, so it does not make
    // the answer zero for every row that does.
    expect(sharedContextDepth([[], [step1], [step1, step2]])).toBe(1);
    // And nothing shared is nothing dropped.
    expect(sharedContextDepth([["Player"], ["World"]])).toBe(0);
    expect(sharedContextDepth([["Player"]])).toBe(0);
  });

  it("never leaves a section with nothing to call itself", () => {
    // Nothing is repeated when there is only one of them, so nothing is
    // dropped: one real table has a single group and was losing the group it
    // sits under for no gain at all.
    expect(sharedSectionDepth([["Only group"]])).toBe(0);
    expect(sharedSectionDepth([["Setup", "Cheats"]])).toBe(0);
    expect(sectionLabel(["Setup", "Cheats"], 0)).toBe("Setup \u203a Cheats");
    // And a single group keeps the whole of its own name.
    expect(sectionLabel(["Only group"], 0)).toBe("Only group");
  });

  it("remembers a switch's key with its toggle, because the toggle is the value", () => {
    // Remembering `active` alone replays the activation next session with
    // nothing written, and a flag frozen at whatever the game holds is a cheat
    // that reports itself on and is off. The user never typed a value here:
    // they pressed the switch, which is the only control such a record has.
    const flag = {
      id: 4, description: "bEnableGodMode", path: ["bEnableGodMode"], structure: ["bEnableGodMode"], variable_type: "4 Bytes",
      kind: "dropdown" as const, group_header: false, has_assembler_script: false,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]] as [string, string][],
      dropdown_read_only: false, switch_on_value: "1",
    };
    // Nothing could be read after the press, so it is the key it was left on,
    // and not the one remembered from before it.
    for (const [active, key, before] of [[true, "1", "0"], [false, "0", "1"]] as const) {
      expect(rememberedSelection([flag], [{ record_id: 4, active, value: "??" }],
        [{ record_id: 4, active: !active, value: before }], new Set([4]), new Set()))
        .toEqual([{ record_id: 4, active, value: key }]);
    }
    expect(rememberedSelection([flag], [{ record_id: 4, active: true, value: "1" }], [], new Set([4]), new Set()))
      .toEqual([{ record_id: 4, active: true, value: "1" }]);
    // And switched off it remembers the off key, not the on one it had.
    expect(rememberedSelection(
      [flag],
      [{ record_id: 4, active: false, value: "0" }],
      [{ record_id: 4, active: true, value: "1" }],
      new Set([4]),
      new Set(),
    )).toEqual([{ record_id: 4, active: false, value: "0" }]);
    // Switched off along with the script that created it, so it has no state
    // row at all. Keeping the on value it used to hold would write that value
    // into the game next session and then release it, which is the cheat on.
    expect(rememberedSelection(
      [flag],
      [],
      [{ record_id: 4, active: true, value: "1" }],
      new Set([4]),
      new Set(),
    )).toEqual([{ record_id: 4, active: false, value: "0" }]);
  });

  it("remembers only explicit CE Decky selections and preflights persistence before runtime mutation", () => {
    const controls = [control(1, "script"), control(2, "value"), control(3, "value")];
    const states = [
      { record_id: 1, active: true, value: null },
      { record_id: 2, active: true, value: "200" },
      { record_id: 3, active: true, value: "300" },
    ];
    const remembered = rememberedSelection(controls, states, [
      { record_id: 2, active: true, value: null },
    ], new Set([1]), new Set([3]));
    expect(remembered).toEqual([
      { record_id: 1, active: true, value: null },
      { record_id: 2, active: true, value: null },
      { record_id: 3, active: null, value: "300" },
    ]);
    expect(rememberedSelectionBudgetError([], remembered)).toBeNull();
    expect(rememberedSelection(
      controls,
      [{ record_id: 1, active: false, value: null }, { record_id: 2, active: false, value: "999" }, { record_id: 3, active: true, value: "300" }],
      [{ record_id: 2, active: true, value: "200" }],
      new Set(),
      new Set(),
    )).toEqual([{ record_id: 2, active: true, value: "200" }]);

    const tooMany = Array.from({ length: 1025 }, (_, index) => ({ record_id: index, active: true, value: null }));
    expect(rememberedSelectionBudgetError([], tooMany)).toMatch(/1025 controls/);
  });

  it("overlays remembered fields without erasing untouched startup fields", () => {
    expect(effectiveStartupPreferences(
      [{ record_id: 5, active: true, value: "10" }],
      [{ record_id: 5, active: null, value: "20" }, { record_id: 7, active: false, value: null }],
    )).toEqual([
      { record_id: 5, active: true, value: "20" },
      { record_id: 7, active: false, value: null },
    ]);
  });

  it("warns about configured child startup whose actionable parent is not explicitly enabled", () => {
    const parent = control(10, "script", "Parent script");
    parent.path = ["Parent script"];
    parent.structure = ["Parent script"];
    const child = control(11, "value", "Child value");
    child.path = ["Parent script", "Child value"];
    child.structure = ["Parent script", "Child value"];
    const controls = [parent, child];

    expect(startupParentWarnings(controls, [{ record_id: 11, active: true, value: null }])).toEqual([
      { childId: 11, parentId: 10 },
    ]);
    expect(startupParentWarnings(controls, [
      { record_id: 10, active: true, value: null },
      { record_id: 11, active: true, value: null },
    ])).toEqual([]);
  });

  it("keeps retry-attach choices deterministic across process-enumeration order and case", () => {
    expect(isValidProcessBasename("game.exe")).toBe(true);
    expect(isValidProcessBasename("żółć.exe")).toBe(true);
    expect(isValidProcessBasename(`${"界".repeat(255)}.exe`)).toBe(true);
    expect(isValidProcessBasename("game")).toBe(false);
    expect(isValidProcessBasename("folder/game.exe")).toBe(false);
    expect(isValidProcessBasename("ga\u202eme.exe")).toBe(false);
    expect(isValidProcessBasename("ga\u200bme.exe")).toBe(false);
    expect(isValidProcessBasename("game\u0301.exe")).toBe(false);

    const expected = [
      { name: "game.exe", pids: [11, 22], runtimeNoise: false },
      { name: "other.exe", pids: [40], runtimeNoise: false },
    ];
    expect(runtimeAttachCandidates([
      [40, "other.exe"],
      [11, "GAME.EXE"],
      [30, "helper"],
      [31, "ga\u202eme.exe"],
      [22, "game.exe"],
    ])).toEqual(expected);
    expect(runtimeAttachCandidates([
      [22, "game.exe"],
      [30, "helper"],
      [40, "other.exe"],
      [11, "GAME.EXE"],
    ])).toEqual(expected);
  });

  it("uses the newest runtime result for a MemoryRecord", () => {
    const results = [
      { generation: 1, record_id: 2, ok: true, active: false, value: "1", error: null },
      { generation: 2, record_id: 2, ok: true, active: true, value: "2", error: null },
    ];
    expect(latestRuntimeResult(results, 2)?.generation).toBe(2);
    expect(latestRuntimeResult(results, 99)).toBeNull();
  });
});


describe("running-game launcher classification", () => {
  it("identifies store launchers by executable name without guessing from a parent path", () => {
    expect(isKnownLauncherExecutable("C:\\Program Files\\Epic Games\\Launcher\\Portal\\Binaries\\Win64\\EpicGamesLauncher.exe")).toBe(true);
    expect(isKnownLauncherExecutable("/home/deck/Games/GOG Galaxy/GalaxyClient.exe")).toBe(true);
    // Steam keeps the surrounding quotes on a shortcut target.
    expect(isKnownLauncherExecutable('"/opt/launchers/Battle.net.exe"')).toBe(true);
    expect(isKnownLauncherExecutable("/home/deck/Games/Ubisoft Game Launcher/anything.exe")).toBe(false);
    expect(isKnownLauncherExecutable("C:\\Program Files (x86)\\GOG Galaxy\\Games\\Cyberpunk 2077\\bin\\x64\\Cyberpunk2077.exe")).toBe(false);
    expect(isKnownLauncherExecutable("/home/deck/Games/Lumen.Hollow/Voyage12_Steam.exe")).toBe(false);
    expect(isKnownLauncherExecutable(null)).toBe(false);
    expect(isKnownLauncherExecutable("")).toBe(false);
  });

  it("drops launchers from an ambiguous observation but never empties it", () => {
    const candidates = [
      { appId: 1, exe: "/games/Epic Games/Launcher/EpicGamesLauncher.exe" },
      { appId: 2, exe: "/games/Voyage12_Steam.exe" },
    ];
    expect(withoutKnownLaunchers(candidates, (candidate) => candidate.exe).map((candidate) => candidate.appId)).toEqual([2]);

    // Every candidate looking like a launcher is not a reason to report that
    // nothing is running; the manual choice must stay available instead.
    const launchersOnly = [
      { appId: 1, exe: "/games/Epic Games/Launcher/EpicGamesLauncher.exe" },
      { appId: 3, exe: "/games/GOG Galaxy/GalaxyClient.exe" },
    ];
    expect(withoutKnownLaunchers(launchersOnly, (candidate) => candidate.exe)).toHaveLength(2);

    // A Steam library app exposes no shortcut executable and is never dropped.
    const steamApps = [{ appId: 4, exe: null }, { appId: 5, exe: null }];
    expect(withoutKnownLaunchers(steamApps, (candidate) => candidate.exe)).toHaveLength(2);
  });
});


describe("Wine runtime process classification", () => {
  it("keeps the game executables and drops the prefix's own processes", () => {
    // The exact observation for Lumen Hollow: Voyage 12 on the target.
    expect(withoutWineRuntimeProcesses([
      "crashpad_handler.exe", "Voyage12_Steam.exe", "explorer.exe", "plugplay.exe",
      "rpcss.exe", "LumenHollow-Win64-Shipping.exe", "services.exe", "steam.exe",
      "svchost.exe", "tabtip.exe", "winedevice.exe", "xalia.exe",
    ])).toEqual(["Voyage12_Steam.exe", "LumenHollow-Win64-Shipping.exe"]);
  });

  it("returns nothing when every observed process is runtime noise", () => {
    // Review opened during startup, before the game's own binary appeared. The
    // old fallback handed this list back unfiltered, so defaultTargetProcess
    // picked a helper, Use this table persisted it, and later sessions attached
    // the table to that helper.
    expect(withoutWineRuntimeProcesses(["explorer.exe", "services.exe"])).toEqual([]);
    expect(withoutWineRuntimeProcesses(["xalia.exe", "crashpad_handler.exe"])).toEqual([]);
    expect(withoutWineRuntimeProcesses([])).toEqual([]);
  });

  it("leaves the target unresolved until the real game process appears", () => {
    const startup = ["xalia.exe", "crashpad_handler.exe"];
    expect(defaultTargetProcess({ observed: withoutWineRuntimeProcesses(startup) })).toBe("");

    const settled = [...startup, "LumenHollow-Win64-Shipping.exe"];
    expect(defaultTargetProcess({ observed: withoutWineRuntimeProcesses(settled) }))
      .toBe("LumenHollow-Win64-Shipping.exe");
  });

  it("classifies only by exact basename, never by a parent path", () => {
    expect(isWineRuntimeExecutable("Z:\\games\\explorer\\MyGame.exe")).toBe(false);
    expect(isWineRuntimeExecutable("C:\\windows\\system32\\explorer.exe")).toBe(true);
  });
});


describe("default target process", () => {
  const observed = ["Voyage12_Steam.exe", "LumenHollow-Win64-Shipping.exe"];
  const launcher = "\"/home/deck/Games/Lumen.Hollow.Voyage.12/Voyage12_Steam.exe\"";

  it("keeps a confirmed process that is not the observed launcher", () => {
    expect(defaultTargetProcess({
      confirmed: "Chosen.exe", tableHints: ["Other.exe"], observed, launchExecutable: launcher,
    })).toBe("Chosen.exe");
  });

  it("repairs a saved launcher default when another game process is now observed", () => {
    expect(defaultTargetProcess({
      confirmed: "Voyage12_Steam.exe", tableHints: [], observed, launchExecutable: launcher,
    })).toBe("LumenHollow-Win64-Shipping.exe");
  });

  it("keeps a confirmed launcher when it is the only running candidate", () => {
    expect(defaultTargetProcess({
      confirmed: "Voyage12_Steam.exe",
      observed: ["Voyage12_Steam.exe"],
      launchExecutable: launcher,
    })).toBe("Voyage12_Steam.exe");
  });

  it("prefers the table's own name in the spelling the game is running", () => {
    // The exact reviewed table writes `Lumenhollow-Win64-Shipping.exe`; the process
    // is `LumenHollow-Win64-Shipping.exe`, and Cheat Engine matches either way.
    expect(defaultTargetProcess({
      tableHints: ["Lumenhollow-Win64-Shipping.exe"], observed, launchExecutable: launcher,
    })).toBe("LumenHollow-Win64-Shipping.exe");
  });

  it("trusts the running game over a hint for a different build", () => {
    // Two tables in the same topic name the Epic build's executable.
    expect(defaultTargetProcess({
      tableHints: ["LumenHollowEos-Win64-Shipping.exe"], observed, launchExecutable: launcher,
    })).toBe("LumenHollow-Win64-Shipping.exe");
  });

  it("skips the game's own launch executable when nothing names a process", () => {
    expect(defaultTargetProcess({ observed, launchExecutable: launcher }))
      .toBe("LumenHollow-Win64-Shipping.exe");
  });

  it("uses the table's hint when the game is not running", () => {
    expect(defaultTargetProcess({ tableHints: ["Lore.exe"], observed: [] })).toBe("Lore.exe");
  });

  it("selects the launcher only when it is the single observed process", () => {
    // The launch executable is an inverse signal, not a veto: for plenty of
    // games it is the game. Refusing it as the sole candidate would leave every
    // single-process game to be typed in by hand.
    expect(defaultTargetProcess({ observed: ["Voyage12_Steam.exe"], launchExecutable: launcher }))
      .toBe("Voyage12_Steam.exe");
  });

  it("leaves manual entry when nothing at all is known", () => {
    expect(defaultTargetProcess({ tableHints: [], observed: [] })).toBe("");
    expect(defaultTargetProcess({ tableHints: ["not a process"], observed: ["also/invalid"] })).toBe("");
  });
});


describe("a target process chosen before the game has ever run", () => {
  const listing = (names: Array<[string, number, string]>) => ({
    schema: 1, app_id: 220, install_dir: "/games/Half-Life 2", truncated: false, reason: null,
    executables: names.map(([name, depth, directory]) => ({ name, depth, directory, size_bytes: 1 })),
  });

  it("ranks the game's own files by depth, which is the only honest signal", () => {
    // Half-Life 2's root holds exactly `hl2.exe` and its `bin/` holds thirty
    // odd SDK compilers. Every one of those reads like a plausible program, so
    // nothing about the names separates them and the position does.
    const found = installedGameExecutables(listing([
      ["vrad.exe", 1, "bin"],
      ["hl2.exe", 0, ""],
      ["hammer.exe", 1, "bin"],
    ]));
    expect(found.map((item) => item.name)).toEqual(["hl2.exe", "hammer.exe", "vrad.exe"]);
  });

  it("drops what ships in a game folder and never owns its memory", () => {
    // These never appear in a running game's process table, which is why the
    // live lists never needed them: a crash handler runs after the game stops
    // and a redistributable runs once at install. Walking the folder is what
    // puts them in front of a reader, and a Unity title's sits in the root
    // beside the game's own binary, which is the position that decides a
    // default.
    const found = installedGameExecutables(listing([
      ["Game.exe", 0, ""],
      ["UnityCrashHandler64.exe", 0, ""],
      ["vcredist_x64.exe", 1, "_CommonRedist"],
      ["explorer.exe", 1, "tools"],
    ]));
    expect(found.map((item) => item.name)).toEqual(["Game.exe"]);
  });

  it("preselects only the one root executable, never a choice between two", () => {
    expect(soleInstalledExecutable(listing([["hl2.exe", 0, ""], ["vrad.exe", 1, "bin"]]))).toBe("hl2.exe");
    // Two at the root is a question, and the reader answers it.
    expect(soleInstalledExecutable(listing([["Game.exe", 0, ""], ["Launcher.exe", 0, ""]]))).toBeNull();
    // And nothing at the root is nothing: a binary two directories down is
    // offered in the picker and is not a default.
    expect(soleInstalledExecutable(listing([["Game-Win64-Shipping.exe", 2, "Binaries/Win64"]]))).toBeNull();
    expect(soleInstalledExecutable(null)).toBeNull();
  });

  it("offers only the library entries this device actually holds", () => {
    // Measured on a Steam Deck beside a Steam Machine: Steam offered 39
    // non-Steam shortcuts while the Deck's own store held 6, and 9 of its 22
    // installed apps were Proton builds and Steam Linux Runtimes.
    const games = [
      { appId: 220, name: "Half-Life 2", sortAs: "", isShortcut: false },
      { appId: 1151340, name: "Fallout 76", sortAs: "", isShortcut: false },
      { appId: 3658110, name: "Proton 10.0", sortAs: "", isShortcut: false },
      { appId: 3407131886, name: "Halo Campaign Evolved", sortAs: "", isShortcut: true },
      { appId: 4093505389, name: "Neon Bazaar", sortAs: "", isShortcut: true },
    ] as any;
    const library = {
      schema: 1,
      steam_app_ids: [220, 3658110],
      unstartable_app_ids: [3658110],
      shortcut_app_ids: [3407131886],
      reason: null,
      shortcuts_reason: null,
    } as any;
    expect(gamesOnThisDevice(games, library).map((game) => game.appId))
      .toEqual([220, 3407131886]);

    // An unreadable answer is not evidence that a game is missing, and hiding
    // the user's own library is the worse mistake of the two.
    expect(gamesOnThisDevice(games, { ...library, reason: "could not read" }).map((game) => game.appId))
      .toEqual([220, 1151340, 3658110, 3407131886]);
    expect(gamesOnThisDevice(games, { ...library, shortcuts_reason: "no store" }).map((game) => game.appId))
      .toEqual([220, 3407131886, 4093505389]);
    expect(gamesOnThisDevice(games, null)).toEqual(games);
  });

  it("takes what Steam starts over anything read off the disk", () => {
    // The whole of the change: Half-Life 2's folder holds twenty-eight Windows
    // executables and Steam's own record holds one line. The client cannot
    // start a game without knowing what to start, so this is not a guess about
    // names or depths, it is the same record the client uses.
    const declared = {
      schema: 2, app_id: 220, install_dir: "/games/Half-Life 2", truncated: false,
      source: "steam", declared_reason: null, reason: null,
      executables: [
        { name: "cs2.exe", directory: "game/bin/win64", depth: 3, size_bytes: 1, declared: true, description: null },
        { name: "csgo_legacy_app.exe", directory: "game/csgo/bin/legacy", depth: 4, size_bytes: 1, declared: true, description: "Legacy" },
      ],
    } as any;
    // Steam's own order, not the shallowest first: three directories down says
    // nothing against the program the client runs.
    expect(installedGameExecutables(declared).map((item) => item.name))
      .toEqual(["cs2.exe", "csgo_legacy_app.exe"]);
    expect(declaredLaunchExecutable(declared)).toBe("cs2.exe");
    expect(defaultTargetProcess({ installed: declared })).toBe("cs2.exe");
    // A game Steam starts through a store client of its own keeps it. That
    // name is dropped from a walk of a folder, where it is a client that
    // happens to ship beside the game; here it is the answer to the question,
    // and dropping it left the screen with no candidates at all.
    const throughLauncher = {
      ...declared,
      executables: [{ name: "upc.exe", directory: "", depth: 0, size_bytes: 1, declared: true, description: null }],
    } as any;
    expect(declaredLaunchExecutable(throughLauncher)).toBe("upc.exe");
    // A list the folder walk produced declares nothing, and the strict
    // one-root-executable rule is what still decides a default there.
    expect(declaredLaunchExecutable(listing([["hl2.exe", 0, ""]]))).toBeNull();
    expect(declaredLaunchExecutable(null)).toBeNull();
    // And every observation still outranks it, because a game that is running
    // has answered the question this was asked in place of.
    expect(defaultTargetProcess({ observed: ["running.exe"], installed: declared })).toBe("running.exe");
    expect(defaultTargetProcess({ tableHints: ["table.exe"], installed: declared })).toBe("table.exe");
  });

  it("uses the game's files only when nothing else says anything", () => {
    const installed = listing([["hl2.exe", 0, ""]]);
    // The case this exists for: a table that names nothing, for a game that is
    // not running. Before this the screen had no candidate and its one press
    // could not be made until the game had been started once.
    expect(defaultTargetProcess({ installed })).toBe("hl2.exe");
    // And every stronger signal outranks it.
    expect(defaultTargetProcess({ tableHints: ["table.exe"], installed })).toBe("table.exe");
    expect(defaultTargetProcess({ observed: ["running.exe"], installed })).toBe("running.exe");
    expect(defaultTargetProcess({ confirmed: "saved.exe", installed })).toBe("saved.exe");
  });

  it("says what the game did start when the saved process is not among it", () => {
    const observation = (over: Record<string, unknown>) => ({
      app_id: 10, running: true, pids: [1], windows_executables: ["Game.exe", "explorer.exe"], ...over,
    }) as any;
    expect(absentLiveTarget(observation({}), "hl2.exe")).toEqual(["Game.exe"]);
    // Nothing to say where the name is right, or where the absence cannot be
    // proved: a game that is not running started nothing, an observation with
    // no Windows process at all is a prefix that has not got going, and a list
    // that reached the backend's own cap of 32 may have been cut.
    expect(absentLiveTarget(observation({}), "game.exe")).toBeNull();
    expect(absentLiveTarget(observation({ running: false }), "hl2.exe")).toBeNull();
    expect(absentLiveTarget(observation({ windows_executables: [] }), "hl2.exe")).toBeNull();
    expect(absentLiveTarget(observation({
      windows_executables: Array.from({ length: 32 }, (_, index) => `p${index}.exe`),
    }), "hl2.exe")).toBeNull();
    expect(absentLiveTarget(null, "hl2.exe")).toBeNull();
    expect(absentLiveTarget(observation({}), null)).toBeNull();
  });

  it("leaves a just-started target ten seconds to load, counted from its own start", () => {
    const now = 1_000_000_000;
    const game = (started: Record<string, number> | undefined, running = true) => ({
      app_id: 10, running, pids: [1], windows_executables: ["Game.exe"], windows_executable_started: started,
    }) as any;
    // From the program's start, whatever the case of its name.
    expect(autoloadSettleRemainingMs(game({ "Game.exe": now / 1000 - 3 }), "game.exe", now)).toBe(7000);
    expect(autoloadSettleRemainingMs(game({ "Game.exe": now / 1000 - 60 }), "game.exe", now)).toBe(0);
    // A start nobody could read waits for nothing, which is what Auto-load did
    // before; nor does a game that is not running or a target not yet named.
    expect(autoloadSettleRemainingMs(game(undefined), "game.exe", now)).toBe(0);
    expect(autoloadSettleRemainingMs(game({ "Launcher.exe": now / 1000 }), "game.exe", now)).toBe(0);
    expect(autoloadSettleRemainingMs(game({ "Game.exe": now / 1000 }, false), "game.exe", now)).toBe(0);
    expect(autoloadSettleRemainingMs(game({ "Game.exe": now / 1000 }), "", now)).toBe(0);
    // A start in the future is a clock moved under it, and waits the whole wait at most.
    expect(autoloadSettleRemainingMs(game({ "Game.exe": now / 1000 + 3600 }), "game.exe", now)).toBe(10_000);
  });

  it("says nothing when all the game has running is Wine's own machinery", () => {
    // The state a prefix mid-startup is in, and the state a game that has
    // EXITED is in, because `running` stays true while wineserver, the Proton
    // chain and Steam's reaper still report the AppID. Handing the unfiltered
    // list back offered `explorer.exe` as a one-press repair for a game that
    // was not running at all, and the press overwrites a working target.
    const leftovers = {
      app_id: 10, running: true, pids: [1],
      windows_executables: ["explorer.exe", "services.exe", "winedevice.exe"],
    } as any;
    expect(absentLiveTarget(leftovers, "Game-Win64-Shipping.exe")).toBeNull();
  });

  it("counts the collection cap before the validity filter, not after", () => {
    // The cap is about what the backend collected. Filtering first let a full
    // list of 32 lose one malformed name and pass the guard as 31, which is the
    // panel asserting an absence from a list it knows may have been cut.
    const full = Array.from({ length: 31 }, (_, index) => `p${index}.exe`);
    const cut = {
      app_id: 10, running: true, pids: [1],
      windows_executables: [...full, "not\u0301nfc.exe"],
    } as any;
    expect(absentLiveTarget(cut, "Game.exe")).toBeNull();
  });
});

describe("second observed game on the target", () => {
  // Cobalt Ascent, observed live beside the first reviewed game: the same
  // launcher-then-engine shape, a different engine binary name, and Proton's
  // accessibility helper running beside both.
  const observed = ["CobaltAscent-Win64-Shipping.exe", "CobaltAscent.exe", "xalia.exe"];

  it("keeps only the game's own executables", () => {
    expect(withoutWineRuntimeProcesses(observed))
      .toEqual(["CobaltAscent-Win64-Shipping.exe", "CobaltAscent.exe"]);
  });

  it("defaults to the engine binary rather than the observed launch executable", () => {
    expect(defaultTargetProcess({
      observed: withoutWineRuntimeProcesses(observed),
      launchExecutable: "CobaltAscent.exe",
    })).toBe("CobaltAscent-Win64-Shipping.exe");
  });
});


describe("compact cheat rows", () => {
  const base = {
    id: 7, description: "Outgoing Damage %", variable_type: "Float", kind: "value" as const,
    group_header: false, has_assembler_script: false, dropdown_values: [] as [string, string][],
    dropdown_read_only: false,
  };

  it("labels a row with its leaf name and keeps the group as context", () => {
    const control = { ...base, path: ["Enable 1.0", "Outgoing Damage Scaling?", "Outgoing Damage %"], structure: ["Enable 1.0", "Outgoing Damage Scaling?", "Outgoing Damage %"] };
    expect(controlRowLabel(control)).toBe("Outgoing Damage %");
    expect(controlRowContext(control)).toBe("Enable 1.0 \u203a Outgoing Damage Scaling?");
  });

  it("falls back to the description and never renders an empty row label", () => {
    expect(controlRowLabel({ ...base, path: ["  "], structure: ["  "] })).toBe("Outgoing Damage %");
    expect(controlRowLabel({ ...base, path: [], structure: [], description: "" })).toBe("Record 7");
    expect(controlRowContext({ ...base, path: ["Only"], structure: ["Only"] })).toBe("");
  });

  it("offers typed value editing only where the exact table supports it", () => {
    expect(controlAcceptsTypedValue({ ...base, path: ["v"], structure: ["v"] })).toBe(true);
    expect(controlAcceptsTypedValue({ ...base, path: ["s"], structure: ["s"], kind: "script" })).toBe(false);
    expect(controlAcceptsTypedValue({ ...base, path: ["d"], structure: ["d"], kind: "dropdown" })).toBe(true);
    expect(controlAcceptsTypedValue({ ...base, path: ["d"], structure: ["d"], kind: "dropdown", dropdown_read_only: true })).toBe(false);
  });

  it("names a saved value its read-only list does not declare, and nothing else", () => {
    const state = { ...base, path: ["State"], structure: ["State"], kind: "dropdown" as const, dropdown_read_only: true,
      dropdown_values: [["-1", "Default"], ["0", "Unlocked"], ["1", "Locked"]] as [string, string][] };
    expect(storedValueOutsideList(state, [undefined, null, "0", "5"])).toBe("5");
    expect(storedValueOutsideList(state, ["1", null])).toBeNull();
    // A list that takes a typed value holds whatever was typed into it.
    expect(storedValueOutsideList({ ...state, dropdown_read_only: false }, ["5"])).toBeNull();
    // A switch's toggle is its value, and startup writes its key.
    const flag = { ...state, dropdown_values: [["0", "Disabled"], ["1", "Enabled"]] as [string, string][], switch_on_value: "1" };
    expect(storedValueOutsideList(flag, ["*"])).toBeNull();
  });

  it("draws a two-entry on/off list as a switch and nothing else", () => {
    const flag = {
      ...base, path: ["bEnableGodMode"], structure: ["bEnableGodMode"], kind: "dropdown" as const,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]] as [string, string][],
      switch_on_value: "1",
    };
    expect(controlIsSwitch(flag)).toBe(true);
    // Neither control is drawn for it, and it is never held back for a missing
    // value: the toggle writes one key or the other, so it always has one.
    expect(controlAcceptsTypedValue(flag)).toBe(false);
    expect(controlNeedsValueInput(flag)).toBe(false);
    expect(switchValueFor(flag, true)).toBe("1");
    expect(switchValueFor(flag, false)).toBe("0");
    expect(switchValueFor(flag, null)).toBe(null);
    expect(switchValuesFor(flag)).toEqual({ on: "1", off: "0" });
    // Disable all writes the backend's off keys and no others: the backend
    // knows which flags a script allocates and which of those are safe.
    expect([...switchOffValues({ switch_off_values: [[7, "0"], [9, "0"]] }, [flag])]).toEqual([[7, "0"]]);
    expect([...switchOffValues({}, [flag])]).toEqual([]);
  });

  it("draws a flag without a list of its own as the same switch", () => {
    const flag = {
      ...base, path: ["Enable", "God mode"], structure: ["Enable", "God mode"], variable_type: "4 Bytes",
      switch_on_value: "1", switch_off_value: "0", switch_source: "code" as const,
    };
    expect(controlIsSwitch(flag)).toBe(true);
    expect(controlAcceptsTypedValue(flag)).toBe(false);
    expect(controlNeedsValueInput(flag)).toBe(false);
    expect(switchValuesFor(flag)).toEqual({ on: "1", off: "0" });
    // An on key with nothing that says off is no switch: nothing could end it.
    expect(controlIsSwitch({ ...flag, switch_off_value: null })).toBe(false);
  });

  it("says when the game holds the other answer, and only then", () => {
    const flag = {
      ...base, path: ["God mode"], structure: ["God mode"], switch_on_value: "1", switch_off_value: "0",
    };
    expect(switchDisagreement(flag, false, "1")).toBe("on in the game");
    expect(switchDisagreement(flag, false, "00000001")).toBe("on in the game");
    expect(switchDisagreement(flag, true, "0")).toBe("off in the game");
    expect(switchDisagreement(flag, false, "0")).toBeNull();
    expect(switchDisagreement(flag, true, "1")).toBeNull();
    // Neither key, unread, or a toggle nobody knows: nothing is claimed.
    expect(switchDisagreement(flag, false, "7")).toBeNull();
    expect(switchDisagreement(flag, false, "??")).toBeNull();
    expect(switchDisagreement(flag, false, null)).toBeNull();
    expect(switchDisagreement(flag, null, "1")).toBeNull();
    expect(switchDisagreement({ ...flag, switch_on_value: null }, false, "1")).toBeNull();
  });

  it("remembers a switch by its own key, however the game's answer is padded", () => {
    const flag = { ...base, path: ["God mode"], structure: ["God mode"], switch_on_value: "1", switch_off_value: "0" };
    const remembered = (active: boolean, value: string) =>
      rememberedSelection([flag], [{ record_id: 7, active, value }], [], new Set([7]), new Set());
    expect(remembered(false, "00000000")).toEqual([{ record_id: 7, active: false, value: "0" }]);
    expect(remembered(true, "00000001")).toEqual([{ record_id: 7, active: true, value: "1" }]);
    expect(remembered(true, "5")).toEqual([{ record_id: 7, active: true, value: "5" }]);
  });

  it("says on a pinned row what the game holds", () => {
    const flag = { ...base, path: ["God mode"], structure: ["God mode"], switch_on_value: "1", switch_off_value: "0", declared_default: null };
    const row = (active: boolean, value: string) =>
      pinnedCheatRows([flag], [7], [{ generation: 1, record_id: 7, ok: true, active, value, error: null } as any])[0].summary;
    expect(row(false, "1")).toBe("on in the game");
    expect(row(true, "1")).toBe("");
  });

  it("reads a value back in any padding and never takes two numbers for one", () => {
    expect(sameWrittenValue("00000001", "1")).toBe(true);
    expect(sameWrittenValue("1.0", "1")).toBe(true);
    expect(sameWrittenValue("1.50", "1.5")).toBe(true);
    expect(sameWrittenValue("-0", "0")).toBe(true);
    expect(sameWrittenValue("0", "00")).toBe(true);
    // Letters make a number too, where Cheat Engine shows a record as hexadecimal.
    expect(sameWrittenValue("ff", " 000000FF ")).toBe(true);
    expect(sameWrittenValue("A", "0a")).toBe(true);
    expect(sameWrittenValue("FF", "FFF")).toBe(false);
    expect(sameWrittenValue("A0", "A")).toBe(false);
    expect(sameWrittenValue("0xFF", "FF")).toBe(false);
    expect(sameWrittenValue("on", "ON")).toBe(false);
    expect(sameWrittenValue("10", "1")).toBe(false);
    expect(sameWrittenValue("-1", "1")).toBe(false);
    expect(sameWrittenValue("", "0")).toBe(false);
    // Past what a number holds exactly, and never through an exponent.
    expect(sameWrittenValue("9007199254740993", "9007199254740992")).toBe(false);
    expect(sameWrittenValue("1e1", "10")).toBe(false);
  });

  it("asks nothing about a read-only list with one entry", () => {
    const only = {
      ...base, path: ["Mode"], structure: ["Mode"], kind: "dropdown" as const,
      dropdown_values: [["3", "Hardcore"]] as [string, string][], dropdown_read_only: true,
    };
    expect(soleListedValue(only)).toBe("3");
    // Nor is one sent to be switched on without it.
    expect(controlsMissingRequiredValue([only], new Map([[7, { active: true, value: "3" }]]), new Set([7]))).toEqual([]);
    expect(pinnedMissingRequiredValue([only], new Map(), [7])).toEqual([]);
    expect(soleListedValue({ ...only, dropdown_read_only: false })).toBeNull();
    expect(soleListedValue({ ...only, dropdown_values: [["3", "a"], ["4", "b"]] })).toBeNull();
    expect(soleListedValue({ ...only, dropdown_values: [] })).toBeNull();
  });

  it("keeps the answer typed into a switch that used to have a field", () => {
    const script = { ...base, id: 1, path: ["Enable"], structure: ["Enable"], kind: "script" as const, has_assembler_script: true };
    const flag = {
      ...base, id: 2, path: ["Enable", "God mode"], structure: ["Enable", "God mode"],
      switch_on_value: "1", switch_off_value: "0", switch_source: "code" as const, declared_default: "1", switch_off_is_safe: true,
    };
    const controls = [script, flag];
    const typed = new Map([[2, "1"]]);
    const asked = switchesStillTyped(controls, typed, []);
    expect([...asked]).toEqual([2]);
    // The script started by hand leaves it on, as Auto-load does.
    const after = new Map<number, boolean | null>([[1, true], [2, false]]);
    expect(switchesToHoldOff([script], controls, asked)).toEqual([]);
    expect(settingsForStartedScripts([script], controls, after, typed, new Set(), asked))
      .toEqual([{ control: flag, value: "1", running: [] }]);
    // A toggle touched since is the later answer, and an author's own on/off
    // list never had a field whose value meant this.
    expect([...switchesStillTyped(controls, typed, [{ record_id: 2, active: false, value: "1" }])]).toEqual([]);
    expect([...switchesStillTyped([script, { ...flag, switch_source: "list" }], typed, [])]).toEqual([]);
    // Off typed and off toggled say the same thing.
    expect([...switchesStillTyped(controls, new Map([[2, "0"]]), [{ record_id: 2, active: false, value: null }])]).toEqual([2]);
    expect([...switchesStillTyped(controls, new Map([[2, "0"]]), [{ record_id: 2, active: true, value: "1" }])]).toEqual([]);
    expect(settingsForStartedScripts([script], controls, after, typed, new Set())).toEqual([]);
  });

  it("knows a cheat kept off at a typed number from one left on", () => {
    const flag = {
      ...base, id: 2, path: ["God mode"], structure: ["God mode"],
      switch_on_value: "1", switch_off_value: "0", switch_source: "code" as const,
    };
    const frozen = (remembered: any[], typed: [number, string][] = [], startup: any[] = [], control: any = flag) =>
      [...switchesFrozenAsTyped([control], startup, remembered, new Map(typed))];
    const on = (value: string | null) => [{ record_id: 2, active: true, value }];
    expect(frozen(on("0"), [[2, "0"]])).toEqual([2]);
    expect(frozen(on(null), [[2, "0"]])).toEqual([2]);
    expect(frozen(on("7"), [[2, "7"]])).toEqual([2]);
    expect(frozen(on("0"), [], [{ record_id: 2, active: null, value: "0" }])).toEqual([2]);
    expect(frozen([], [[2, "0"]], on(null))).toEqual([2]);
    // The toggle was used since, or nothing was typed, or it was typed on.
    expect(frozen(on("1"), [[2, "0"]])).toEqual([]);
    expect(frozen(on("0"))).toEqual([]);
    expect(frozen(on(null), [[2, "1"]])).toEqual([]);
    expect(frozen([{ record_id: 2, active: false, value: "0" }], [[2, "0"]])).toEqual([]);
    // An author's own on/off list never had a field, and a number has no toggle key.
    expect(frozen(on("0"), [[2, "0"]], [], { ...flag, switch_source: "list" })).toEqual([]);
    expect(frozen(on("0"), [[2, "0"]], [], { ...flag, switch_on_value: null, switch_source: null })).toEqual([]);
    // What its read-only list does not declare is never written.
    const listed = { ...flag, switch_source: "link", kind: "dropdown", dropdown_read_only: true, dropdown_values: [["0", "Off"], ["1", "On"]] };
    expect(frozen(on("7"), [[2, "7"]], [], listed)).toEqual([]);
    expect(frozen(on("0"), [[2, "0"]], [], listed)).toEqual([2]);
  });

  it("compares what was typed with what Cheat Engine read back as numbers", () => {
    const flag = {
      ...base, id: 2, path: ["God mode"], structure: ["God mode"],
      switch_on_value: "1", switch_off_value: "0", switch_source: "code" as const,
    };
    const frozen = (value: string, typed: string, control: any = flag) => [...switchesFrozenAsTyped(
      [control], [], [{ record_id: 2, active: true, value }], new Map([[2, typed]]))];
    // A record shown as hexadecimal answers with eight digits, a Float with a point.
    expect(frozen("00000000", "0")).toEqual([2]);
    expect(frozen("0.0", "0")).toEqual([2]);
    expect(frozen("0", "00")).toEqual([2]);
    // The on key in any padding is a toggle used since, and typed on is on.
    expect(frozen("00000001", "0")).toEqual([]);
    expect(frozen("00000001", "01")).toEqual([]);
    const inverted = { ...flag, switch_on_value: "0", switch_off_value: "1" };
    expect(frozen("00000001", "1", inverted)).toEqual([2]);
    expect(frozen("00000000", "1", inverted)).toEqual([]);
    expect(frozen("00000000", "0.0", inverted)).toEqual([]);
    // Off typed and off toggled say the same thing however it was typed.
    expect([...switchesStillTyped([flag], new Map([[2, "0.0"]]), [{ record_id: 2, active: false, value: null }])]).toEqual([2]);
  });

  describe("a flag the table lists at more than one record", () => {
    const script = { ...base, id: 1, path: ["Enable"], structure: ["Enable"], kind: "script" as const, has_assembler_script: true };
    const at = (id: number, storage: [string, number, number] | null, more: object = {}) => ({
      ...base, id, path: ["Enable", `Flag ${id}`], structure: ["Enable", `${id}`], storage,
      switch_on_value: "1", switch_off_value: "0", switch_source: "code" as const, declared_default: "1",
      switch_off_is_safe: true, owner_script_id: 1, ...more,
    });
    const ids = (items: { control: { id: number | null } }[]) => items.map(({ control }) => control.id);
    const names = (items: { id: number | null }[]) => items.map((control) => control.id);

    it.each([["chosen first", [2, 3]], ["chosen last", [3, 2]]])("is not switched off at another of them, %s", (_name, order) => {
      const controls = [script, ...order.map((id) => at(id, ["bflag", 0, 31]))];
      expect(ids(switchesToHoldOff([script], controls, new Set([2])))).toEqual([]);
      // Nor where it is on already and this press did not name it.
      expect(ids(switchesToHoldOff([script], controls, new Set(), new Map([[2, true]])))).toEqual([]);
      expect(names(switchesLeftOn([script], controls, new Set([2])))).toEqual([]);
    });

    it("is written off once where nobody asked for it", () => {
      const controls = [script, at(2, ["bflag", 0, 31]), at(3, ["bflag", 0, 31])];
      expect(ids(switchesToHoldOff([script], controls, new Set()))).toEqual([2]);
      // And is not reported as left on at the record that cannot write it.
      const unsafe = [script, at(2, ["bflag", 0, 31], { switch_off_is_safe: false }), at(3, ["bflag", 0, 31])];
      expect(ids(switchesToHoldOff([script], unsafe, new Set()))).toEqual([3]);
      expect(names(switchesLeftOn([script], unsafe, new Set()))).toEqual([]);
      // A byte of it written off leaves the rest of it as it was.
      const part = [script, at(2, ["bflag", 0, 31], { switch_off_is_safe: false }), at(3, ["bflag", 0, 7])];
      expect(names(switchesLeftOn([script], part, new Set()))).toEqual([2]);
    });

    it("stays two flags where the two are different bits or another symbol", () => {
      const bits = [script, at(2, ["bflag", 0, 0]), at(3, ["bflag", 1, 1]), at(4, ["bother", 0, 0]), at(5, null)];
      expect(ids(switchesToHoldOff([script], bits, new Set([2])))).toEqual([3, 4, 5]);
      // A number over both of them is the same memory as either.
      expect(ids(switchesToHoldOff([script], [...bits, at(6, ["bflag", 0, 31])], new Set([2])))).toEqual([3, 4, 5]);
    });

    it("is held by another of them only while that one is on", () => {
      const [first, second, apart, bare] = [at(2, ["bflag", 0, 31]), at(3, ["bflag", 0, 31]), at(4, ["bflag", 32, 63]), at(5, null)];
      const controls = [script, first, second, apart, bare];
      expect(heldByAnother(first, controls, new Map([[3, true]]))).toBe(true);
      expect(heldByAnother(first, controls, new Map([[3, false], [4, true], [5, true]]))).toBe(false);
      expect(heldByAnother(first, controls, new Map([[2, true], [3, null]]))).toBe(false);
      expect(heldByAnother(bare, controls, new Map([[2, true], [3, true]]))).toBe(false);
    });

    it("gives nothing saved to one of them while another is on", () => {
      const controls = [script, at(2, ["bflag", 0, 31]), at(3, ["bflag", 0, 31])];
      const after = new Map<number, boolean | null>([[1, true], [2, true], [3, false]]);
      expect(settingsForStartedScripts([script], controls, after, new Map([[3, "0"]]), new Set([2]), new Set([3]))).toEqual([]);
      const apart = [script, at(2, ["bflag", 0, 0]), at(3, ["bflag", 1, 1])];
      expect(settingsForStartedScripts([script], apart, after, new Map([[3, "0"]]), new Set([2]), new Set([3]))
        .map(({ control }) => control.id)).toEqual([3]);
    });
  });

  describe("a cheat the table files outside the script that allocates it", () => {
    const script = (id: number, ...structure: string[]) => ({
      ...base, id, path: structure, structure, kind: "script" as const, has_assembler_script: true, owner_script_id: null,
    });
    const flag = (id: number, owner: number | null, ...structure: string[]) => ({
      ...base, id, path: structure, structure, switch_on_value: "1", switch_off_value: "0", owner_script_id: owner,
    });
    const controls = [script(1, "Setup"), script(2, "Setup", "Allocate"), script(3, "Display"), flag(4, 2, "Display", "God mode")];
    const state = (...on: number[]) => new Map<number, boolean | null>([1, 2, 3, 4].map((id) => [id, on.includes(id)]));
    const needs = (listed: typeof controls, on: Map<number, boolean | null>) =>
      inactiveAncestorControls(listed.at(-1)!, listed, on).map((control) => control.id);

    it("needs that script, what that one needs, and the scripts around itself", () => {
      expect(needs(controls, state())).toEqual([3, 1, 2]);
      expect(needs(controls, state(1, 2))).toEqual([3]);
      expect(needs(controls, state(3))).toEqual([1, 2]);
      expect(needs(controls, state(1, 2, 3))).toEqual([]);
      // Attributed to no script, it needs only the ones around it.
      expect(needs([...controls.slice(0, 3), flag(4, null, "Display", "God mode")], state())).toEqual([3]);
      // Its own enclosing script is not named twice.
      expect(needs([...controls.slice(0, 3), flag(4, 3, "Display", "God mode")], state())).toEqual([3]);
    });

    it("goes off ahead of that script and keeps it in use while it is on", () => {
      expect(scriptToGoOffBefore(controls[3], controls)).toEqual({ before: 2 });
      expect(scriptToGoOffBefore(flag(4, 3, "Display", "God mode"), controls)).toEqual({});
      expect(scriptToGoOffBefore(controls[1], controls)).toEqual({});
      // Switched off with its script, or with the script around that one.
      const on = state(1, 2, 3, 4);
      expect(activeCheatsUnder(controls[1], controls, on).map(({ control }) => control.id)).toEqual([4]);
      expect(activeCheatsUnder(controls[0], controls, on).map(({ control }) => control.id)).toEqual([2, 4]);
      // Switched off by itself, it leaves nothing running that was started for it.
      const released = (change: { chosen?: number[]; off: number[] }, after: Map<number, boolean | null>, listed = controls) =>
        unusedActiveScripts(listed, after, { chosen: new Set(change.chosen ?? []), switchedOff: new Set(change.off) });
      expect(released({ off: [4] }, state(1, 2, 3))).toEqual([2, 1, 3]);
      expect(released({ off: [4], chosen: [2] }, state(1, 2, 3))).toEqual([3]);
      // Another cheat of that script's, filed elsewhere and on, still needs it.
      const two = [...controls, flag(5, 2, "Other")];
      expect(released({ off: [4] }, new Map([...state(1, 2, 3), [5, true]]), two)).toEqual([3]);
    });

    it("takes a typed number once every one of those scripts runs, whichever starts last", () => {
      const amount = { ...flag(4, 2, "Display", "Amount"), switch_on_value: null, switch_off_value: null };
      const listed = [...controls.slice(0, 3), amount];
      expect(scriptsBehind(amount, listed)).toEqual([3, 1, 2]);
      const given = (started: number[], ...on: number[]) => settingsForStartedScripts(
        listed.filter((control) => started.includes(control.id)), listed, state(...on), new Map([[4, "50"]]), new Set());
      // Under one of the two alone it stands at nothing, or at what was left there.
      expect(given([3], 3)).toEqual([]);
      expect(given([1, 2], 1, 2)).toEqual([]);
      expect(readByRunningScripts(amount, listed, state(3))).toBe(false);
      expect(readByRunningScripts(amount, listed, state(1, 2, 3))).toBe(true);
      expect(given([3], 1, 2, 3)).toEqual([{ control: amount, value: "50", running: [1, 2] }]);
      expect(given([2], 1, 2, 3)).toEqual([{ control: amount, value: "50", running: [3, 1] }]);
      expect(given([1, 2, 3], 1, 2, 3)).toEqual([{ control: amount, value: "50", running: [] }]);
      // A script that already ran before the press is no new start of anything.
      expect(given([], 1, 2, 3)).toEqual([]);
      // Filed at the top, no script encloses it: a cheat of its own.
      const top = { ...amount, structure: ["Amount"], path: ["Amount"] };
      expect(readByRunningScripts(top, [...controls.slice(0, 3), top], state(1, 2, 3))).toBe(false);
      // Its script cannot be reached by ID, so it is never known to run.
      expect(readByRunningScripts(amount, listed.filter((control) => control.id !== 2), state(1, 2, 3).set(2, null))).toBe(false);
    });

    it("is offered without that script where two records answer to the script's ID", () => {
      // Remembered on before the script was read as its owner, it has to stay
      // a row that can be switched off.
      const safe = (ambiguous: number[]) => safeActionableControls(inspection(controls, ambiguous));
      expect(safe([]).map((control) => control.id)).toEqual([1, 2, 3, 4]);
      expect(safe([2]).map((control) => control.id)).toEqual([1, 3, 4]);
      expect(inactiveAncestorControls(controls[3], safe([2]), state()).map((control) => control.id)).toEqual([3]);
    });
  });

  it("gives a started script the one value of a list only until its toggle is used", () => {
    const script = { ...base, id: 1, path: ["Enable"], structure: ["Enable"], kind: "script" as const, has_assembler_script: true };
    const only = {
      ...base, id: 2, path: ["Enable", "Mode"], structure: ["Enable", "Mode"], kind: "dropdown" as const,
      dropdown_values: [["3", "Hardcore"]] as [string, string][], dropdown_read_only: true,
    };
    const saved = new Map([[2, "3"]]);
    const after = new Map<number, boolean | null>([[1, true], [2, false]]);
    const given = (remembered: any[]) => settingsForStartedScripts(
      [script], [script, only], after, saved, new Set(), switchesStillTyped([script, only], saved, remembered));
    expect(given([])).toEqual([{ control: only, value: "3", running: [] }]);
    expect(given([{ record_id: 2, active: false, value: "3" }])).toEqual([]);
    expect(given([{ record_id: 2, active: true, value: "3" }])).toEqual([]);
  });

  it("writes the key the author gave each side, whatever its number", () => {
    const reversed = {
      ...base, path: ["Immortal"], structure: ["Immortal"], kind: "dropdown" as const,
      dropdown_values: [["1040", "Yes"], ["2400", "No"]] as [string, string][],
      switch_on_value: "1040",
    };
    expect(switchValueFor(reversed, true)).toBe("1040");
    expect(switchValueFor(reversed, false)).toBe("2400");
  });

  it("keeps the list for anything the backend did not call a switch", () => {
    const choice = {
      ...base, path: ["Body"], structure: ["Body"], kind: "dropdown" as const,
      dropdown_values: [["0", "Male"], ["1", "Female"]] as [string, string][],
      switch_on_value: null,
    };
    expect(controlIsSwitch(choice)).toBe(false);
    expect(controlNeedsValueInput(choice)).toBe(true);
    // A backend that predates the field sends none at all, and reading that as
    // a switch would take the list away from every two-entry record.
    const { switch_on_value: _unused, ...older } = choice;
    expect(controlIsSwitch(older as typeof choice)).toBe(false);
  });

  it("names the switches a script would turn on by itself, and nothing else", () => {
    const script = { ...base, id: 10, path: ["Enable"], structure: ["Enable"], kind: "script" as const, has_assembler_script: true };
    const flag = (id: number, name: string) => ({
      ...base, id, path: ["Enable", name], structure: ["Enable", name], kind: "dropdown" as const,
      dropdown_values: [["0", "Off"], ["1", "On"]] as [string, string][], switch_on_value: "1",
      declared_default: "1", switch_off_is_safe: true,
    });
    const chosen = flag(11, "God mode");
    const unasked = flag(12, "One hit kill");
    const multiplier = { ...base, id: 13, path: ["Enable", "Damage"], structure: ["Enable", "Damage"], kind: "value" as const };
    const elsewhere = flag(14, "Other");
    const held = switchesToHoldOff([script], [script, chosen, unasked, multiplier, { ...elsewhere, path: ["Other", "Other"], structure: ["Other", "Other"] }], new Set([11]));
    // The one the user asked for is left alone, a value record keeps its own
    // number, and a switch under a different script is not this script's doing.
    expect(held.map((item) => [item.control.id, item.value])).toEqual([[12, "0"]]);
    // A flag the script leaves off, and one whose declaration could not be
    // read, are both the table behaving as it always did: nothing to hold off.
    const leftOff = { ...unasked, id: 15, declared_default: "0" };
    const unreadable = { ...unasked, id: 16, declared_default: null };
    expect(switchesToHoldOff([script], [script, leftOff, unreadable], new Set())).toEqual([]);
    // A script with nothing under it asks for nothing.
    expect(switchesToHoldOff([{ ...base, id: 20, path: ["Alone"], structure: ["Alone"], kind: "script" as const }], [script, chosen], new Set())).toEqual([]);
    // A value with the script's flags filed under it starts nothing, so it
    // holds nothing off and leaves nothing on, whatever sits inside it.
    const player = { ...base, id: 30, path: ["Enable", "Player"], structure: ["Enable", "Player"], kind: "value" as const };
    const nestedFlag = { ...flag(31, "Shield"), path: ["Enable", "Player", "Shield"], structure: ["Enable", "Player", "Shield"] };
    expect(switchesToHoldOff([player], [script, player, nestedFlag], new Set([30]))).toEqual([]);
    expect(switchesLeftOn([player], [script, player, { ...nestedFlag, switch_off_is_safe: false }], new Set([30]))).toEqual([]);
    // Inside an inner script this press leaves off, the record is never
    // created, so writing it would wait for nothing; written once that runs.
    const inner = { ...base, id: 50, path: ["Enable", "Inner"], structure: ["Enable", "Inner"], kind: "script" as const, has_assembler_script: true };
    const deep = { ...flag(51, "Deep"), path: ["Enable", "Inner", "Deep"], structure: ["Enable", "Inner", "Deep"] };
    expect(switchesToHoldOff([script], [script, inner, deep], new Set(), new Map([[10, true], [50, false]]))).toEqual([]);
    expect(switchesToHoldOff([script], [script, inner, deep], new Set(), new Map([[10, true], [50, true]])).map((item) => item.control.id)).toEqual([51]);
    // And named as left on where it is not written, since its script's on
    // value is what the game reads; not named once it is written.
    expect(switchesLeftOn([script], [script, inner, deep], new Set(), new Map([[10, true], [50, false]])).map((control) => control.id)).toEqual([51]);
    expect(switchesLeftOn([script], [script, inner, deep], new Set(), new Map([[10, true], [50, true]]))).toEqual([]);
  });

  it("holds a flag off by the script that allocates it, wherever the table files it", () => {
    // The inspector's attribution, the one Auto-load uses: script 40 allocates
    // both flags, one filed beside it and one inside an unrelated script 41.
    const scriptA = { ...base, id: 40, path: ["A"], structure: ["A"], kind: "script" as const, has_assembler_script: true };
    const scriptB = { ...base, id: 41, path: ["B"], structure: ["B"], kind: "script" as const, has_assembler_script: true };
    const owned = (id: number, structure: string[], safe = true) => ({
      ...base, id, path: structure, structure, kind: "dropdown" as const,
      dropdown_values: [["0", "Off"], ["1", "On"]] as [string, string][], switch_on_value: "1",
      declared_default: "1", switch_off_is_safe: safe, owner_script_id: 40,
    });
    const beside = owned(42, ["Flag"]);
    const insideB = owned(43, ["B", "Flag"]);
    const controls = [scriptA, scriptB, beside, insideB];
    const running = (a: boolean, b: boolean) => new Map([[40, a], [41, b]]);
    // A alone: the flag beside it is held off once A has run; the one inside B
    // has no record while B is off, so it is named as left on, not written.
    expect(switchesToHoldOff([scriptA], controls, new Set(), running(true, false))
      .map((item) => [item.control.id, item.value, item.script, item.after])).toEqual([[42, "0", 40, [40]]]);
    expect(switchesLeftOn([scriptA], controls, new Set(), running(true, false)).map((control) => control.id)).toEqual([43]);
    // B alone brings neither: B allocates nothing, and A has not run.
    expect(switchesToHoldOff([scriptB], controls, new Set(), running(false, true))).toEqual([]);
    expect(switchesLeftOn([scriptB], controls, new Set(), running(false, true))).toEqual([]);
    // Both: each held off after A, the one inside B also after B, which is around it.
    expect(switchesToHoldOff([scriptA, scriptB], controls, new Set(), running(true, true))
      .map((item) => [item.control.id, item.after])).toEqual([[42, [40]], [43, [40, 41]]]);
    // Not proven safe: named, never written. Attributed to no script and
    // inside none: nobody's to hold off.
    const unsafe = owned(44, ["Unsafe"], false);
    expect(switchesToHoldOff([scriptA], [scriptA, unsafe], new Set(), running(true, false))).toEqual([]);
    expect(switchesLeftOn([scriptA], [scriptA, unsafe], new Set(), running(true, false)).map((control) => control.id)).toEqual([44]);
    expect(switchesToHoldOff([scriptA], [scriptA, { ...beside, owner_script_id: null }], new Set())).toEqual([]);
    // A flag inside its own declaring script waits for it as well.
    const own = { ...owned(46, ["A", "Own"]) };
    expect(switchesToHoldOff([scriptA], [scriptA, own], new Set(), running(true, false))
      .map((item) => [item.control.id, item.after])).toEqual([[46, [40]]]);
  });

  it("says what Disable all switched off apart from what it put back", () => {
    expect(disableAllSummary(0, 0)).toBe("No cheat was active; Cheat Engine is still running.");
    expect(disableAllSummary(3, 0)).toBe("Switched off 3 cheats; Cheat Engine is still running.");
    expect(disableAllSummary(3, 1)).toBe("Switched off 3 cheats and put 1 cheat that was already off back to off; Cheat Engine is still running.");
    expect(disableAllSummary(0, 2)).toBe("Put 2 cheats that were already off back to off; Cheat Engine is still running.");
  });

  it("finds the records gone with a script that is off, and only those", () => {
    const script = { ...base, id: 10, path: ["Enable"], structure: ["Enable"], kind: "script" as const, has_assembler_script: true };
    const child = { ...base, id: 11, path: ["Enable", "Health"], structure: ["Enable", "Health"], kind: "value" as const };
    const holder = { ...base, id: 20, path: ["Player"], structure: ["Player"], kind: "value" as const };
    const underValue = { ...base, id: 21, path: ["Player", "Ammo"], structure: ["Player", "Ammo"], kind: "value" as const };
    const topLevel = { ...base, id: 30, path: ["Gold"], structure: ["Gold"], kind: "value" as const };
    const controls = [script, child, holder, underValue, topLevel];
    const missing = [{ record_id: 11 }, { record_id: 21 }, { record_id: 30 }];
    const stopped = [
      { record_id: 10, active: false, value: null },
      { record_id: 20, active: false, value: "1" },
    ];
    // Under a script that answered off: gone with it. Under a value, or under
    // nothing: missing for a reason that says nothing about the user's choice.
    expect([...absentUnderStoppedScripts(controls, stopped, missing)]).toEqual([11]);
    // A script that is on, or did not answer, proves nothing either.
    expect([...absentUnderStoppedScripts(controls, [{ record_id: 10, active: true, value: null }], missing)]).toEqual([]);
    expect([...absentUnderStoppedScripts(controls, [], missing)]).toEqual([]);
  });

  it("leaves on a cheat whose own code was not read as surviving being switched off", () => {
    // A table's hook can turn a pointer into an offset, test its own flag and,
    // on the branch taken when the flag is off, hand the game back the offset:
    // the game reads it as an address and dies, minutes later, with nothing to
    // say a cheat table was involved. So the write only happens where the
    // backend read that code and found it survives, and what stays on is named
    // rather than counted.
    const script = { ...base, id: 10, path: ["Enable"], structure: ["Enable"], kind: "script" as const, has_assembler_script: true };
    const flag = (id: number, name: string, safe: boolean) => ({
      ...base, id, path: ["Enable", name], structure: ["Enable", name], kind: "dropdown" as const,
      dropdown_values: [["0", "Off"], ["1", "On"]] as [string, string][], switch_on_value: "1",
      declared_default: "1", switch_off_is_safe: safe,
    });
    const safe = flag(11, "One hit kill", true);
    const unsafe = flag(12, "Vitals drain", false);
    // A backend that does not answer the question at all holds nothing off.
    const { switch_off_is_safe: _unused, ...unanswered } = flag(13, "Ability cooldown", true);
    const controls = [script, safe, unsafe, unanswered as typeof safe];

    const held = switchesToHoldOff([script], controls, new Set());
    expect(held.map((item) => item.control.id)).toEqual([11]);

    const left = switchesLeftOn([script], controls, new Set());
    expect(left.map((control) => control.id)).toEqual([12, 13]);
    const said = leftOnSentence(left);
    expect(said).toContain("Vitals drain");
    expect(said).toContain("Ability cooldown");
    expect(said).toContain("2 more cheats from this table are on");
    // And where everything could be held off, there is nothing to say.
    expect(leftOnSentence(switchesLeftOn([script], [script, safe], new Set()))).toBeNull();
  });

  it("counts what a table switches on by itself, and says nothing when it does not", () => {
    const flag = (id: number, declared: string | null) => ({
      ...base, id, path: ["Enable", `Flag ${id}`], structure: ["Enable", `Flag ${id}`], kind: "dropdown" as const,
      dropdown_values: [["0", "Off"], ["1", "On"]] as [string, string][],
      switch_on_value: "1", declared_default: declared,
    });
    const inspection = (controls: unknown[], ambiguous: number[] = []) =>
      ({ controls, ambiguous_record_ids: ambiguous } as any);
    expect(scriptDefaultsOn(inspection([flag(1, "1"), flag(2, "1"), flag(3, "0")])))
      .toEqual({ on: 2, switches: 3, unsafe: 2 });
    expect(scriptDefaultsOn(inspection([{ ...flag(1, "1"), switch_off_is_safe: true }, flag(2, "1")])))
      .toEqual({ on: 2, switches: 2, unsafe: 1 });
    // A table that switches nothing on by itself has no finding to report, and
    // neither has one whose declarations could not be read at all.
    expect(scriptDefaultsOn(inspection([flag(1, "0"), flag(2, null)]))).toBe(null);
    expect(scriptDefaultsOn(inspection([{ ...base, id: 9, path: ["Health"], structure: ["Health"] }]))).toBe(null);
    expect(scriptDefaultsOn(null)).toBe(null);
    // A record the picker will not draw is not counted on the screen that
    // promises how many the picker holds.
    expect(scriptDefaultsOn(inspection([flag(1, "1"), flag(2, "1")], [2])))
      .toEqual({ on: 1, switches: 1, unsafe: 1 });
  });

  it("refuses a start, and says so on Home, only where the backend holds the game", () => {
    expect(dirtyRunRefusal(null)).toBeNull();
    expect(dirtyRunRefusal({ dirty: null, autoload_held: true })).toBeNull();
    expect(dirtyRunNotice({ dirty: null, autoload_held: true })).toBeNull();
    expect(dirtyRunRefusal({ dirty: { since: 1, unsettled: 1 }, autoload_held: false }))
      .toContain("One cheat from the last table could not be switched off");
    expect(dirtyRunRefusal({ dirty: { since: 1, unsettled: 2 }, autoload_held: false })).toContain("2 cheats");
    expect(dirtyRunRefusal({ dirty: { since: 1, unsettled: 0 }, autoload_held: false }))
      .toContain("could not confirm the cheats from the last table were switched off");
    const notice = dirtyRunNotice({ dirty: { since: 1, unsettled: 0 }, autoload_held: false });
    expect(notice).toContain("no table is started in it until it has been restarted");
    expect(notice).toContain("Clear this only if you already have");
    // A record that could not be read refuses every start, and says so on Home.
    const unreadable = { dirty: null, autoload_held: false, unreadable: true, error: "the record of which games have to be restarted could not be read (bad json)" };
    expect(dirtyRunRefusal(unreadable)).toContain("CE Decky starts no table while the record");
    expect(dirtyRunNotice(unreadable)).toContain("Clear starts that record over");
    // One that could not be saved refuses nothing by itself: the hold is still
    // in force in the backend, and Home only warns that a reload would forget it.
    const unsaved = { dirty: null, autoload_held: false, unreadable: false, error: "the record could not be saved" };
    expect(dirtyRunRefusal(unsaved)).toBeNull();
    expect(dirtyRunNotice(unsaved)).toBe("Take care: the record could not be saved.");
  });

  it("promises only the chosen cheats where every default can be held off", () => {
    const said = (on: number, unsafe: number) => scriptDefaultsSentence({ on, switches: 24, unsafe });
    expect(said(22, 0)).toBe(
      "Of this table's 24 on/off cheats, 22 are switched on by the table itself. CE Decky turns on only the ones you choose.",
    );
    // A default CE Decky will not write off is left running, so the promise
    // would be false the moment its script starts.
    expect(said(22, 5)).not.toContain("only the ones you choose");
    expect(said(22, 5)).toContain("5 of them stay on whenever another cheat from the same script is on");
    expect(said(22, 5)).toContain("The rest are off unless you choose them.");
    expect(said(22, 1)).toContain("1 of them stays on");
    expect(said(22, 1)).toContain("switching it off");
    expect(said(2, 2)).toContain("They stay on");
    expect(said(2, 2)).not.toContain("The rest");
    expect(said(1, 1)).toContain("It stays on");
    expect(scriptDefaultsSentence(null)).toBeNull();
  });

  it("keeps one page inside the 800p Game Mode viewport", () => {
    expect(CONTROL_PAGE_SIZE).toBeLessThanOrEqual(6);
  });
});


describe("choosing from a value list a real table declares", () => {
  // One table on the development device declares 6508 items in each of three
  // pickers. The parser ceiling was raised to 16384 so those tables read at
  // all, and handing the whole list to one Decky dropdown then made them
  // unusable: a controller walks it one item at a time, and a read-only
  // dropdown is the one control that cannot be typed into instead.
  const items: [string, string][] = Array.from(
    { length: 6508 },
    (_, index) => [String(index + 1), `Item ${index + 1}`],
  );

  it("hands a dropdown a bounded number of options however long the list is", () => {
    const choices = matchingDropdownValues(items, "", null);
    expect(choices.options.length).toBeLessThanOrEqual(DROPDOWN_VALUE_LIMIT);
    expect(choices.shown).toBe(choices.options.length);
    expect(choices.total).toBe(6508);
    expect(choices.matched).toBe(6508);
    expect(items.length).toBeGreaterThan(DROPDOWN_SEARCH_THRESHOLD);
  });

  it("reaches a value deep in the list by typing instead of by scrolling to it", () => {
    const choices = matchingDropdownValues(items, "4211", null);
    expect(choices.options).toEqual([["4211", "Item 4211"]]);
    expect(choices.matched).toBe(1);
    // The number is what a table's own list gives a user to search on, and the
    // label carries it here; both are matched so either works.
    expect(matchingDropdownValues(items, "Item 6508", null).options).toEqual([["6508", "Item 6508"]]);
  });

  it("keeps the chosen value on offer even when the query does not match it", () => {
    // Otherwise the dropdown shows a selection it does not hold, and moving
    // through it would silently write the first option instead.
    const choices = matchingDropdownValues(items, "Item 12", "4211");
    expect(choices.options[0]).toEqual(["4211", "Item 4211"]);
    expect(choices.options.length).toBeLessThanOrEqual(DROPDOWN_VALUE_LIMIT);
    expect(choices.selectionKept).toBe(true);
  });

  it("counts the matches it is showing apart from the selection it kept", () => {
    // The kept selection takes a slot rather than an extra one, so it costs a
    // matching value. Counting the two together said "showing all 24 matching"
    // on a list that was showing 23 of them, and it is a list whose end the
    // user cannot see for themselves.
    const exactly = Array.from({ length: 24 }, (_, index) => [`m${index}`, `Match ${index}`] as [string, string]);
    const withSelection = [...exactly, ["other", "Something else"] as [string, string]];

    const atTheLimit = matchingDropdownValues(withSelection, "Match", "other", 24);
    expect(atTheLimit.options).toHaveLength(24);
    expect(atTheLimit.options[0]).toEqual(["other", "Something else"]);
    expect(atTheLimit.shown).toBe(23);
    expect(atTheLimit.matched).toBe(24);
    expect(describeValueChoices(atTheLimit)).toContain("Showing 23 of 24 matching");

    // Past the limit the same holds, and the description says so.
    const past = matchingDropdownValues(
      [...Array.from({ length: 40 }, (_, index) => [`m${index}`, `Match ${index}`] as [string, string]),
        ["other", "Something else"] as [string, string]],
      "Match", "other", 24,
    );
    expect(past.options).toHaveLength(24);
    expect(past.shown).toBe(23);
    expect(past.matched).toBe(40);
    expect(describeValueChoices(past)).toContain("Showing 23 of 40 matching");

    // And a selection that is itself a match takes nothing from the count.
    const matching = matchingDropdownValues(withSelection, "Match", "m3", 24);
    expect(matching.selectionKept).toBe(false);
    expect(matching.shown).toBe(24);
    expect(describeValueChoices(matching)).toContain("Showing all 24 matching");
  });

  it("says the kept value is kept when nothing matches at all", () => {
    // "Nothing matches" beside a value still on screen reads as a broken
    // filter. The value is there because it is what this record is set to.
    const choices = matchingDropdownValues(items, "nothing here", "4211");
    expect(choices.options).toEqual([["4211", "Item 4211"]]);
    expect(choices.shown).toBe(0);
    expect(choices.matched).toBe(0);
    expect(choices.selectionKept).toBe(true);
    expect(describeValueChoices(choices)).toBe(
      "Nothing matches. This record declares 6508 values. The value this record is set to is kept at the top.",
    );
  });

  it("offers only values the table itself declares", () => {
    const choices = matchingDropdownValues(items, "42", "not-in-the-table");
    const declared = new Set(items.map(([value]) => value));
    expect(choices.options.every(([value]) => declared.has(value))).toBe(true);
  });

  it("says nothing matches rather than offering an unrelated value", () => {
    const choices = matchingDropdownValues(items, "nothing here", null);
    expect(choices.options).toEqual([]);
    expect(choices.shown).toBe(0);
    expect(choices.matched).toBe(0);
    expect(choices.total).toBe(6508);
    expect(choices.selectionKept).toBe(false);
    expect(describeValueChoices(choices)).toBe("Nothing matches. This record declares 6508 values.");
  });
});


describe("pinned controls on the panel", () => {
  const control = (id: number, leaf: string) => ({
    id, description: leaf, path: ["Enable 1.0", leaf], structure: ["Enable 1.0", leaf], variable_type: "4 Bytes", kind: "value" as const,
    group_header: false, has_assembler_script: false, dropdown_values: [] as [string, string][], dropdown_read_only: false,
  });
  const controls = [control(7, "Health"), control(8, "Ammo"), control(9, "Money")];

  it("promotes pinned controls in table order with their confirmed live state", () => {
    const rows = pinnedCheatRows(controls, [9, 7], [
      { generation: 1, record_id: 7, ok: true, active: true, value: "100", error: null },
      { generation: 1, record_id: 9, ok: true, active: false, value: null, error: null },
    ]);
    expect(rows.map((row) => row.recordId)).toEqual([7, 9]);
    expect(rows[0]).toEqual({ recordId: 7, label: "Health", summary: "Enable 1.0 \u00b7 = 100", active: true });
    expect(rows[1].summary).toBe("Enable 1.0");
  });

  it("never renders a guessed state for an unqueried or failed record", () => {
    expect(pinnedCheatRows(controls, [7], [])).toEqual([]);
    expect(pinnedCheatRows(controls, [7], [
      { generation: 1, record_id: 7, ok: false, active: null, value: null, error: "MemoryRecord missing" },
    ])).toEqual([]);
    expect(pinnedCheatRows(controls, [], [
      { generation: 1, record_id: 7, ok: true, active: true, value: null, error: null },
    ])).toEqual([]);
  });

  it("says on the row when a pinned cheat is one its own code may not switch off", () => {
    // This row writes the flag's off key the moment it is pressed, and the
    // picker's warning about it is two screens away.
    const flag = {
      ...control(11, "Vitals drain"),
      kind: "dropdown" as const,
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]] as [string, string][],
      dropdown_read_only: true,
      switch_on_value: "1",
      declared_default: "1",
      switch_off_is_safe: false,
    };
    const safe = { ...flag, id: 12, description: "Damage", path: ["Enable 1.0", "Damage"], structure: ["Enable 1.0", "Damage"], switch_off_is_safe: true };
    const rows = pinnedCheatRows([flag, safe], [11, 12], [
      { generation: 1, record_id: 11, ok: true, active: true, value: "1", error: null },
      { generation: 1, record_id: 12, ok: true, active: true, value: "1", error: null },
    ]);

    expect(rows[0].summary).toBe("Enable 1.0 \u00b7 not safe to switch off");
    expect(rows[1].summary).toBe("Enable 1.0");
  });

  it("bounds the panel to one page of pinned rows", () => {
    const many = Array.from({ length: 20 }, (_, index) => control(100 + index, `Cheat ${index}`));
    const results = many.map((item) => ({ generation: 1, record_id: item.id, ok: true, active: false, value: null, error: null }));
    expect(pinnedCheatRows(many, many.map((item) => item.id), results)).toHaveLength(CONTROL_PAGE_SIZE);
  });
});


describe("value input a cheat cannot work without", () => {
  const base = {
    id: 7, description: "Damage", path: ["Damage"], structure: ["Damage"], variable_type: "Float", kind: "value" as const,
    group_header: false, has_assembler_script: false, dropdown_values: [] as [string, string][],
    dropdown_read_only: false,
  };

  it("marks every control whose effect depends on a written value", () => {
    expect(controlNeedsValueInput(base)).toBe(true);
    expect(controlNeedsValueInput({ ...base, kind: "script" })).toBe(false);
    expect(controlNeedsValueInput({ ...base, kind: "dropdown" })).toBe(true);
    // A read-only dropdown still needs a choice when it declares one.
    expect(controlNeedsValueInput({
      ...base, kind: "dropdown", dropdown_read_only: true, dropdown_values: [["1", "One"]],
    })).toBe(true);
    // A read-only dropdown declaring nothing cannot be given a value at all.
    expect(controlNeedsValueInput({ ...base, kind: "dropdown", dropdown_read_only: true })).toBe(false);
  });

  it("treats Cheat Engine's unreadable placeholder as no value", () => {
    expect(displayableControlValue("??")).toBe(null);
    expect(displayableControlValue("  ")).toBe(null);
    expect(displayableControlValue(null)).toBe(null);
    expect(displayableControlValue(undefined)).toBe(null);
    expect(displayableControlValue(" 100 ")).toBe("100");
    expect(displayableControlValue("0")).toBe("0");
  });

  it("keeps the placeholder out of a pinned row summary", () => {
    const rows = pinnedCheatRows([base], [7], [
      { generation: 1, record_id: 7, ok: true, active: true, value: "??", error: null },
    ]);
    expect(rows[0].summary).toBe("");
  });

  it("falls back through every stored choice the switch would send", () => {
    // The row, the refusal on the panel and the command that switches this on
    // read one resolution. A row showing nothing where the press would have
    // sent something, or the other way round, is a switch that does not mean
    // what the row above it says.
    const unread = [{ generation: 1, record_id: 7, ok: true, active: false, value: "??", error: null }];
    expect(pinnedCheatRows([base], [7], unread, [{ record_id: 7, active: true, value: "100" }])[0].summary)
      .toBe("= 100");
    expect(pinnedCheatRows([base], [7], unread, [], [{ record_id: 7, value: "250" }])[0].summary)
      .toBe("= 250");
    // Keep configuration visible and label the different current memory value separately.
    const live = [{ generation: 1, record_id: 7, ok: true, active: false, value: "40", error: null }];
    expect(pinnedCheatRows([base], [7], live, [{ record_id: 7, active: true, value: "100" }], [{ record_id: 7, value: "250" }])[0].summary)
      .toBe("= 250 · Current: 40");
  });

  it("resolves one value for the row, the refusal and the write", () => {
    // Arguments are live, remembered, configured; the order they are read in
    // is configured, live, remembered. What was typed last is newer than what
    // was last read back, which is what a cheat its script has not created yet
    // had shown on its pinned row and written from it.
    expect(pinnedControlValue("40", "100", "250")).toBe("250");
    expect(pinnedControlValue("??", "100", "250")).toBe("250");
    expect(pinnedControlValue(null, "100", "200")).toBe("200");
    expect(pinnedControlValue(null, "100", null)).toBe("100");
    expect(pinnedControlValue(null, "100", " ")).toBe("100");
    expect(pinnedControlValue(null, " ", "250")).toBe("250");
    expect(pinnedControlValue(undefined, undefined, undefined)).toBe(null);

    // Which of the three, not what it says. This value is written into the game
    // and is preserved byte for byte; the trimming belongs to the row that
    // displays it, and doing both here turned a switch that re-applies what is
    // already there into one that rewrites it.
    expect(pinnedControlValue(" 40 ", "100", " 250 ")).toBe(" 250 ");
    expect(pinnedControlValue("??", " 100 ", null)).toBe(" 100 ");
    expect(presentableControlValue(pinnedControlValue(" 40 ", "100", " 250 "))).toBe("250");
  });
});


describe("a cheat switched on without the value it needs", () => {
  const control = (id: number, kind: string, over: Record<string, unknown> = {}) => ({
    id, description: `Cheat ${id}`, path: ["Enable", `Cheat ${id}`], structure: ["Enable", `Cheat ${id}`], variable_type: "4 Bytes",
    kind, group_header: false, has_assembler_script: false,
    dropdown_values: [], dropdown_read_only: false, ...over,
  }) as any;
  const staged = (entries: Array<[number, boolean | null, string | null]>) =>
    new Map(entries.map(([id, active, value]) => [id, { active, value }]));

  it("names what this Apply would switch on with nothing in it", () => {
    // Switching one of these on without a value does not do nothing: Cheat
    // Engine freezes whatever the game happens to hold at that address, and
    // Apply saved that into the table's startup state and reported success.
    const controls = [control(1, "value"), control(2, "script"), control(3, "dropdown", {
      dropdown_values: [["1", "One"]], dropdown_read_only: true,
    })];
    const missing = controlsMissingRequiredValue(
      controls,
      staged([[1, true, null], [2, true, null], [3, true, "  "]]),
      new Set([1, 2, 3]),
    );
    // The script is complete once it is on, and the two that are not are named.
    expect(missing.map((item) => item.id)).toEqual([1, 3]);
    expect(missingRequiredValueReason(missing)).toContain("need values");
    expect(missingRequiredValueReason(missing)).toContain("Cheat 1");
  });

  it("says nothing about what this Apply is not switching on", () => {
    const controls = [control(1, "value")];
    // Already on, already empty, and not switched on by this press: a state
    // this screen did not create, and refusing every Apply over it would block
    // every other change. Clearing the field of a record that is already on is
    // the same case, and is a supported ask: it drops the value stored for the
    // next session without writing a blank into a game holding a real number.
    expect(controlsMissingRequiredValue(controls, staged([[1, true, null]]), new Set())).toEqual([]);
    // Switched off, so there is nothing to supply.
    expect(controlsMissingRequiredValue(controls, staged([[1, false, null]]), new Set([1]))).toEqual([]);
    // And a value that is there is a value.
    expect(controlsMissingRequiredValue(controls, staged([[1, true, "500"]]), new Set([1]))).toEqual([]);
    expect(missingRequiredValueReason([])).toBeNull();
  });

  it("names a pinned cheat with no value, on or off", () => {
    // A pinned cheat is a switch on the quick access panel with nowhere to
    // type, so one pinned without a value can only ever be switched on empty.
    // The press that switches it on happens on another screen and later, so
    // this asks of every pinned record rather than the ones this press touched,
    // and without regard to whether it is on.
    const controls = [control(1, "value"), control(2, "script"), control(3, "value")];
    const missing = pinnedMissingRequiredValue(
      controls, staged([[1, false, null], [2, false, null], [3, false, "500"]]), [1, 2, 3],
    );
    expect(missing.map((item) => item.id)).toEqual([1]);
    // Nothing to say about a record nobody pinned.
    expect(pinnedMissingRequiredValue(controls, staged([[1, false, null]]), [])).toEqual([]);
  });

  it("never asks for a value on a cheat whose toggle is the whole control", () => {
    // A switch carries its value by construction: its toggle writes one key for
    // on and the other for off, and the row has no field because there is
    // nothing to type. Asking for one would refuse an Apply over a cheat the
    // reader can do nothing about from either screen, and a build that had not
    // yet drawn these as switches did exactly that - naming a flag on the quick
    // access panel that nobody could give a value to.
    const flag = control(1, "dropdown", {
      dropdown_values: [["0", "Disabled"], ["1", "Enabled"]], switch_on_value: "1",
    });
    const controls = [flag];

    // Switched on by this press with nothing staged beside it.
    expect(controlsMissingRequiredValue(controls, staged([[1, true, null]]), new Set([1]))).toEqual([]);
    // And pinned onto the panel with no value anywhere, which is the shape that
    // refused every Apply until it was dealt with.
    expect(pinnedMissingRequiredValue(controls, staged([[1, false, null]]), [1])).toEqual([]);
    // The rule is the switch, not the two entries: a list of two named
    // alternatives is a choice and still needs one.
    const choice = control(2, "dropdown", {
      dropdown_values: [["0", "Sword"], ["1", "Axe"]], dropdown_read_only: true,
    });
    expect(controlsMissingRequiredValue([choice], staged([[2, true, null]]), new Set([2])).map((item) => item.id)).toEqual([2]);
  });

  it("counts what differs, not what was touched on the way there", () => {
    // Switching a cheat on and off again leaves it touched for the rest of the
    // screen's life, so a form returned to exactly the state it opened in still
    // offered to discard a change it no longer held.
    const before = { 1: { active: false, value: null }, 2: { active: false, value: "10" } };
    expect(unsavedChangeCount(before, before, [1, 2])).toBe(0);
    expect(unsavedChangeCount({ ...before, 1: { active: true, value: null } }, before, [1, 2])).toBe(1);
    // A value that reads as the same absence is the same value: an empty
    // field, spaces, and Cheat Engine's own unreadable placeholder.
    expect(unsavedChangeCount({ 2: { active: false, value: "  " } }, { 2: { active: false, value: null } }, [2])).toBe(0);
    expect(unsavedChangeCount({ 2: { active: false, value: "11" } }, before, [2])).toBe(1);
    // And a record nobody touched is never counted, whatever it holds.
    expect(unsavedChangeCount({ 9: { active: true, value: "x" } }, {}, [])).toBe(0);
  });

  it("counts the rest rather than listing every one of them", () => {
    const controls = Array.from({ length: 6 }, (_, index) => control(index + 1, "value"));
    const missing = controlsMissingRequiredValue(
      controls,
      staged(controls.map((item) => [item.id as number, true, null] as [number, boolean, null])),
      new Set(controls.map((item) => item.id as number)),
    );
    expect(missingRequiredValueReason(missing)).toContain("and 3 more");
  });
});

describe("exact-PID attach recovery", () => {
  it("ranks Wine/Proton helpers last and marks them, without hiding them", () => {
    // This is the recovery route for an attachment that chose the wrong
    // process. Offering `xalia.exe` as an equally valid target - unranked and
    // unlabelled, unlike Review - is what made that recovery unstable.
    const candidates = runtimeAttachCandidates([
      [11, "xalia.exe"],
      [22, "Game-Win64-Shipping.exe"],
      [33, "crashpad_handler.exe"],
    ]);
    expect(candidates.map((candidate) => candidate.name)).toEqual([
      "Game-Win64-Shipping.exe", "crashpad_handler.exe", "xalia.exe",
    ]);
    expect(candidates[0].runtimeNoise).toBe(false);
    expect(candidates.slice(1).every((candidate) => candidate.runtimeNoise)).toBe(true);
  });

  it("names a live target that the profile will not use next time", () => {
    const attached = (target: string) => ({ status: { attached: true, target_process: target } }) as any;
    expect(divergentLiveTarget(attached("Game-Win64-Shipping.exe"), "Game-Win64-Shipping.exe")).toBeNull();
    expect(divergentLiveTarget(attached("GAME-WIN64-SHIPPING.EXE"), "Game-Win64-Shipping.exe")).toBeNull();
    expect(divergentLiveTarget(attached("Other.exe"), "Game-Win64-Shipping.exe")).toBe("Other.exe");
    expect(divergentLiveTarget({ status: { attached: false, target_process: "Other.exe" } } as any, "Game.exe")).toBeNull();
    expect(divergentLiveTarget(null, "Game.exe")).toBeNull();
  });
});

describe("Executable-content review", () => {
  // A table builds its cheats inside scripts: `Enable 1.0` creates the records,
  // an inner script creates the ones under it, and the cheats are the leaves.
  const script = (id: number, path: string[]): TableControl => ({
    ...control(id, "script", path[path.length - 1]), path, structure: path,
  });
  const leaf = (id: number, path: string[]): TableControl => ({
    ...control(id, "value", path[path.length - 1]), path, structure: path,
  });
  const controls: TableControl[] = [
    script(1, ["Enable 1.0"]),
    script(2, ["Enable 1.0", "Party Damage Reduction"]),
    leaf(3, ["Enable 1.0", "Party Damage Reduction", "Reduction %"]),
    leaf(4, ["Enable 1.0", "Easy Kills"]),
  ];

  it("lists an attach-only record with the scripts, without making it a dependency", () => {
    // A table author's own "attach to the game" button changes nothing in the
    // game and duplicates what CE Decky already did, so it belongs with the
    // machinery. But nothing is ever switched on through it, so it must not
    // join the enclosing scripts that Apply turns on to reach a cheat.
    const attach: TableControl = { ...control(9, "script", "game attach (f2)"), path: ["game attach (f2)"], structure: ["game attach (f2)"], attach_only: true };
    const withAttach = [...controls, attach];

    expect([...scriptListedControlIds(withAttach)].sort((a, b) => a - b)).toEqual([1, 9]);
    expect([...enclosingControlIds(withAttach)].sort((a, b) => a - b)).toEqual([1, 2]);
  });

  it("starts no attach-only record for a cheat the table files inside it", () => {
    // It opens the process by name again, and of two by that name not always
    // the exact one CE Decky attached to.
    const attach: TableControl = { ...script(9, ["Attach"]), attach_only: true };
    const inside = [attach, script(1, ["Attach", "Enable"]), leaf(2, ["Attach", "Enable", "Ammo"]), leaf(3, ["Attach", "Gold"])];
    const off = new Map<number, boolean | null>([[9, false], [1, false], [2, false], [3, false]]);
    expect(inactiveAncestorControls(inside[2], inside, off).map((control) => control.id)).toEqual([1]);
    expect(inactiveAncestorControls(inside[3], inside, off)).toEqual([]);
    expect(enclosingScripts(inside[2], inside).map((control) => control.id)).toEqual([1]);
    expect(sitsInsideScript(inside[3], inside)).toBe(false);
    // Switched off or on by hand it takes nothing with it, and no cheat going
    // off retires it.
    const on = new Map<number, boolean | null>([[9, true], [1, true], [2, false], [3, true]]);
    expect(activeCheatsUnder(attach, inside, on)).toEqual([]);
    expect(unusedActiveScripts(inside, on, { chosen: new Set(), switchedOff: new Set([2, 3]) })).toEqual([1]);
    // Two records answering to its ID leave what is inside it on the screen.
    expect(safeActionableControls(inspection(inside, [9])).map((control) => control.id)).toEqual([1, 2, 3]);
  });

  it("lists only a script holding another script with the machinery", () => {
    // `Party Damage Reduction` holds only its setting, so it is a cheat, and
    // `Enable 1.0` holds a script, so it is machinery. A value record with
    // records under it is never a script, whatever it holds. Every script is
    // still a dependency: a cheat inside one switches it on.
    const pointer: TableControl = { ...control(5, "value", "Pointer"), path: ["Enable 1.0", "Pointer"], structure: ["Enable 1.0", "Pointer"] };
    const offset: TableControl = { ...control(6, "value", "Offset"), path: ["Enable 1.0", "Pointer", "Offset"], structure: ["Enable 1.0", "Pointer", "Offset"] };
    const withPointer = [...controls, pointer, offset];

    expect([...scriptListedControlIds(withPointer)]).toEqual([1]);
    expect([...enclosingControlIds(withPointer)].sort((a, b) => a - b)).toEqual([1, 2, 5]);
  });

  it("calls a script machinery by the scripts inside it, not by what else holds records", () => {
    // A script whose only script holds nothing is still the script holding
    // it, and was listed as a cheat because the inner one encloses nothing.
    // A script holding a value that holds values holds no script, and was
    // hidden because the value encloses records.
    const shapes: TableControl[] = [
      script(20, ["Hooks"]),
      script(21, ["Hooks", "Godmode"]),
      script(22, ["Stats"]),
      leaf(23, ["Stats", "Player"]),
      leaf(24, ["Stats", "Player", "HP"]),
      script(25, ["Chain"]),
      script(26, ["Chain", "Middle"]),
      script(27, ["Chain", "Middle", "Inner"]),
      leaf(28, ["Chain", "Middle", "Inner", "Amount"]),
    ];

    expect([...scriptListedControlIds(shapes)].sort((a, b) => a - b)).toEqual([20, 25, 26]);
  });

  it("lists a script proved inert by itself with the machinery only while it holds records", () => {
    // `Statistics` records a pointer its values read, so starting a value is
    // the whole of what it is for. `Infinite Health` holds its setting and was
    // not proved inert, so it stays a cheat, and an inert script holding
    // nothing, or only a header, would be a row nothing could ever start.
    const inert = (id: number, path: string[]): TableControl => ({ ...script(id, path), inert_alone: true });
    const shapes: TableControl[] = [
      inert(30, ["Statistics"]),
      leaf(31, ["Statistics", "Gold"]),
      script(32, ["Infinite Health"]),
      leaf(33, ["Infinite Health", "Health %"]),
      inert(34, ["Empty Hook"]),
      inert(35, ["Headed Hook"]),
      { ...leaf(36, ["Headed Hook", "Section"]), kind: "group", group_header: true },
    ];

    expect([...scriptListedControlIds(shapes)]).toEqual([30]);
    // Still a dependency: a cheat inside it switches it on.
    expect([...enclosingControlIds(shapes)].sort((a, b) => a - b)).toEqual([30, 32, 35]);

    // A read starts the one that is off and holds a record, shallowest first,
    // and none it has started or seen running in this session already.
    const nested = inert(37, ["Statistics", "Hook"]);
    const withNested = [...shapes, nested, leaf(38, ["Statistics", "Hook", "Kills"])];
    const states = [30, 32, 34, 35, 37].map((id) => ({ generation: id, record_id: id, active: false, value: null, ok: true, error: null }));
    expect(inertScriptsToStart(withNested, states, new Set())).toEqual([30, 37]);
    expect(inertScriptsToStart(withNested, states, new Set([30]))).toEqual([37]);
    // One Cheat Engine has not created, or one already on, is not started.
    expect(inertScriptsToStart(withNested, states.filter((state) => state.record_id !== 37), new Set())).toEqual([30]);
    expect(inertScriptsToStart(withNested, states.map((state) => ({ ...state, active: true })), new Set())).toEqual([]);

    // Never released as residue: it changes nothing, and releasing it took
    // **Current** away from every value inside it.
    const active = new Map<number, boolean | null>([[30, true], [31, false]]);
    expect(unusedActiveScripts(shapes, active, { chosen: new Set(), switchedOff: new Set([31]) })).toEqual([]);
  });

  it("releases a whole chain of scripts once the last cheat under it is off", () => {
    // Deepest first is what makes one pass enough: the inner script has to stop
    // counting as a user of the outer one before the outer one is judged.
    const active = new Map<number, boolean | null>([[1, true], [2, true], [3, false], [4, false]]);
    expect(unusedActiveScripts(controls, active, { chosen: new Set(), switchedOff: new Set([3]) })).toEqual([2, 1]);
  });

  it("keeps a script that still has an active cheat under it, at any depth", () => {
    expect(unusedActiveScripts(controls, new Map([[1, true], [2, true], [3, true], [4, false]]), { chosen: new Set(), switchedOff: new Set([4]) })).toEqual([]);
    expect(unusedActiveScripts(controls, new Map([[1, true], [2, false], [3, false], [4, true]]), { chosen: new Set(), switchedOff: new Set([3]) })).toEqual([]);
    // An off script is not released again, and a leaf is never a script.
    expect(unusedActiveScripts(controls, new Map([[1, false], [2, false], [3, false], [4, true]]), { chosen: new Set(), switchedOff: new Set([3]) })).toEqual([]);
  });

  it("never releases a script the user switched on, and keeps the scripts around it", () => {
    // `Party Damage Reduction` is a cheat with a setting under it. Switched on
    // by hand with its setting off, structure alone calls it residue, and the
    // same request that switched it on released it and the script it sits in.
    const active = new Map<number, boolean | null>([[1, true], [2, true], [3, false], [4, false]]);
    expect(unusedActiveScripts(controls, active, { chosen: new Set([2]), switchedOff: new Set([3]) })).toEqual([]);
    // Only the chosen script itself is spared: choosing the outer one still
    // releases the inner one, which has nothing under it on.
    expect(unusedActiveScripts(controls, active, { chosen: new Set([1]), switchedOff: new Set([3]) })).toEqual([2]);
    // A chosen script that is not on is not switched on by being chosen.
    expect(unusedActiveScripts(controls, new Map([[1, true], [2, false], [3, false], [4, false]]), { chosen: new Set([2]), switchedOff: new Set([4]) })).toEqual([1]);
  });

  it("judges only the scripts around what this change switches off", () => {
    // `Party Damage Reduction` was switched on by hand earlier with its setting
    // off. Switching off `Easy Kills` beside it, or switching anything on, is
    // not a reason to release it: on the device, switching the jump cheat on
    // switched infinite health off.
    const active = new Map<number, boolean | null>([[1, true], [2, true], [3, false], [4, false]]);
    expect(unusedActiveScripts(controls, active, { chosen: new Set(), switchedOff: new Set([4]) })).toEqual([]);
    expect(unusedActiveScripts(controls, active, { chosen: new Set(), switchedOff: new Set() })).toEqual([]);
    // Switching off the setting under it releases it unless it is in
    // `chosen`, which is why its callers add the scripts remembered on.
    expect(unusedActiveScripts(controls, active, { chosen: new Set(), switchedOff: new Set([3]) })).toEqual([2, 1]);
  });

  it("names what is still on under a script going off, at any depth", () => {
    const flag: TableControl = {
      ...control(5, "dropdown", "bFlag"), path: ["Enable 1.0", "bFlag"], structure: ["Enable 1.0", "bFlag"],
      dropdown_values: [["0", "Off"], ["1", "On"]], switch_on_value: "1", declared_default: "1", switch_off_is_safe: false,
    };
    const withFlag = [...controls, flag];
    const active = new Map<number, boolean | null>([[1, true], [2, true], [3, true], [4, false], [5, true]]);

    const under = activeCheatsUnder(controls[0], withFlag, active);
    expect(under.map(({ control: item, keepsOnKey }) => [item.id, keepsOnKey])).toEqual([[2, false], [3, false], [5, true]]);
    // A switch proved safe to write off is written off like any other.
    expect(activeCheatsUnder(controls[0], [...controls, { ...flag, switch_off_is_safe: true }], active)
      .find(({ control: item }) => item.id === 5)?.keepsOnKey).toBe(false);
  });

  it("treats a value with values under it as cheats of their own, not as a script", () => {
    // A value record holding others creates none of them: switching a child on
    // froze the parent for nothing, switching the parent off took the children
    // with it, and switching the last child off unfroze the parent.
    const base = { group_header: false, has_assembler_script: false, dropdown_values: [], dropdown_read_only: false };
    const values: TableControl[] = [
      { ...base, id: 40, description: "Player", path: ["Player"], structure: ["Player"], variable_type: "4 Bytes", kind: "value" },
      { ...base, id: 41, description: "Health", path: ["Player", "Health"], structure: ["Player", "Health"], variable_type: "4 Bytes", kind: "value" },
    ] as TableControl[];
    const both = new Map<number, boolean | null>([[40, true], [41, true]]);

    expect(activeCheatsUnder(values[0], values, both)).toEqual([]);
    expect(unusedActiveScripts(values, new Map([[40, true], [41, false]]), { chosen: new Set(), switchedOff: new Set([41]) })).toEqual([]);
    expect(inactiveAncestorControls(values[1], values, new Map([[40, false], [41, false]]))).toEqual([]);
    expect(inactiveAncestorControl(values[1], values, new Map([[40, false], [41, false]]))).toBeNull();
  });

  it("forgets the key of a switch that went off with its script, and keeps every value", () => {
    // A released switch can read back its on key, which replayed beside off
    // under a running script is the cheat on. A value is the user's and is
    // kept: Auto-load writes none for a record whose script stays off.
    const flag: TableControl = {
      ...control(5, "dropdown", "bFlag"), path: ["Enable 1.0", "bFlag"], structure: ["Enable 1.0", "bFlag"],
      dropdown_values: [["0", "Off"], ["1", "On"]], switch_on_value: "1",
    };
    const amount: TableControl = { ...control(6, "value", "Amount"), path: ["Enable 1.0", "Amount"], structure: ["Enable 1.0", "Amount"] };
    expect(offWithoutSwitchKeys([
      { record_id: 5, active: false, value: "1" },
      { record_id: 6, active: false, value: "40" },
      { record_id: 7, active: true, value: "1" },
    ], new Set([5, 6, 7]), [flag, amount])).toEqual([
      { record_id: 5, active: false, value: null },
      { record_id: 6, active: false, value: "40" },
      { record_id: 7, active: true, value: "1" },
    ]);
  });

  it("never writes a script CE Decky switched on itself into the remembered state", () => {
    // This is what put `Enable 1.0` back on with every cheat under it off: the
    // ancestor Apply had to enable was recorded as though the user chose it.
    const states = [
      { record_id: 1, active: true, value: null },
      { record_id: 2, active: true, value: null },
      { record_id: 3, active: true, value: "95" },
    ];
    const touched = new Set([1, 2, 3]);
    const withoutOmission = rememberedSelection(controls, states, [], touched, new Set());
    expect(withoutOmission.map((item) => item.record_id)).toEqual([1, 2, 3]);

    const remembered = rememberedSelection(controls, states, [], touched, new Set(), new Set([1, 2]));
    expect(remembered).toEqual([{ record_id: 3, active: true, value: null }]);
  });

  it("drops a script an older build already stored as active", () => {
    // The stale entry is what a profile written before this fix carries, and it
    // has to go rather than be carried forward as a prior preference.
    const previous = [
      { record_id: 1, active: true, value: null },
      { record_id: 3, active: false, value: "95" },
    ];
    const states = [
      { record_id: 1, active: false, value: null },
      { record_id: 3, active: false, value: "95" },
    ];
    const remembered = rememberedSelection(controls, states, previous, new Set([3]), new Set(), new Set([1]));
    expect(remembered.map((item) => item.record_id)).toEqual([3]);
  });
});


describe("presentableControlValue", () => {
  it("keeps an ordinary value untouched", () => {
    expect(presentableControlValue("1234")).toBe("1234");
    expect(presentableControlValue("??")).toBeNull();
    expect(presentableControlValue("  ")).toBeNull();
  });

  it("replaces invisible and bidirectional formatting before it reaches a sentence", () => {
    // The semantic value is preserved byte for byte elsewhere because Cheat
    // Engine receives it; only the display copy is neutralized.
    const hostile = "100\u202e\u200b999";
    expect(presentableControlValue(hostile)).toBe("100\uFFFD\uFFFD999");
    expect(hostile).toBe("100\u202e\u200b999");
  });

  it("bounds a very long value so one row cannot take the panel", () => {
    const rendered = presentableControlValue("9".repeat(500));
    expect(rendered).not.toBeNull();
    expect((rendered as string).length).toBeLessThanOrEqual(97);
  });
});


describe("known anti-cheat observation", () => {
  it("recognizes the BattlEye launcher in the exact observed process set", () => {
    // The signal already existed as target-selection noise; it now also reaches
    // the policy layer, which is the whole point of the finding.
    expect(observedAntiCheat(["Game-Win64-Shipping.exe", "BELauncher.exe"])).toBe("belauncher.exe");
    expect(antiCheatBlockedReason(["Game-Win64-Shipping.exe", "belauncher.exe"]))
      .toContain("offline and single-player");
  });

  it("leaves an ordinary process set completely unaffected", () => {
    expect(observedAntiCheat(["Game-Win64-Shipping.exe", "crashpad_handler.exe"])).toBeNull();
    expect(antiCheatBlockedReason(["Game-Win64-Shipping.exe"])).toBeNull();
    expect(antiCheatBlockedReason([])).toBeNull();
  });

  it("matches only the exact basename, never a path segment", () => {
    expect(observedAntiCheat(["C:\\Games\\belauncher\\Game.exe"])).toBeNull();
    expect(observedAntiCheat(["C:\\Games\\Ark\\BELauncher.exe"])).toBe("belauncher.exe");
  });
});

describe("localTableArtifacts", () => {
  const SHA = "1".repeat(64);
  const ARCHIVE = "2".repeat(64);

  function table(origins: any[]) {
    return {
      sha256: SHA, filename: "Game.CT", size: 100, table_version: null, has_lua: false,
      has_auto_assembler: false, has_embedded_files: false, executable_content: false, entry_count: 1,
      blob_path: "/managed/Game.CT", available: true, schema_version: 2, origins,
    } as any;
  }
  function origin(extra: Record<string, unknown>) {
    return {
      provider: "fearless", artifact_id: "a1", topic_id: "t1", source_page: "https://example.invalid/t1",
      original_filename: "Game.zip", retrieved_at: "2026-08-30T00:00:00Z", advertised_sha256: ARCHIVE,
      ...extra,
    };
  }

  it("always resolves the table's own exact SHA", () => {
    expect(localTableArtifacts([table([])])).toEqual({ [`sha:${SHA}`]: SHA });
  });

  it("resolves a declared single-member archive digest to the imported table", () => {
    expect(localTableArtifacts([table([origin({ member_count: 1 })])])[`sha:${ARCHIVE}`]).toBe(SHA);
  });

  it("refuses a declared multi-member archive digest", () => {
    expect(localTableArtifacts([table([origin({ member_count: 3 })])])[`sha:${ARCHIVE}`]).toBeUndefined();
  });

  it("refuses an archive origin that declares no cardinality at all", () => {
    // Written before cardinality was persisted. Reading that silence as one
    // member made every other table in the archive unreachable through the
    // provider result, because the row reopened the one already imported.
    expect(localTableArtifacts([table([origin({})])])[`sha:${ARCHIVE}`]).toBeUndefined();
  });

  it("still resolves a direct .CT origin that declares no cardinality", () => {
    const direct = origin({ original_filename: "Game.CT" });
    expect(localTableArtifacts([table([direct])])[`sha:${ARCHIVE}`]).toBe(SHA);
  });

  it("answers for the store rather than for one game's library", () => {
    // "Local" says whether these bytes have to be fetched again, and content
    // identity settles that on its own. Asking the game's own library instead
    // made the same table published for a second game, and a first import whose
    // profile step failed after the bytes were stored, sit through another
    // provider countdown for a file already on disk.
    expect(localTableArtifacts([table([origin({ member_count: 1 })])])).toEqual({
      [`sha:${SHA}`]: SHA, [`sha:${ARCHIVE}`]: SHA,
    });
  });

  it("ignores a table whose bytes are gone", () => {
    const missing = { ...table([origin({ member_count: 1 })]), available: false };
    expect(localTableArtifacts([missing])).toEqual({});
  });

  it("matches an advertised digest whatever case the provider wrote it in", () => {
    const shouty = origin({ original_filename: "Game.CT", advertised_sha256: ARCHIVE.toUpperCase() });
    expect(localTableArtifacts([table([shouty])])[`sha:${ARCHIVE}`]).toBe(SHA);
  });

  it("names the provider rows a table was imported from, archive or not", () => {
    // The weaker answer, and the only one two of the four sources can give:
    // FearLess and every other phpbb attachment advertise no digest, so a table
    // already imported from one came back through search with no mark on it and
    // was downloaded again to reach bytes the device already had.
    expect(importedTableArtifacts([table([origin({ member_count: 3 })])])).toEqual(new Set(["fearless:a1"]));
  });

  it("ignores a provider row whose table is gone", () => {
    const missing = { ...table([origin({})]), available: false };
    expect(importedTableArtifacts([missing])).toEqual(new Set());
  });
});


describe("refused startup enable", () => {
  const result = (recordId: number, code: string, active: boolean | null) => ({
    generation: 0, record_id: recordId, ok: false, active, value: null,
    error: "activation did not settle", error_code: code,
  });

  it("names a record Cheat Engine was asked to switch on and left off", () => {
    // `activation_rejected` is only emitted after reading the record back and
    // finding it in the state that was not asked for, so the reported state is
    // the exact negation of the attempted one.
    expect(refusedStartupEnable([result(7, "activation_rejected", false)])?.record_id).toBe(7);
  });

  it("ignores a record Cheat Engine was asked to switch off and left on", () => {
    // A cheat that will not switch off is very likely still running in the
    // game; calling the table unusable there misdescribes it.
    expect(refusedStartupEnable([result(7, "activation_rejected", true)])).toBeNull();
  });

  it("names an enclosing script the plan turned on over a saved off", () => {
    // Session preparation adds the enclosing scripts a remembered cheat needs,
    // and overrides a parent saved as off to on when an active child requires
    // it - so the saved selection is not evidence of what startup attempted.
    // The result is.
    expect(refusedStartupEnable([result(80014, "activation_rejected", false)])?.record_id).toBe(80014);
  });

  it("ignores a startup failure that is not a refusal", () => {
    expect(refusedStartupEnable([result(7, "target_detached", false)])).toBeNull();
  });

  it("still names a cheat that was switching on when the game closed", () => {
    // The cheat may be what closed the game, so the question is put for it;
    // what it is said to have done is the panel's business, not this one's.
    expect(refusedStartupEnable([result(7, "target_exited", false)])?.record_id).toBe(7);
    expect(refusedStartupEnable([result(7, "target_exited", true)])).toBeNull();
    // A refused enable whose address resolved to nothing is still put as the
    // question; what the question says is the bridge's own sentence.
    expect(refusedStartupEnable([result(7, "address_unresolved", false)])?.record_id).toBe(7);
    expect(refusedStartupEnable([result(7, "address_unresolved", true)])).toBeNull();
  });

  it("ignores a record that reported no state at all", () => {
    // Nothing about which direction was attempted can be read from that.
    expect(refusedStartupEnable([result(7, "activation_rejected", null)])).toBeNull();
  });

  it("ignores a live result that merely shares the record", () => {
    // Generation zero is startup; anything else is a command someone sent.
    const live = { ...result(7, "activation_rejected", false), generation: 4 };
    expect(refusedStartupEnable([live])).toBeNull();
  });
});

describe("what a blocked record says about itself", () => {
  const entry = (over: Record<string, unknown>) => ({
    key: "k", sha256: null, reason: "did not work", filename: null,
    app_id: null, game_name: null, game_version: null, recorded_at: 1,
    ...over,
  }) as any;

  it("names a row by its game first, then by the table", () => {
    // The list spans every game and is read months later: `winmm-x64.zip` and
    // a raw provider key named neither a game nor a table, so the rows one
    // game's search had just retired could not be found in it.
    expect(blockedRowLabel(entry({
      sha256: "a".repeat(64), filename: "winmm-x64.zip", game_name: "Neon Bazaar",
    }))).toBe("Neon Bazaar · winmm-x64.zip");
  });

  it("falls back to whatever identity the entry actually has", () => {
    // A record with no game is one written before the game travelled with the
    // press. A record with no file name is a provider row whose file the source
    // no longer has, and which never produced bytes to name.
    expect(blockedRowLabel(entry({ sha256: "a".repeat(64), filename: "hl2.CT" }))).toBe("hl2.CT");
    expect(blockedRowLabel(entry({ sha256: "a".repeat(64) }))).toBe("a".repeat(12));
    expect(blockedRowLabel(entry({
      key: "row:vgtimes:g-x:f-1", origins: ["vgtimes:g-x:f-1"], game_name: "Neon Bazaar",
    }))).toBe("Neon Bazaar · vgtimes:g-x:f-1");
  });

  it("places the record before it explains it", () => {
    // The runtime writes 230 characters for the failure this list is almost
    // always about, and the row led with them: the day, the release and the
    // build a reader scans for were all past the end of the line, and a reveal
    // had to travel the whole sentence to reach the first of them.
    const detail = blockedRowDetail(entry({
      sha256: "a".repeat(64), table_version: "1.05.01", game_version: "1.2.3",
      recorded_at: 1_700_000_000,
      reason: "MemoryRecord 12 did not switch on: Cheat Engine ran it and it went straight back off."
        + " A cheat table finds the game's code by scanning for patterns, so this normally means this"
        + " table was written for a different build of the game.",
    }));
    expect(detail.startsWith("2023-11-14 · v1.05.01 · game 1.2.3 · MemoryRecord 12 did not switch on:")).toBe(true);
    // The half that explains why the failure is usual is not on the row.
    expect(detail).not.toContain("scanning for patterns");
  });

  it("takes the release from a copy still held when the record carries none", () => {
    // The field was added after records already existed, and a record outlives
    // the file it is about: the device answers while it still has the bytes,
    // and nothing is invented once it does not.
    const held = [{
      sha256: "a".repeat(64),
      origins: [{ version: "1.6" }, { version: "2.0" }],
    }] as any;
    expect(blockedRelease(entry({ sha256: "a".repeat(64) }), held)).toBe("v2.0");
    // The record's own field is what was true when the mark was written, so it
    // outranks whatever the device holds now.
    expect(blockedRelease(entry({ sha256: "a".repeat(64), table_version: "1.6" }), held)).toBe("v1.6");
    expect(blockedRelease(entry({ sha256: "b".repeat(64) }), held)).toBeNull();
  });

  it("cuts a recorded reason at a sentence, never inside a version", () => {
    expect(shortBlockedReason("It failed. Because of a thing."))
      .toBe("It failed.");
    // A full stop with no space after it is a version, a file name or a digest,
    // and ending a row inside one of those says less than saying nothing.
    expect(shortBlockedReason("Table 1.05.01 refused"))
      .toBe("Table 1.05.01 refused");
    expect(shortBlockedReason("")).toBeNull();
    const long = `${"word ".repeat(60)}end. And more.`;
    const cut = shortBlockedReason(long) as string;
    expect(cut.endsWith("\u2026")).toBe(true);
    expect(cut).not.toContain("And more");
  });

  it("carries the cause to both the ways a row is recognised", () => {
    // The digest recognises a result only where the provider advertises one,
    // and the row recognises every result: the mark has to say the same thing
    // whichever of the two found it.
    const { byDigest, byArtifact } = blockedTableLookups([
      entry({ key: "a".repeat(64), sha256: "a".repeat(64), origins: ["fearless:t-1:a-2"], cause: "refused" }),
    ]);
    expect(byDigest["a".repeat(64)]).toEqual({
      sha256: "a".repeat(64), reason: "did not work", cause: "refused", recordedAt: 1,
    });
    // A list, because one provider row serves several revisions over the years
    // and each of them can earn a record of its own.
    expect(byArtifact["fearless:t-1:a-2"]).toEqual([byDigest["a".repeat(64)]]);
  });

  it("keeps every record one provider row has earned, newest first", () => {
    // Assigning one mark per row let whichever the loop wrote last stand for
    // all of them, so a source failure could be hidden behind an older
    // exact-byte refusal of a revision that row no longer serves.
    const { byArtifact } = blockedTableLookups([
      entry({ key: "row:fearless:t-1:a-2", reason: "the source no longer has it", origins: ["fearless:t-1:a-2"], cause: "gone", recorded_at: 900 }),
      entry({ key: "a".repeat(64), sha256: "a".repeat(64), reason: "went straight back off", origins: ["fearless:t-1:a-2"], cause: "refused", recorded_at: 100 }),
    ]);
    expect(byArtifact["fearless:t-1:a-2"].map((mark) => mark.cause)).toEqual(["gone", "refused"]);

    // And newest first is decided here rather than inherited from the order the
    // record arrived in, so a reader asking which mark is current is answered
    // by the data and not by the caller having sorted it.
    const reversed = blockedTableLookups([
      entry({ key: "a".repeat(64), sha256: "a".repeat(64), origins: ["fearless:t-1:a-2"], cause: "refused", recorded_at: 100 }),
      entry({ key: "row:fearless:t-1:a-2", origins: ["fearless:t-1:a-2"], cause: "gone", recorded_at: 900 }),
    ]);
    expect(reversed.byArtifact["fearless:t-1:a-2"].map((mark) => mark.cause)).toEqual(["gone", "refused"]);
  });

  it("keys a file the source no longer has by the row, and knows why it is here", () => {
    const { byDigest, byArtifact } = blockedTableLookups([
      entry({ key: "row:vgtimes:g-x:f-1", origins: ["vgtimes:g-x:f-1"], cause: "gone" }),
    ]);
    expect(byDigest).toEqual({});
    expect(byArtifact["vgtimes:g-x:f-1"]).toEqual([{
      sha256: "row:vgtimes:g-x:f-1", reason: "did not work", cause: "gone", recordedAt: 1,
    }]);
  });

  it("says only that the table does not work when it cannot say more", () => {
    // An entry written before the cause was recorded, and one naming a cause
    // this build does not know. Both are true records of a table that does not
    // work, and a chip it cannot make exact must never cost either of them.
    const { byDigest } = blockedTableLookups([
      entry({ key: "a".repeat(64), sha256: "a".repeat(64) }),
      entry({ key: "b".repeat(64), sha256: "b".repeat(64), cause: "something-later" }),
    ]);
    expect(byDigest["a".repeat(64)].cause).toBe("unknown");
    expect(byDigest["b".repeat(64)].cause).toBe("unknown");
  });
});

describe("selfTestSummary", () => {
  const blocking = { name: "settings", ok: true, detail: "/settings", blocking: true };

  it("says PASS only when every check passed", () => {
    const summary = selfTestSummary({ ok: true, checks: [blocking, { name: "host_7zip", ok: true, detail: "/usr/bin/7z", blocking: false }] });
    expect(summary.verdict).toBe("pass");
    expect(summary.label).toBe("Self-test PASS");
    expect(summary.counts).toBe("2/2 checks");
    expect(summary.failures).toEqual([]);
    expect(summary.toast).toBe("Plugin self-test passed.");
  });

  it("says WARN when a non-blocking check failed, and carries it", () => {
    // The backend's `ok` is about blockers alone, so this is a valid result:
    // the journal a later bug report depends on cannot be read, and nothing
    // about the overall verdict says so.
    const failed = { name: "system_journal", ok: false, detail: "OPENSSL_3.4.0 not found", blocking: false };
    const summary = selfTestSummary({ ok: true, checks: [blocking, failed] });
    expect(summary.verdict).toBe("warn");
    expect(summary.label).toBe("Self-test WARN");
    expect(summary.failures).toEqual([failed]);
    expect(summary.toast).toBe("Plugin self-test found 1 warning.");
    expect(selfTestSummary({ ok: true, checks: [failed, { ...failed, name: "managed_root_space" }] }).toast)
      .toBe("Plugin self-test found 2 warnings.");
  });

  it("says FAIL for a blocking failure, and puts blockers before warnings", () => {
    const blocker = { name: "managed_root", ok: false, detail: "read-only file system", blocking: true };
    const warning = { name: "host_7zip", ok: false, detail: "7z not found", blocking: false };
    const summary = selfTestSummary({ ok: false, checks: [warning, blocker] });
    expect(summary.verdict).toBe("fail");
    expect(summary.failures).toEqual([blocker, warning]);
    expect(summary.toast).toBe("Plugin self-test found a blocker.");
  });

  it("resolves a disagreement towards the worse answer", () => {
    // A backend that says no and names no blocking failure is still the
    // authority on its own verdict, and a check from a newer backend that
    // carries no flag at all is blocking, which is how the backend reads it.
    expect(selfTestSummary({ ok: false, checks: [blocking] }).verdict).toBe("fail");
    const unflagged = { name: "future_check", ok: false, detail: "unknown" } as unknown as typeof blocking;
    expect(selfTestSummary({ ok: true, checks: [unflagged] }).verdict).toBe("fail");
  });

  it("reads a check name as a person does, without a mapping that can go stale", () => {
    expect(selfTestCheckLabel("system_journal")).toBe("System journal");
    expect(selfTestCheckLabel("cheat_engine_identity")).toBe("Cheat engine identity");
    expect(selfTestCheckLabel("")).toBe("unnamed check");
  });
});


describe("records told apart by where they sit", () => {
  // Two sibling scripts both called `Enable`, each with a flag it declares on
  // and a cheat under it. By name the two branches are the same records.
  const twin = (id: number, kind: TableControl["kind"], path: string[], structure: string[]): TableControl => ({
    ...control(id, kind, path[path.length - 1]), path, structure,
  });
  const flag = (id: number, structure: string[]): TableControl => ({
    ...twin(id, "dropdown", ["Enable", "Flag"], structure),
    dropdown_values: [["0", "Off"], ["1", "On"]], switch_on_value: "1", declared_default: "1", switch_off_is_safe: true,
  });
  const firstScript = twin(1, "script", ["Enable"], ["0"]);
  const secondScript = twin(4, "script", ["Enable"], ["1"]);
  const controls = [
    firstScript, flag(2, ["0", "0"]), twin(3, "value", ["Enable", "Cheat"], ["0", "1"]),
    secondScript, flag(5, ["1", "0"]), twin(6, "value", ["Enable", "Cheat"], ["1", "1"]),
  ];

  it("switches on the script a cheat sits in, not one with the same name", () => {
    const cheat = controls.find((item) => item.id === 6)!;
    const off = new Map<number, boolean | null>([[1, false], [4, false]]);
    expect(inactiveAncestorControls(cheat, controls, off).map((item) => item.id)).toEqual([4]);
  });

  it("holds off only the flags of the script this press starts", () => {
    expect(switchesToHoldOff([secondScript], controls, new Set([6])).map((item) => item.control.id)).toEqual([5]);
  });

  it("keeps a script whose own cheat is on, whatever its twin has on", () => {
    const active = new Map<number, boolean | null>([[1, true], [3, false], [4, true], [6, true]]);
    expect(unusedActiveScripts(controls, active, { chosen: new Set(), switchedOff: new Set([3]) })).toEqual([1]);
  });
});

describe("a value its running scripts read", () => {
  const place = (id: number, structure: string[], kind: string, extra: Record<string, unknown> = {}) => ({
    id, description: structure[structure.length - 1], path: structure, structure, variable_type: kind === "script" ? "Auto Assembler Script" : "4 Bytes",
    kind, group_header: false, has_assembler_script: kind === "script", dropdown_values: [], dropdown_read_only: false, ...extra,
  }) as any;
  // `Activate` > `Jump` > `Multiplier`, beside `Stats` (a value with records
  // under it) > `Level`, and a group header `Group` > `Health`.
  const controls = [
    place(1, ["Activate"], "script"),
    place(2, ["Activate", "Jump"], "script"),
    place(3, ["Activate", "Jump", "Multiplier"], "value"),
    place(4, ["Stats"], "value"),
    place(5, ["Stats", "Level"], "value"),
    place(6, ["Group"], "group", { group_header: true }),
    place(7, ["Group", "Health"], "value"),
    place(8, ["Activate", "Flag"], "dropdown", { dropdown_values: [["0", "Off"], ["1", "On"]], switch_on_value: "1" }),
  ];

  it("finds the scripts the startup plan finds, and only scripts", () => {
    expect(enclosingScripts(controls[2], controls).map((control) => control.id)).toEqual([1, 2]);
    // A value with records under it creates none of them, and a group is not a record.
    expect(enclosingScripts(controls[4], controls)).toEqual([]);
    expect(enclosingScripts(controls[6], controls)).toEqual([]);
  });

  it("is a setting only while every script around it runs, and never a switch", () => {
    const on = new Map<number, boolean | null>([[1, true], [2, true]]);
    expect(readByRunningScripts(controls[2], controls, on)).toBe(true);
    expect(readByRunningScripts(controls[2], controls, new Map([[1, true], [2, false]]))).toBe(false);
    expect(readByRunningScripts(controls[4], controls, on)).toBe(false);
    expect(readByRunningScripts(controls[7], controls, on)).toBe(false);
  });

  it("gives a script started now the settings saved under it, naming the ones that were already running", () => {
    const after = new Map<number, boolean | null>([[1, true], [2, true], [3, false]]);
    const configured = new Map([[3, "2.5"], [5, "40"], [8, "1"]]);
    expect(settingsForStartedScripts([controls[1]], controls, after, configured, new Set()))
      .toEqual([{ control: controls[2], value: "2.5", running: [1] }]);
    expect(settingsForStartedScripts([controls[1]], controls, after, configured, new Set([3]))).toEqual([]);
    expect(settingsForStartedScripts([controls[1]], controls, new Map([[1, true], [2, true], [3, true]]), configured, new Set())).toEqual([]);
    expect(settingsForStartedScripts([], controls, after, configured, new Set())).toEqual([]);
  });

  it("never hands Cheat Engine a value a read-only list does not declare", () => {
    // Saved before the read-only mark was read. The backend refuses it live,
    // which failed an Apply part of the way through, and startup leaves it out.
    const state = place(9, ["Activate", "Jump", "State"], "dropdown", {
      dropdown_read_only: true, dropdown_values: [["0", "Unlocked"], ["1", "Locked"]],
    });
    const withState = [...controls, state];
    expect(declaredValue(state, "5")).toBeNull();
    expect(declaredValue(state, "1")).toBe("1");
    expect(declaredValue({ ...state, dropdown_read_only: false }, "5")).toBe("5");
    expect(declaredValue(controls[2], "2.5")).toBe("2.5");

    const after = new Map<number, boolean | null>([[1, true], [2, true]]);
    expect(settingsForStartedScripts([controls[1]], withState, after, new Map([[9, "5"]]), new Set())).toEqual([]);
    expect(settingsForStartedScripts([controls[1]], withState, after, new Map([[9, "1"]]), new Set()))
      .toEqual([{ control: state, value: "1", running: [1] }]);
    // What the game holds is left alone: it is only written back where it differs.
    expect(pinnedControlValue("0", declaredValue(state, "5"), declaredValue(state, "5"))).toBe("0");
  });
});

describe("a release's notes in the update window", () => {
  it("reads headings, items, paragraphs, bold and code, and nothing else", () => {
    expect(releaseNoteBlocks("Why to update,\nin two lines.\n\n## Fixes\n- One `thing`\n* **Two**\n\n")).toEqual([
      { kind: "paragraph", spans: [{ text: "Why to update, in two lines." }] },
      { kind: "heading", spans: [{ text: "Fixes" }] },
      { kind: "item", spans: [{ text: "One " }, { text: "thing", code: true }] },
      { kind: "item", spans: [{ text: "Two", strong: true }] },
    ]);
    expect(releaseNoteBlocks(null)).toEqual([]);
    expect(releaseNoteBlocks("- see [the page](https://example.invalid)")[0].spans).toEqual([{ text: "see the page" }]);
    expect(releaseNoteBlocks(Array.from({ length: 100 }, (_, index) => `- ${index}`).join("\n"))).toHaveLength(40);
  });
});

describe("sourceErrorsHelp", () => {
  const source = (overrides: Record<string, unknown>) => ({
    provider: "vgtimes", provider_display_name: "VGTimes", priority: 70, discovery: "search", linked_target: false,
    enabled: true, state: "ready", last_error: null, last_http_status: 200, last_latency_ms: 40, cooldown_seconds: 0,
    counters: {
      searches: 20, results: 19, downloads_succeeded: 0, downloads_failed: 0, bytes_downloaded: 0,
      downloads_throttled: 0, errors: 2, linked_reads: 0, parse_degraded: 0, parse_failed: 0,
    },
    recent_errors: [],
    ...overrides,
  }) as any;

  it("speaks of Working only where the row says it", () => {
    expect(sourceErrorsHelp(source({}), 0)?.[0]).toBe("2 errors counted; Working means its last search or download succeeded.");
    // Off and Waiting are what those rows say, whatever the last attempt was.
    for (const overrides of [{ enabled: false }, { cooldown_seconds: 30 }, { state: "error" }]) {
      expect(sourceErrorsHelp(source(overrides), 0)?.[0]).toBe("2 errors counted.");
    }
  });

  it("says nothing for a source with no errors", () => {
    expect(sourceErrorsHelp(source({ counters: { ...source({}).counters, errors: 0 } }), 0)).toBeNull();
  });
});
