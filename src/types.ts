/** How a managed Cheat Engine artifact was obtained and what vouched for it. */
export interface CEProvenance {
  schema: number;
  /** `reviewed-url`, `cache`, or `rediscovered`. */
  source: string;
  verified_by: string;
  artifact_sha256: string;
  artifact_bytes: number;
  origin_host: string;
  helper_host: string | null;
  helper_format: string | null;
  reviewed_at: string;
  reviewed_subject: string;
  signature_subject: string | null;
  signature_common_name: string | null;
  signature_key_sha256: string | null;
  signature_digest: string | null;
  signature_note: string | null;
}

export interface CEStatus {
  configured: boolean;
  valid: boolean;
  executable: string | null;
  sha256: string | null;
  /** Version this exact executable declares, or `null` when it declares none. */
  version: string | null;
  reason: string | null;
  /** Whether this plugin installed it, as opposed to the user importing one. */
  managed: boolean;
  /** Recorded for a managed installation; `null` for an imported or pre-0.9.4 one. */
  provenance: CEProvenance | null;
}

export interface TableStatus {
  sha256: string;
  filename: string;
  size: number;
  table_version: string | null;
  has_lua: boolean;
  has_auto_assembler: boolean;
  has_embedded_files: boolean;
  /** A designed window the table carries; see `TableInspection.has_forms`. */
  has_forms?: boolean;
  executable_content: boolean;
  entry_count: number;
  blob_path: string;
  available: boolean;
  schema_version: number;
  origins: TableOrigin[];
  /**
   * When these bytes first arrived on this device, UTC.
   *
   * A downloaded table also carries the date in its origin's `retrieved_at`,
   * and that is the one a row shows, because it names the source it came from
   * in the same breath. This is what a table opened from a file has instead,
   * and it is what a table imported before arrival was tracked does not have.
   */
  imported_at?: string | null;
  /**
   * Whether these stored bytes carry the table's own `<Signature>`.
   *
   * Three states, and the third is why this is not a plain boolean: `true` is a
   * table this Cheat Engine refuses to open, `false` is one it will read, and
   * absent is a record written before the store read the question. A row says
   * nothing where nothing is known rather than calling a signed table unsigned;
   * the backend fills the missing answers in from the bytes at startup.
   */
  has_signature?: boolean | null;
  /**
   * Where CE Decky made these bytes from, for a table it derived itself.
   *
   * Absent for every table a user brought here, which is nearly all of them. A
   * derived table is ordinary in every other way - its own digest, its own
   * inspection, its own consent - and deliberately carries no origin, because
   * no provider served these bytes.
   */
  derived_from?: TableDerivation | null;
}

/**
 * What stopping the Cheat Engine this plugin owns did.
 *
 * `quiesce` is what the session was asked to do to itself first, and it is a
 * record rather than a decision: the stop proceeds whatever it says. Absent
 * where there was no session to ask, and `asked: false` where there was one and
 * it could not be reached.
 */
export interface StopResult {
  stopped: boolean;
  operation: CELaunchStatus | null;
  recovered: boolean;
  quiesce?: StopQuiesce | null;
}

/** What the running session managed to switch off before it was stopped. */
export interface StopQuiesce {
  asked: boolean;
  reason?: string | null;
  /** How many records the bridge put down. Null where it never answered. */
  records_put_down?: number | null;
  /**
   * The records it could not, by MemoryRecord ID.
   *
   * These are the cheats left switched on in a game that is about to lose the
   * Cheat Engine that could have switched them off, which is the one outcome
   * worth telling the user about: only restarting the game clears them.
   */
  records_unsettled?: string[];
  /**
   * Whether the bridge answered this quiesce at all.
   *
   * False is not an empty list of cheats left on: it is not knowing. The stop
   * goes ahead without the answer, so what is still patched into the game
   * outlives the Cheat Engine that could have undone it, and the user is told
   * to restart the game exactly as they are when a cheat is named.
   */
  answered?: boolean | null;
  /**
   * Whether this game was established to have been put back.
   *
   * True for a walk that finished with nothing left switched on, and for a game
   * that has exited, which took every patch with it. False is every other
   * outcome alike: an answer that never came, an address list that could not be
   * read, a bridge that stopped answering while the game is still running. The
   * panel tells the user to restart the game for all of them, because what they
   * have in common is that nobody can say what the game is holding.
   */
  cleanup_confirmed?: boolean | null;
  elapsed_ms?: number;
}

/**
 * Whether a game's own program holds the byte patterns one table scans for.
 *
 * More answers than two. `missing` is a pattern that was looked for and was not
 * found, and `proven_missing` is the part of that which is proof rather than an
 * absence from the one file this could read. `not_checked` is a pattern nothing
 * was established about - one looked for in another of the game's files, one
 * looked for between two addresses in the running game, one with no literal
 * first byte to find, one a spent budget did not reach - and it is deliberately
 * not `present`. `reason` is set where the check did not run at all, and then
 * nothing else here says anything.
 */
export interface TableScanCheck {
  /** What was searched. `file` is the game's program on disk. */
  source: string;
  present: string[];
  missing: string[];
  /**
   * The subset of `missing` whose absence was proved, rather than not found.
   *
   * A script can ask Cheat Engine to search the whole running game, and this
   * check reads files: a pattern it did not find in the program can still be in
   * something the game loads. Those stay in `missing`, because not finding a
   * pattern is worth saying, and out of this, because only this may be called a
   * cheat that will not work, and only this may have code removed for it.
   */
  proven_missing?: string[];
  /**
   * Patterns the check saw match in more than one place.
   *
   * A floor and never a ceiling: proving a pattern unique costs a read of the
   * whole program for every pattern, so a name that is absent from this list is
   * one nothing is claimed about.
   */
  ambiguous: string[];
  not_checked: Array<{ name: string; reason: string }>;
  elapsed_ms: number;
  reason: string | null;
  /**
   * How many byte patterns the table's Auto Assembler scripts declare where the
   * static reader can read them. A scan a script builds in Lua is not counted,
   * so zero is not a table that scans for nothing.
   */
  patterns?: number;
  /**
   * Whether a copy without the hooks of what is missing is one the backend can
   * prove. `null` means nobody asked, because nothing is missing or nothing was
   * searched, and it may never be read as a repair that was refused.
   */
  repairable: boolean | null;
}

/**
 * The exact table a derived one came from, and what CE Decky did to it.
 *
 * One record for one press: a table that was both signed and scanning for a
 * pattern this build of the game does not hold is repaired in a single step, so
 * `transforms` is what was applied, in order. `scans` are the patterns whose
 * hooks went, and `orphaned` names the cheats that were reached through them
 * and are not in this copy - the cost, which the copy's own Review states
 * before the consent for it is given.
 */
export interface TableDerivation {
  sha256: string;
  transforms: string[];
  scans: string[];
  orphaned: string[];
}

export interface TableOrigin {
  provider: string;
  artifact_id: string;
  topic_id: string;
  source_page: string;
  original_filename: string;
  retrieved_at: string;
  advertised_sha256: string | null;
  /**
   * Which table inside the artifact this is, for archives only.
   *
   * The advertised digest identifies the bytes the provider served, which for
   * an archive is the archive - and one archive can hold several tables, so it
   * only stands for this table when the import had no choice to make. Absent
   * from an origin recorded before this was tracked, and from a direct `.CT`.
   */
  member_path?: string;
  member_count?: number;
  /**
   * The release the provider advertised for these exact bytes, which is what
   * search offered them under. Absent from an origin recorded before this was
   * tracked, and from any import the provider gave no version for.
   */
  version?: string;
}

export interface ArchiveMember {
  path: string;
  size: number;
  packed_size: number | null;
  encrypted: boolean;
  format: string;
}

export interface TableSourceInspection {
  format: string;
  members: ArchiveMember[];
}

export interface TableControl {
  id: number | null;
  description: string;
  /** What the table calls this record and the groups above it, for showing only. */
  path: string[];
  /**
   * Where the record sits, one token per level: an equal prefix is the same
   * record and nothing else. Two siblings may share a name, so every decision
   * about which record encloses which is taken from this, never from `path`.
   */
  structure: string[];
  variable_type: string | null;
  kind: "group" | "script" | "dropdown" | "value";
  group_header: boolean;
  has_assembler_script: boolean;
  dropdown_values: [string, string][];
  dropdown_read_only: boolean;
  /**
   * The key that switches this record on, when the table says it is either on
   * or off: by a two-entry list of its own or borrowed, by being one bit, by
   * the code that reads it, or by its name.
   *
   * Set, the record is drawn as a plain switch: no list, no field, and the
   * toggle writes this key for on and `switch_off_value` for off.
   */
  switch_on_value: string | null;
  /**
   * The key that switches it off, set whenever `switch_on_value` is. Absent
   * from an inspection made before a record without a list could be a switch,
   * where it is the other entry of the two.
   */
  switch_off_value?: string | null;
  /** What said so. Absent with `switch_off_value`. */
  switch_source?: "list" | "link" | "bit" | "code" | "name" | null;
  /**
   * What the enclosing script declares this record's address to hold, where the
   * address is a symbol that script allocates and the declaration can be read.
   *
   * It says what the table does on its own, before anybody chooses anything: a
   * flag declared at its on value is one the script switches on by itself.
   */
  declared_default: string | null;
  /**
   * Whether writing this cheat's off value is something the table's own code
   * was read and found to survive.
   *
   * A script gates each patch behind a flag of its own, and switching a cheat
   * off is writing that flag. One real table's hook turns a pointer into an
   * offset, tests the flag, and on the branch taken when the flag is off hands
   * the game back the offset, which kills it minutes later. False covers both
   * "this cannot be switched off safely" and "the reader could not follow that
   * code", and nothing is written on the user's behalf for either.
   */
  switch_off_is_safe?: boolean;
  /**
   * The script whose start brings `declared_default` with it: the nearest
   * script declaring it above the record, or, for a flag the table files
   * outside it, the one script allocating its address. Absent where the
   * inspector could attribute it to no script, and from an older inspection.
   */
  owner_script_id?: number | null;
  /**
   * The memory this record stands in, where another record of the table stands
   * in some of the same: the symbol, and the first and last bit from it.
   */
  storage?: [string, number, number] | null;
  /**
   * The record only attaches Cheat Engine to the game and changes nothing in
   * it. Table machinery rather than a cheat, so it is listed with the scripts.
   * Absent from an inspection made before this was recognised.
   */
  attach_only?: boolean;
  /**
   * A script that, switched on by itself, provably changes nothing the game
   * runs until a record inside it is set: it records a pointer, or its own
   * switches all start off. Machinery when it holds a record, so it is
   * listed with the scripts. Absent from an inspection made before this was read.
   */
  inert_alone?: boolean;
}

export interface TableInspection {
  sha256: string;
  table_version: string | null;
  total_entries: number;
  has_lua: boolean;
  /**
   * A designed window stored in the table itself. Cheat Engine instantiates it
   * when the table is opened and its controls carry Lua handlers, so such a
   * table runs code and puts a window on screen while carrying no `<LuaScript>`
   * at all. Absent from an inspection made before this was recognised.
   */
  has_forms?: boolean;
  /**
   * The table carries a `<Signature>` element.
   *
   * Cheat Engine refuses a signed table by returning false from its own load,
   * with no dialog and nothing in its log: every one of the 16 signed tables
   * this project has put in front of this Cheat Engine was refused, across 8
   * distinct public keys and table versions 29 to 52. It refuses nothing here
   * and is stated at Review as the fact it is. Absent from an inspection made
   * before this was read.
   */
  has_signature?: boolean;
  /**
   * How many byte patterns this table's scripts scan for.
   *
   * The patterns themselves stay in the backend: what a screen needs is how
   * many there are and which of them a check could not find in the game, and a
   * sixty-byte pattern per record is not something the panel decides with.
   * Absent from an inspection made before this was read.
   */
  scan_count?: number;
  /**
   * Labels this had to remove an invisible or bidirectional character from, and
   * values it could not carry. Both used to refuse the whole table; measured
   * across 82 FearLess tables, four were lost that way. Absent from an
   * inspection made before either was counted.
   */
  sanitized_labels?: number;
  dropped_values?: number;
  /**
   * Whole value lists too large to carry.
   *
   * Counted apart from the values, because one of them is one picker gone from
   * a record rather than one value: the list this was added for holds 6508.
   */
  dropped_value_lists?: number;
  has_auto_assembler: boolean;
  embedded_files: number;
  process_candidates: string[];
  controls: TableControl[];
  ambiguous_record_ids: number[];
  unsupported_record_id_count: number;
  /**
   * The off key the backend allows a bulk switch-off to write, per record: the
   * rule Stop CE uses, which knows which flags a script allocates and leaves
   * out one whose off write was not proven safe. Absent from an older backend,
   * which leaves every switch released rather than written.
   */
  switch_off_values?: [number, string][];
  /**
   * The on/off records standing in memory one of the table's scripts
   * allocates, which nothing but a cheat reads. Any other one holding its on
   * value may be the game's own state. Absent from an older backend.
   */
  script_switch_ids?: number[];
}

/**
 * An inspection as the backend sends it. Thousands of records can borrow one
 * list, so a borrowed list is sent once and each record names it by index.
 */
export interface SentTableInspection extends Omit<TableInspection, "controls"> {
  controls: (TableControl & { dropdown_list?: number })[];
  dropdown_lists?: [string, string][][];
}

export interface StartupPreference {
  record_id: number;
  active: boolean | null;
  value: string | null;
}

export interface ConfiguredValue {
  record_id: number;
  value: string;
}

export interface GameProfile {
  app_id: number;
  name: string;
  is_shortcut: boolean;
  table_sha256: string | null;
  target_process: string | null;
  execution_consent_sha256: string | null;
  startup: StartupPreference[];
  pinned: number[];
  previous_table_sha256: string | null;
  table_history: Record<string, { startup: StartupPreference[]; pinned: number[]; execution_consent: boolean; remembered: StartupPreference[]; configured_values?: ConfiguredValue[] }>;
  table_library: string[];
  autoload_enabled: boolean;
  remembered: StartupPreference[];
  /** Added in profile schema 5; absent only during an overlapping old-backend reload. */
  configured_values?: ConfiguredValue[];
}

export interface PreparedSession {
  session_id: string;
  app_id: number;
  ce_sha256: string;
  table_sha256: string;
  descriptor_path: string;
  descriptor_sha256: string;
  descriptor_md5: string;
  control_path: string;
  status_path: string;
  descriptor_windows_path: string;
  is_shortcut: boolean | null;
}

export interface RuntimeResult {
  generation: number;
  record_id: number | null;
  ok: boolean;
  active: boolean | null;
  value: string | null;
  error: string | null;
  /** Machine-readable bridge failure; absent from bridges before 0.9.0. */
  /**
   * `activation_rejected` means Cheat Engine accepted the change, finished, and
   * the record is still not in the requested state - for a script record, Cheat
   * Engine declining to run it. `target_exited` is the same outcome from a game
   * that had closed by the time the bridge answered. `address_unresolved` is a
   * refused switch-on whose record Cheat Engine resolved to no address at all,
   * and its `error` says which module it could not find where it knows.
   */
  error_code?: "record_missing" | "target_detached" | "address_list_unavailable" | "record_read_failed" | "mutation_failed" | "attach_failed" | "activation_rejected" | "target_exited" | "address_unresolved" | "quiesce_in_progress" | null;
}

export interface RuntimeStatus {
  session_id: string;
  app_id: number;
  ce_sha256: string;
  table_sha256: string;
  descriptor_sha256: string;
  heartbeat_ms: number;
  attached: boolean;
  target_process: string;
  opened_process_id: number;
  address_list_count?: number | null;
  /**
   * Whether the bridge has this session's exact table in Cheat Engine's
   * address list. Absent from a bridge that relied on Cheat Engine opening the
   * table named on its command line, which only happens once its main window
   * is shown - and CE Decky never lets that window map.
   */
  table_load_state?: "loaded" | "pending" | "failed" | null;
  /**
   * Which route opened that table. `approved` is Cheat Engine's own stream
   * overload, which takes the decision to run the table's Lua script as a
   * parameter, so the exact-SHA authorization given in Review is carried into
   * the load and Cheat Engine never asks. `prompted` is the older path form,
   * which asks, and whose question is a modal form nobody can reach over a
   * running game. Absent from a bridge that predates this and before a load has
   * been attempted.
   */
  table_load_route?: "approved" | "prompted" | null;
  table_load_error?: string | null;
  /**
   * `starting` while the bridge is still inside its own synchronous bootstrap,
   * `ready` once it has finished. A `starting` heartbeat is liveness and not
   * readiness: no table is open, nothing is attached and startup has not begun.
   * Absent from a bridge that published nothing at all until it was ready.
   */
  bridge_phase?: "starting" | "ready" | null;
  /**
   * How many times a Cheat Engine window had to be hidden again after the
   * initial suppression. Above zero means CE mapped a window over the running
   * game, which is what takes its audio and controller input.
   */
  window_suppressions?: number | null;
  /**
   * Sweeps that saw a Cheat Engine window and could not put it down. Cheat
   * Engine's own hide helper does not reach a form a table's Lua script
   * created, and a table's Lua script now runs, so a sweep can fail. It counts
   * attempts rather than windows: the sweep runs on a timer, so one window
   * nothing can hide raises it once per tick. Absent while every sweep
   * succeeded, and from a bridge that predates this.
   */
  unsuppressed_sweeps?: number | null;
  /**
   * Whether a Cheat Engine window is over the game right now. The count above
   * only climbs, so it cannot say the screen came back; this is the half that
   * can, and it is what the panel tells the user.
   */
  window_over_game?: boolean | null;
  /**
   * A Cheat Engine window hiding could not reach, dismissed because it was on
   * screen over the game. A message dialog is not one of the forms the sweep
   * enumerates, so it used to sit there unseen while the game lost its picture.
   * Closing it answers it on nobody's authority but ours, which is why the
   * count and the last caption are reported. Absent while nothing has been
   * dismissed, and from a bridge that predates this.
   */
  dialogs_dismissed?: number | null;
  last_dialog?: string | null;
  /**
   * Which call answers "is this window minimized" on this Cheat Engine, or
   * `unavailable`.
   *
   * A game that loses the foreground to Cheat Engine minimizes itself and stays
   * that way once the window is gone. Asking it to come back is only safe for a
   * window that really is minimized, because for a maximized one the same
   * request means "back to windowed size" - so without this the game is left
   * alone, and this is what says why. Absent from a bridge that predates it.
   */
  minimized_query?: string | null;
  /** Proven local-call routes and the last bounded invocation diagnostic. */
  focus_capability?: string | null;
  focus_error?: string | null;
  startup_active_ids?: number[];
  focus_discovery_attempts?: number | null;
  focus_candidates?: number | null;
  focus_attempts?: number | null;
  focus_successes?: number | null;
  focus_reason?: string | null;
  /** Which half of the restore capability failed, when one did. */
  restore_capability?: string | null;
  /** What the refused call said, when one refused. */
  restore_error?: string | null;
  /**
   * Absent from a bridge before 0.9.0.
   *
   * `failed_rolled_back` proves the game was put back; `failed_partial` says an
   * earlier startup action could not be proven undone and may still be applied.
   * A bridge older than this contract reports the undifferentiated `failed`.
   */
  startup_state?: "applied" | "pending" | "failed" | "failed_rolled_back" | "failed_partial" | null;
  /**
   * Monotonic startup progress, independent of the bounded result list.
   *
   * Every startup result carries generation 0 and the bridge keeps only the
   * most recent 128, so counting results stops growing on a large plan while
   * the bridge is still advancing. Absent from a bridge before this contract.
   */
  startup_completed?: number | null;
  startup_total?: number | null;
  results: RuntimeResult[];
  processes: [number, string][];
}

export interface RuntimeEnvelope {
  prepared: PreparedSession | null;
  status: RuntimeStatus | null;
  /** `null` when the mutable control log cannot be parsed, so no batch may be issued. */
  next_generation: number | null;
  /**
   * The highest generation the bridge has answered, `0` for none; `null` or
   * absent without a status. The live writer refuses a batch that does not
   * start right after it, so a gap below `next_generation` is an earlier batch
   * Cheat Engine is still working through.
   */
  answered_generation?: number | null;
  status_age_ms: number | null;
  status_fresh: boolean;
  status_clock_skew: boolean;
  /** The heartbeat exists but does not parse: an unknown bridge state, not an absent one. */
  status_unreadable?: boolean;
  session_current: boolean;
  session_stale_reason: string | null;
  /** Set when this game's current session state cannot be read and needs repair. */
  session_state_reason?: string | null;
  connected: boolean;
  terminal_reason?: string | null;
}

export interface ArtifactResolution {
  provider: string;
  artifact_id: string;
  artifact_sha256: string;
  table_sha256: string;
}

export interface PluginStatus {
  table_compatibility?: { schema: number; entries: CompatibilityEvidence[]; reason: string | null };
  artifact_resolutions?: { schema: number; entries: ArtifactResolution[]; reason: string | null };
  version: string;
  user_home: string;
  managed_root: string;
  settings_dir: string;
  log_dir: string;
  log_file: string;
  sevenzip: string | null;
  ce: CEStatus;
  tables: TableStatus[];
  profiles: GameProfile[];
  config_state_reason: string | null;
  table_state_reason: string | null;
  table_catalog_errors?: Array<{ path: string; error: string }>;
  profile_state_reason: string | null;
  update?: PluginUpdateState;
  preferences?: PanelPreferences;
  features: Record<string, boolean>;
}

/** Whether the mascot is drawn on the home panel. Durable, and on by default. */
export interface PanelPreferences {
  mascot_visible: boolean;
}

/** One update this device is downloading, verifying or installing. */
export interface PluginUpdateOperation {
  operation_id: string;
  /**
   * `installing` is the point of no return, and the panel treats it as one.
   *
   * Decky replaces this plugin from there, which stops the backend that would
   * answer the next poll: nothing after that state is reported to this frontend
   * at all, and what happened is read from the durable record by the panel that
   * loads after the interface restarts.
   */
  state: "checking" | "downloading" | "installing" | "failed" | "cancelled";
  version: string | null;
  message: string;
  error: string | null;
}

/** What the last update did, as the backend that loaded afterwards read it. */
export interface PluginUpdateResult {
  version: string | null;
  ok: boolean;
  error: string | null;
  /** Where the verified archive was left for a manual install, when one failed. */
  archive_kept_at: string | null;
  at: number | null;
  /** Null when the attempt was settled by the version running and its runner has not said. */
  restart_requested: boolean | null;
  /** What was seen of Decky's loader when it was the reason the updater stopped asking it anything. */
  loader_incident?: string | null;
}

/**
 * A verified release this device is holding for a manual install.
 *
 * Its own fact rather than part of the last outcome: an attempt that fails
 * before it downloads anything is newer news and replaces that outcome, while
 * this file is still on the device and still the only thing a user can install
 * by hand. It is named only while the bytes at that path are provably the
 * release it says.
 */
export interface PluginUpdateRecovery {
  attempt: string | null;
  version: string | null;
  sha256: string;
  path: string;
}

export interface PluginUpdateState {
  current_version: string;
  auto_check: boolean;
  latest_version: string | null;
  update_available: boolean;
  checked_at: number | null;
  last_error: string | null;
  page_url: string;
  /**
   * What the offered release says it changes, as its reviewed notes wrote it,
   * and whether the record had to cut them. Only beside an offer.
   */
  release_notes?: string | null;
  release_notes_truncated?: boolean;
  last_result: PluginUpdateResult | null;
  recovery: PluginUpdateRecovery | null;
  /** Whether this device has an interpreter the detached installer can run. */
  install_supported: boolean;
  /**
   * Whether the running Decky is a release known to go wrong while replacing
   * an installed plugin, which the confirmation warns about. Optional because
   * a backend older than 0.9.36 never sends it.
   */
  loader_replace_defect?: boolean;
  checking: boolean;
  operation: PluginUpdateOperation | null;
}

export interface SelfTestCheck {
  name: string;
  ok: boolean;
  detail: string;
  blocking: boolean;
}

export interface SelfTestResult {
  ok: boolean;
  checks: SelfTestCheck[];
}

export interface ManagedCECapability {
  schema: number;
  mode: "managed_install" | "import_existing_only" | string;
  managed_install_available: boolean;
  release_manifest_loaded: boolean;
  network_download_enabled: boolean;
  native_extraction_enabled: boolean;
  reason: string;
  release: {
    visible_version: string;
    artifact_filename: string;
    sha256: string;
    size: number;
    reviewed_at: string;
    rediscovery_available: boolean;
  } | null;
  operation: ManagedCEInstallStatus | null;
}

export interface ManagedCEInstallStatus {
  operation_id: string;
  state: "downloading" | "extracting" | "verifying" | "completed" | "failed" | "cancelled" | string;
  progress: number | null;
  message: string;
  error: string | null;
  installed: { executable: string; root: string; sha256: string; size: number } | null;
  /** Present once acquisition has settled which route produced the artifact. */
  provenance: CEProvenance | null;
}

export interface ManagedCECompletion {
  executable: string;
  root: string;
  sha256: string;
  size: number;
  completed_now: boolean;
}

export interface ProtonToolIdentity {
  tool_id: string;
  name: string;
  path: string;
  proton_sha256: string;
  source: string;
}

export interface GameContainerObservation {
  app_id: number;
  running: boolean;
  pids: number[];
  compat_data_path: string | null;
  steam_client_install_path: string | null;
  wine_prefix: string | null;
  compat_tool_paths: string[];
  /** Windows .exe basenames this game's own processes are running right now. */
  windows_executables?: string[];
  /** When each of those was started, in wall-clock seconds; absent where it could not be read. */
  windows_executable_started?: Record<string, number>;
  /** The executable Steam asked Proton to run for this game, observed in its own process table. */
  launch_executable?: string | null;
  /** `SteamAppId` values the game's processes carry besides its own library AppID. */
  declared_steam_app_ids?: number[];
  conflicting_compat_data_paths: string[];
  conflicting_steam_client_install_paths: string[];
  conflicting_wine_prefixes: string[];
  scanned: number;
  reason: string | null;
}

export interface CompatDataResolution {
  app_id: number;
  state: "resolved" | "missing" | "ambiguous" | "unsafe" | string;
  compat_data_path: string | null;
  candidates: string[];
  unsafe_paths: string[];
}

export interface CELaunchStatus {
  operation_id: string;
  mode: "self_test" | "attached" | string;
  app_id: number | null;
  session_id: string;
  state: "starting" | "running" | "connected" | "stopped" | "failed" | "cancelled" | string;
  message: string;
  error: string | null;
  started_at: number;
  plan: {
    mode: string;
    app_id: number | null;
    tool_id: string;
    tool_name: string;
    tool_path: string;
    proton_sha256: string;
    verb: string;
    compat_data_path: string;
    steam_client_install_path: string;
    executable: string;
    ce_sha256: string;
    argv: string[];
    env_overrides: string[][];
    descriptor_windows_path: string;
    descriptor_sha256: string;
    table_windows_path: string;
    table_sha256: string;
    session_id: string;
  };
  game: GameContainerObservation | null;
  bridge: {
    session_id: string;
    descriptor_sha256: string;
    table_sha256: string;
    attached: boolean;
    target_process: string;
    opened_process_id: number;
    process_count: number;
    heartbeat_ms: number;
  } | null;
  pid: number | null;
  pgid: number | null;
  exit_code: number | null;
  log_tail: string;
}

export interface OwnedLaunchRecord {
  schema: number;
  app_id: number;
  session_id: string;
  pid: number;
  pgid: number;
  tool_id: string;
  executable: string;
  descriptor_windows_path: string;
  descriptor_sha256: string;
  started_at: number;
}

/**
 * What may not start in one game until the run of it going now is over, as the
 * backend answers it. It keeps these on disk and lifts one only on proof that
 * the run has ended, so the panel reads them rather than keeping its own.
 */
export interface GameRunHolds {
  /** A stop ended Cheat Engine without proving the game clean; every start is refused. */
  dirty: { since: number; unsettled: number } | null;
  /** The user stopped Cheat Engine in this run; Auto-load does not start it again. */
  autoload_held: boolean;
  /**
   * The record of held games could not be read, which refuses every start, or
   * could not be saved, which a reload would forget. Absent from a backend
   * before this field.
   */
  error?: string | null;
  /** The record could not be read, so every start in every game is refused until it is cleared. */
  unreadable?: boolean;
}

/**
 * What a memory warning says about Cheat Engine and the device.
 *
 * Sizes are MiB and the rate MiB an hour, each `null` where the backend could
 * not read it; the rate is negative while Cheat Engine gives memory back.
 */
export interface CEMemoryFigures {
  ce_mib: number | null;
  grown_mib: number | null;
  rate_mib_per_hour: number | null;
  available_mib: number | null;
  available_percent?: number | null;
  total_mib: number | null;
  minutes_left: number | null;
}

/**
 * One level of the memory warning, as the backend decided it, with the figures
 * it was decided on. Said once per level per launch: `warning` while there is
 * still time, `critical` once the device itself is short.
 */
export interface CEMemoryWarningLevel extends CEMemoryFigures {
  level: "warning" | "critical";
}

/** A live owned launch's memory, as far as the panel reads it. */
export interface CEMemoryLive {
  session: string;
  /** The full session, which a warning's actions are bound to. */
  session_id?: string;
  app_id: number;
  warnings?: CEMemoryWarningLevel[];
  /** The warning's figures as of the latest measurement. */
  current?: CEMemoryFigures | null;
}

export interface CELaunchCapability {
  schema: number;
  /** For the game asked about; absent from a backend before holds, and for no game. */
  run_holds?: GameRunHolds | null;
  modes: string[];
  self_test_prefix: string;
  operations: CELaunchStatus[];
  game: GameContainerObservation | null;
  compat_data: CompatDataResolution | null;
  proton_tools: ProtonToolIdentity[];
  reason: string | null;
  observed_proton_tool: ProtonToolIdentity | null;
  observed_proton_reason: string | null;
  ce_executable_sha256: string | null;
  ce_ready: boolean;
  recovered: OwnedLaunchRecord | null;
  recovery_error: string | null;
  /** Set when a recovered Cheat Engine is running a bridge this build replaced. */
  recovered_bridge_mismatch?: string | null;
  /** Each owned launch's memory; absent from a backend before it was measured. */
  memory?: { live: CEMemoryLive[] } | null;
  /** Every game currently holding a CE Decky-owned Cheat Engine, at launcher scope. */
  owned_launch_owners: Array<{ app_id: number; state: string; recovered: boolean }>;
  /** Set when that inventory is incomplete, so the backend still treats ownership as held. */
  ownership_state_error?: string | null;
}

export interface ProviderDefinition {
  provider: string;
  provider_display_name: string;
  priority: number;
  enabled_by_default: boolean;
  adapter_kind: string;
  network_state: "target_gate" | string;
  /** A download from this source begins with a wait it serves out itself. */
  serves_download_wait?: boolean;
}

export interface CatalogResult {
  search_id?: string;
  provider: string;
  provider_display_name: string;
  topic_id: string;
  artifact_id: string;
  table_title: string;
  filename: string;
  version: string | null;
  size_bytes: number | null;
  source_page: string;
  download_mode: string;
  match_score: number;
  provider_rank: number;
  author: string | null;
  posted_at: string | null;
  download_count: number | null;
  notes: string | null;
  stale: boolean;
  advertised_sha256: string | null;
  password_required: boolean;
}

export interface CatalogSearchOutcome {
  search_id?: string;
  results: CatalogResult[];
  failures: Array<{ provider: string; error: string; handoff_url?: string | null }>;
  /** Every source that was searched, including ones that returned nothing. */
  sources?: ProviderSearchSummary[];
  stale: boolean;
}

/** What one source is doing while a search is still running. */
export interface TableSearchSource {
  provider: string;
  name: string;
  state: "running" | "done" | "failed" | "off";
  /** What it is doing right now, in the words the panel shows. */
  stage: string | null;
}

/**
 * The search running right now, for the screen that is waiting on it.
 *
 * A search is tens of seconds of somebody else's network, and the panel could
 * say only how long it had been waiting. This is read separately from the
 * search itself, because the search answers once and that is the moment this
 * stops being of any use.
 */
export interface TableSearchProgress {
  schema: number;
  running: boolean;
  elapsed_ms: number;
  sources: TableSearchSource[];
}

export interface AcquisitionStatus {
  resolved_table_sha256?: string | null;
  failure_cause?: BlockedTableCause | null;
  acquisition_id: string;
  provider: string;
  artifact_id: string;
  filename: string;
  state: "waiting_provider" | "downloading" | "browser_handoff" | "ready_to_import" | "needs_selection" | "imported" | "failed" | "cancelled";
  error: string | null;
  bytes_received: number;
  expected_bytes: number | null;
  provider_wait_seconds: number | null;
  /**
   * Why the acquisition is waiting: `preparing` is the provider's own countdown
   * before it hands over a link, `rate_limited` is the provider refusing for
   * now and being given time to stop, and `busy` is a provider that serves one
   * download at a time saying it is already serving this client another. None
   * of the three is the same thing to be told, and `busy` restarts a countdown
   * that has just run out, which reads as the dialog beginning again for no
   * reason at all unless it says why.
   */
  provider_wait_reason?: "preparing" | "rate_limited" | "busy" | null;
  source_page: string | null;
  inspection: TableSourceInspection | null;
  imported: TableStatus | null;
  execution_consent: false | null;
  /** The bytes arrived intact and are still not a usable Cheat Engine table. */
  artifact_rejected?: boolean;
}


export interface ProviderSearchPlan {
  aliases: string[];
  queries: string[];
  providers: ProviderDefinition[];
  /** Provider IDs left out of the plan because the user switched them off. */
  switched_off?: string[];
  network_enabled: boolean;
  requires_target_validation: true;
}

export interface ProviderCandidateInput {
  title: string;
  provider_trust?: number;
  platform_tags?: string[];
  has_artifact?: boolean;
  provider_id?: string | null;
  release_year?: number | null;
}

export interface ProviderMatchBreakdown {
  confidence: number;
  exact: number;
  chars: number;
  tokens: number;
  trigrams: number;
  prefix: number;
  acronym: number;
  numeric_conflict: boolean;
  request_penalty: number;
  platform_bonus: number;
  matched_query: string;
  matched_candidate: string;
  year_conflict: boolean;
  year_uncertain: boolean;
  qualifier_conflict: boolean;
}

export interface ProviderMatchDecision {
  action: "auto" | "ask" | "reject";
  reason: string;
  ranked: Array<{
    candidate: {
      title: string;
      provider_trust: number;
      platform_tags: string[];
      has_artifact: boolean;
      provider_id: string | null;
      release_year: number | null;
    };
    match: ProviderMatchBreakdown;
  }>;
}

export interface ProviderDiagnosticsEntry {
  state: string;
  /** Historical state for a provider absent from the current registry. */
  retired?: boolean;
  counters: {
    searches: number;
    results: number;
    downloads_succeeded: number;
    downloads_failed: number;
    bytes_downloaded: number;
    /**
     * A rate limit an artifact download waited out and then recovered from. It
     * is not a failed download and is never counted as one, but a provider that
     * throttles every transfer is invisible without it. Absent from diagnostics
     * written before it was counted.
     */
    downloads_throttled?: number;
    errors: number;
    /**
     * Rows this provider served because another provider's page named an exact
     * page on it. Counted apart from `searches`, because no search of this
     * provider ran. Absent from diagnostics written before it was counted.
     */
    linked_reads?: number;
    /**
     * What a provider published that could not be read. `parse_degraded` lost
     * description or a single row while tables stayed obtainable;
     * `parse_failed` is a page that could not be read at all. Absent from
     * diagnostics written before they were counted.
     */
    parse_degraded?: number;
    parse_failed?: number;
  };
  last_http_status: number | null;
  last_latency_ms: number | null;
  last_error: string | null;
  cooldown_until_epoch_s: number;
  /** How long the last recovered rate limit cost, in seconds. */
  last_throttle_wait_s?: number | null;
}

export interface ProviderDiagnosticsSnapshot {
  schema: number;
  providers: Record<string, ProviderDiagnosticsEntry>;
}

/**
 * One table source the user can switch, and what it has actually been doing.
 *
 * The registry, the user's own choice and the provider's diagnostics arrive
 * together because the screen offering the switch is the screen that has to
 * justify it: a source is switched off after it has been seen failing, and that
 * evidence is the counters below.
 */
export interface ProviderSourceStatus {
  provider: string;
  provider_display_name: string;
  priority: number;
  /** `search` runs a query of its own; `linked_source` is only ever followed. */
  discovery: string;
  /**
   * Whether another source's page can name an exact page on this one and have
   * it read. Not implied by `discovery`: GitHub is searched and is also named
   * this way, while The Cheat Script and VGTimes are searched and named by
   * nobody, so the screen cannot claim both routes for every searched source.
   */
  linked_target: boolean;
  enabled: boolean;
  /**
   * Null when this source has never been asked for anything. Nothing recorded
   * and everything recorded as zero are different facts, and a row that shows
   * them alike cannot say which sources have actually been tried.
   */
  state: string | null;
  counters: ProviderDiagnosticsEntry["counters"] | null;
  last_error: string | null;
  last_http_status: number | null;
  last_latency_ms: number | null;
  last_throttle_wait_s?: number | null;
  /**
   * The last few failures counted in `counters.errors`, newest first, with
   * their reasons. A success clears `last_error` and never these. Absent from a
   * backend that predates them.
   */
  recent_errors?: ProviderRecentError[];
  /** Whole seconds the provider itself asked to be left alone for, or 0. */
  cooldown_seconds: number;
}

export interface ProviderRecentError {
  /** Epoch seconds. */
  at: number;
  kind: "search" | "download" | "background" | "linked";
  http_status: number | null;
  error: string;
}

export interface ProviderSourcesSnapshot {
  schema: number;
  sources: ProviderSourceStatus[];
  enabled_count: number;
  total: number;
  updated_at: number | null;
  /** Why the record of switched-off sources could not be read, when it could not. */
  selection_reason: string | null;
  /** Why the provider counters are missing, when they are. */
  diagnostics_reason: string | null;
}

export interface ManagedDirectory {
  key: string;
  label: string;
  path: string;
  purpose: string;
  exists: boolean;
  file_count: number;
  total_bytes: number;
  truncated: boolean;
  error: string | null;
}

export interface RemovalReadiness {
  /** What CE Decky has put on disk, directory by directory. */
  directories: ManagedDirectory[];
  profiles_total: number;
  current_session_app_ids: number[];
  /** True while a Cheat Engine process CE Decky owns is still executing. */
  live_owned_launch: boolean;
  session_errors: Array<{ app_id: number; error: string }>;
  session_corrupt_entries: number;
  profile_state_error: string | null;
  session_inventory_error: string | null;
  blockers: string[];
  can_delete_managed_data: boolean;
  managed_root: string;
  requires_target_validation: boolean;
}

/** The three scopes the panel offers for deleting plugin data on disk. */
export type ManagedDataScope = "cache" | "setup" | "all";

export interface ManagedDataRemoval {
  key: string;
  label: string;
  removed_files: number;
  removed_bytes: number;
  error: string | null;
}

export interface ManagedDataDeletion {
  scope: ManagedDataScope;
  deleted: ManagedDataRemoval[];
  /** Directories that could not be cleared. The rest of the deletion still happened. */
  failed: ManagedDataRemoval[];
  /**
   * The report re-read after deletion, so the panel never shows stale sizes.
   *
   * Null when that read failed. It happens after the files are already gone, so
   * raising there would report a committed deletion as one that never ran.
   */
  readiness: RemovalReadiness | null;
  /** Why the post-deletion report is missing, when it is. */
  readiness_error?: string | null;
}

export interface DiagnosticsSnapshot {
  uptime_s: number;
  log_path: string;
  version: string;
  storage: { tables: number; table_bytes: number; profiles: number };
  providers: Record<string, ProviderDiagnosticsEntry>;
  /** The sources the user switched off, so a counter of zero can be read correctly. */
  provider_selection?: {
    schema: number;
    disabled: string[];
    updated_at: number | null;
    reason: string | null;
  };
  fearless_index: FearlessIndexStatus;
  sessions: SessionInventory;
  config_state_error: string | null;
  table_state_error: string | null;
  table_catalog_errors: Array<{ path: string; error: string }>;
  profile_state_error: string | null;
  provider_state_error: string | null;
  session_state_error: string | null;
  capabilities: Record<string, boolean>;
}

/**
 * Where the collected support archive was written, and what it does not hold.
 *
 * `notes` is the part worth reading: every file the collector could not take
 * appears there with its reason, and an unreadable state file is very often the
 * defect being reported rather than a flaw in the collection.
 */
export interface SupportBundleResult {
  schema: number;
  /** Absolute path of the archive, which is what the user is shown. */
  path: string;
  filename: string;
  size_bytes: number;
  member_count: number;
  uncompressed_bytes: number;
  /**
   * Why a member is missing, or why an included one holds less than the whole.
   *
   * `kind` separates those: `omitted` is the only one that means the archive
   * does not carry something it could have. `truncated` and `partial` are both
   * in the archive and both readable, and counting either as something that
   * could not be collected made a healthy bundle look damaged. `partial` was
   * added to the collector without being added here, and the panel then counted
   * it, which is exactly the reading this field exists to prevent. `absent` is
   * nothing to collect: a device that has never launched Cheat Engine has no
   * launch logs and a plugin just reloaded has no log file yet, and a healthy
   * Steam Deck reported both of those as items it could not collect.
   */
  notes: Array<{ member: string; reason: string; kind: "omitted" | "truncated" | "partial" | "absent" } & Record<string, unknown>>;
  /** Older bundles removed to keep the home directory from filling up. */
  removed_older_bundles: string[];
}

/**
 * What one installed game's own files hold, read only.
 *
 * The weakest of the three sources of a target process, and the only one that
 * exists before the game has ever run: a table that names no process, for a
 * Steam game that is not running, otherwise leaves the Review screen with no
 * candidate and its one press disabled. It says what is there and how deep it
 * is; nothing in it claims which executable owns the game's memory.
 */
export interface GameExecutable {
  name: string;
  /** Where it sits under the install directory; `""` is the root itself. */
  directory: string;
  depth: number;
  size_bytes: number;
  /** Steam itself starts this for this game, rather than a walk having found it. */
  declared: boolean;
  /** What Steam calls this launch option, where it calls it anything. */
  description: string | null;
}

export interface GameExecutableListing {
  schema: number;
  app_id: number | null;
  install_dir: string | null;
  executables: GameExecutable[];
  /** The walk stopped at its own bound; what came back is still what it found. */
  truncated: boolean;
  /** Where this list came from: Steam's own record, or a walk of the folder. */
  source: "steam" | "files" | null;
  /** Why Steam's own record did not answer, when the walk is what did. */
  declared_reason: string | null;
  /** Why there is nothing, said in the user's terms. `null` when there is. */
  reason: string | null;
  /**
   * The same answer in one word, for a screen deciding what to offer.
   *
   * `no_windows_executable` is the one that means something rather than
   * nothing: the walk completed and this game holds no Windows program at all,
   * which is what a native Linux build looks like and what Cheat Engine has
   * nothing to attach to.
   */
  cause: "libraries_unreadable" | "not_installed" | "ambiguous_library" | "too_many_files" | "unreadable_files" | "executable_too_deep" | "no_windows_executable" | null;
}

/**
 * Which of the account's library entries this device actually holds.
 *
 * Steam's library is an account's rather than a machine's, so a second device
 * lists titles whose files are on the first one. These come from this device's
 * own manifests and its own shortcut store.
 */
export interface LocalLibrary {
  schema: number;
  /** Steam AppIDs whose manifest here says they are fully installed. */
  steam_app_ids: number[];
  /**
   * Of those, the ones Steam declares no way to start: Proton, the runtimes.
   *
   * Not what Steam calls them. It types Half-Life 2's three episodes `Tool` as
   * well, and those are games people cheat in.
   */
  unstartable_app_ids: number[];
  /** Non-Steam shortcuts this device's own `shortcuts.vdf` holds. */
  shortcut_app_ids: number[];
  /** Why the installed list could not be read; `null` when it was. */
  reason: string | null;
  /** Why the shortcut store could not be read; `null` when it was. */
  shortcuts_reason: string | null;
}

export interface SessionInventoryApp {
  app_id: number;
  session_count: number;
  current_session_id: string | null;
  current_error: string | null;
  corrupt_entries: number;
}

export interface SessionInventory {
  apps: SessionInventoryApp[];
  total_sessions: number;
  errors: Array<{ path: string; error: string }>;
}

export interface FearlessIndexStatus {
  status: string;
  error: string | null;
  indexed_pages: number;
  total_pages: number | null;
  indexed_topics: number;
  retry_after_seconds: number | null;
  /** How old a cached listing page may get before it is read again. */
  refresh_age_seconds: number;
  /** When the least recently fetched page was read, once every page is held. */
  fully_refreshed_at: number | null;
  /**
   * When a read of the listing's front last reached what the index already
   * held, so that everything posted in since is in it. Absent from a backend
   * before this field.
   */
  anchored_at?: number | null;
  /** Pages the next background pass owes: never fetched, or aged out. */
  stale_pages: number;
  /**
   * The part of `stale_pages` never read at all: the only pages whose tables a
   * search here cannot find. The rest are in the copy and merely due again.
   * Absent from a backend before this field.
   */
  missing_pages?: number;
  last_refresh_at: number | null;
  last_refresh_pages: number;
}

export interface ProviderSearchSummary extends Partial<FearlessIndexStatus> {
  provider: string;
  provider_display_name: string;
  results: number;
  status: string;
  error: string | null;
}

/** Why an update may not replace CE Decky now, as the backend's own start check answers it. */
export interface UpdateBlocker {
  blocked: boolean;
  kind: "stop_in_progress" | "owned_launch" | "game_running" | "running_state_unavailable" | null;
  /** The sentence the press is told, or null where nothing blocks it. */
  reason: string | null;
}

export interface RunningAppIdObservation {
  available: boolean;
  app_ids: number[];
  scanned: number;
  reason: string | null;
}

/**
 * One exact table recorded as not working, and what happened when it was tried.
 *
 * Keyed by content, because that is the only identity that survives a provider
 * renaming a file or serving it from a different post. `game_version` is what
 * the game's own executable declared at the time: a table stops working because
 * the game was updated, so the build it was tried against is what dates the
 * record.
 */
/**
 * One readable piece of a table's own code.
 *
 * The index carries no body text at all: one table on this device holds 529 KiB
 * of scripts across 99 records, so the list of what is inside and the reading of
 * any one of them are two separate calls.
 */
export interface TableCodeSection {
  id: string;
  kind: "lua" | "auto_assembler" | "form" | "embedded_file";
  /** The cheat this script belongs to, or what the section is. */
  title: string;
  /** The groups the record sits under, outermost first. */
  path: string[];
  bytes: number;
  lines: number;
  truncated: boolean;
  /** False for an embedded payload, whose bytes are deliberately never sent. */
  readable: boolean;
}

export interface TableCodeIndex {
  schema: number;
  sha256: string;
  size: number;
  sections: TableCodeSection[];
  totals: Record<string, number>;
  /** Every cheat the table declares, groups included, whether or not it runs code. */
  records: number;
  omitted_sections: number;
}

export interface TableCodeBody {
  schema: number;
  id: string;
  kind: TableCodeSection["kind"];
  title: string;
  path: string[];
  lines: string[];
  total_lines: number;
  truncated: boolean;
  /** A line carried an invisible or reordering character, which was removed. */
  sanitized: boolean;
  readable: boolean;
}

/**
 * Why a table is in the not-working record, as the backend recorded it.
 *
 * Four different things, and a user deciding what to do about a row acts on
 * each of them differently: `refused` ran and the cheat came straight back off,
 * `unusable` was never a table at all, `encrypted` is an archive only 7-Zip
 * opens with every member of it locked, and `gone` is the source saying it no
 * longer has the file. `unknown` is the floor for a cause that cannot be read.
 */
export type BlockedTableCause = "refused" | "unusable" | "encrypted" | "gone" | "unknown";

export interface BlockedTable {
  /**
   * What this record is cleared by.
   *
   * The digest where there is one. A row whose file the source says it no
   * longer has never produced bytes, so it is keyed by the provider row itself
   * and carries no digest at all.
   */
  key: string;
  sha256: string | null;
  reason: string;
  filename: string | null;
  app_id: number | null;
  game_name: string | null;
  game_version: string | null;
  /**
   * The release the source advertised for these exact bytes.
   *
   * What tells this record apart from the record of the revision beside it: one
   * post carries every revision of a table and its attachments share a filename
   * and a title, and the file itself is often gone from the device by the time
   * this list is read. `null` where no source stated one; the `.CT` file's own
   * `CheatEngineTableVersion` is never used for it, because that is the version
   * of Cheat Engine's table format rather than of the table.
   */
  table_version: string | null;
  /** Seconds since the epoch. */
  recorded_at: number;
  /**
   * `provider:artifact_id` for every provider row these bytes came from.
   *
   * A search result always has a provider and an artifact ID and only sometimes
   * advertises a content digest, so this is what lets the mark grey the row it
   * was recorded from. Empty for a local import, and absent from an entry
   * written before this was tracked.
   */
  origins?: string[];
  /** Absent from an entry written before the cause was recorded. */
  cause?: BlockedTableCause;
}

export interface BlockedTableList {
  schema: number;
  /** Non-null when the record could not be read; the list is then empty. */
  reason: string | null;
  tables: BlockedTable[];
}


export interface CompatibilityEvidence {
  app_id: number;
  table_sha256: string;
  /** The process this evidence is about. A row without one is not readable evidence and is never published. */
  target_process: string;
  pe_version: string | null;
  steam_build_id: string | null;
  last_working_at: number;
  invalidated: boolean;
  state: "matching" | "retest" | "unknown";
  /**
   * What `state` was decided by. `executable-sha256` is a game whose executable
   * declared no version and had no build ID when the cheat worked, compared by
   * the executable's exact bytes instead. Absent from an older backend, which
   * only ever compared by version and build.
   */
  comparison?: "version-build" | "executable-sha256";
  /** The comparison is still being made in the background; ask again shortly. */
  pending?: boolean;
}
