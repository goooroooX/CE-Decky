-- Does Cheat Engine's own memory grow under a repeated operation?
--
-- Run by `scripts/target_ce_lua_probe.py --sample-rss`, which sets
-- CE_LUA_PROBE_TARGET to the program to open and CE_LUA_PROBE_OUT to the Z:
-- path to write, and records Cheat Engine's resident size once a second from
-- outside: inside Wine `/proc/self` is wineserver, so this probe cannot measure
-- itself. It opens the target and then runs one phase after another from a
-- timer, so Cheat Engine's message loop runs between steps exactly as it does
-- under a table's own timer. Each phase repeats one operation for a fixed time
-- and logs its start and end in wall-clock seconds, which is how its rows in
-- `rss.tsv` are found:
--
-- - `idle`: nothing, the baseline every other phase is read against;
-- - `aa_fail`: switching on an Auto Assembler record whose `{$lua}` block runs
--   and whose `{$asm}` part has no address, so the switch fails and the record
--   stays off. A table that re-runs a script on a timer this way re-assembles
--   it on every tick for the whole session;
-- - `aa_ok`: switching a working Auto Assembler record on and off again;
-- - `procid`: `getProcessIDFromProcessName`, which such a timer also calls;
-- - `query`: reading a record's value, which the bridge does for every row the
--   panel shows;
-- - `exec_local`: `executeCodeLocalEx` on a `user32` function in Cheat
--   Engine's own process, which the bridge's window sweep calls for every
--   window it looks at, once a second for the whole session;
-- - `reopen`: `openProcess` on the process already open, which a table's
--   "is this still the right game" timer does on every tick for as long as the
--   signature it checks for is not found;
-- - `memscan`: one `createMemScan` over the target's main module for a byte
--   pattern it does not hold, destroyed afterwards, which that same timer runs
--   beside the `openProcess`;
-- - `memscan_wide`: the same scan over every executable region of the target
--   rather than its main module, which says whether what a scan keeps grows
--   with what it walks;
-- - `reopen_name`: `openProcess` on the open process by its name rather than
--   its PID, which is how a table's timer calls it;
-- - `reopen_aa`: that reopen followed by the `aa_fail` switch. This is the pair
--   that grows Cheat Engine by megabytes a time, where either alone costs
--   kilobytes;
-- - `reopen_procid` and `reopen_memscan`: the reopen followed by the
--   other two things such a timer does, each on its own;
-- - `table_tick`: one tick of the reported table's game check, verbatim: the
--   `aa_fail` switch, `getProcessIDFromProcessName`, the reopen by name and
--   the scan of the main module;
-- - `tick_noreopen`: the same tick without the reopen, which is what that
--   tick costs once the bridge declines a reopen of the attached process.
--
-- Before the first phase it also reports what `openProcess` returns when it is
-- asked for the process already open, by PID and by name, and, once the idle
-- phase is over, how many times Cheat Engine called the global
-- `onOpenProcess` for those two calls. The bridge's no-op for that case has to
-- answer what Cheat Engine answers.
--
-- `CE_LUA_PROBE_ARG` (the helper's `--probe-arg`) chooses the phases and how
-- long each runs, as `<phase>,<phase>,...[@<seconds>]`; `idle` is always
-- first. Without it the first six run at their own lengths, about three
-- minutes with start-up, which fits the helper's 300-second bound for
-- `--sample-rss`. The report ends with `done` only after the last phase, which
-- is how the helper tells a finished run from one cut short.
--
-- It allocates one byte in the target for the scripts' symbol and writes
-- nothing else to it.

local OUT = os.getenv("CE_LUA_PROBE_OUT")
local TARGET = os.getenv("CE_LUA_PROBE_TARGET") or ""
local TICK_MS = 20
local PER_TICK = 5
local SETTLE_MS = 3000
local PHASES = {
  { name = "idle", ms = 15000 },
  { name = "aa_fail", ms = 30000 },
  { name = "aa_ok", ms = 30000 },
  { name = "procid", ms = 20000 },
  { name = "query", ms = 20000 },
  { name = "exec_local", ms = 45000 },
}
local KNOWN = {
  aa_fail = true, aa_ok = true, procid = true, query = true, exec_local = true, reopen = true, memscan = true,
  memscan_wide = true, reopen_name = true, reopen_aa = true, reopen_procid = true,
  reopen_memscan = true, table_tick = true, tick_noreopen = true,
}
local ARG = os.getenv("CE_LUA_PROBE_ARG") or ""
if ARG ~= "" then
  local names, seconds = ARG:match("^([%w_,]+)@?(%d*)$")
  local chosen = { { name = "idle", ms = 15000 } }
  for name in (names or ""):gmatch("[%w_]+") do
    if KNOWN[name] then chosen[#chosen + 1] = { name = name, ms = (tonumber(seconds) or 45) * 1000 } end
  end
  if #chosen > 1 then PHASES = chosen end
end
-- The slow operations run once a tick rather than five times: one of them can
-- take longer than the tick, and the timer waits for it either way.
local SLOW = {
  reopen = true, memscan = true, memscan_wide = true, reopen_name = true, reopen_aa = true,
  reopen_procid = true, reopen_memscan = true, table_tick = true, tick_noreopen = true,
}
-- The phases that scan the target's main module, and so need it resolved.
local SCANS = {
  memscan = true, memscan_wide = true, reopen_memscan = true, table_tick = true, tick_noreopen = true,
}

local lines = {}
local function flush()
  local f = OUT and io.open(OUT, "w")
  if f then f:write(table.concat(lines, "\n"), "\n"); f:close() end
end
-- Every line reaches the report as it is logged: a step that never returns
-- leaves the last one it reached.
local function log(...)
  local parts = {}
  for i = 1, select("#", ...) do parts[#parts + 1] = tostring((select(i, ...))) end
  lines[#lines + 1] = table.concat(parts, "\t")
  flush()
end

local FAIL_SCRIPT = [[
[ENABLE]
{$lua}
  local value = readBytes(getAddress("ceProbeFlag"))
  if value == 0 then writeBytes(getAddress("ceProbeFlag"), 0) end
{$asm}
test al,al

[DISABLE]
]]

local OK_SCRIPT = [[
[ENABLE]
{$lua}
  local value = readBytes(getAddress("ceProbeFlag"))
{$asm}

[DISABLE]
]]

local failRecord, okRecord, valueRecord, localCall, targetPid, targetBase, targetSize
-- `onOpenProcess` may be called after `openProcess` returns rather than inside
-- it, so the counting hook stays and its count is read once the idle phase,
-- which reopens nothing, has passed.
reopenHookCalls = 0
local stayedActive = 0

local function failSwitch()
  failRecord.Active = true
  if failRecord.Active then stayedActive = stayedActive + 1; failRecord.Active = false end
end

-- `asTable` reads the result as the reported table does; `memscan` and
-- `memscan_wide` never did, and stay as they were measured.
local function scanModule(from, to, asTable)
  local scan = createMemScan(false)
  scan.setOnlyOneResult(true)
  scan.firstScan(soExactValue, vtByteArray, rtRounded, "8B 41 1C 89 47 FC 90 90 90 CC", nil,
    from, to, "+X-C", fsmNotAligned, nil, true, false, false, false)
  scan.waitTillDone()
  if asTable then scan.getOnlyResult() end
  scan.destroy()
end

local function operate(name)
  if name == "aa_fail" then
    failSwitch()
  elseif name == "aa_ok" then
    okRecord.Active = true
    okRecord.Active = false
  elseif name == "procid" then
    getProcessIDFromProcessName(TARGET)
  elseif name == "query" then
    local _ = valueRecord.Value
  elseif name == "exec_local" then
    executeCodeLocalEx(localCall)
  elseif name == "reopen" then
    openProcess(targetPid)
  elseif name == "reopen_name" then
    openProcess(TARGET)
  elseif name == "reopen_aa" then
    openProcess(TARGET)
    failSwitch()
  elseif name == "reopen_procid" then
    openProcess(TARGET)
    getProcessIDFromProcessName(TARGET)
  elseif name == "reopen_memscan" then
    openProcess(TARGET)
    scanModule(targetBase, targetBase + targetSize, true)
  elseif name == "table_tick" or name == "tick_noreopen" then
    failSwitch()
    getProcessIDFromProcessName(TARGET)
    if name == "table_tick" then openProcess(TARGET) end
    scanModule(targetBase, targetBase + targetSize, true)
  elseif name == "memscan" then
    scanModule(targetBase, targetBase + targetSize)
  elseif name == "memscan_wide" then
    scanModule(0, 0x7FFFFFFFFFFF)
  end
end

local function setUp()
  local pid
  for candidate, name in pairs(getProcesslist()) do
    if type(name) == "string" and string.lower(name) == string.lower(TARGET) then
      pid = pid or tonumber(candidate)
    end
  end
  if not pid then log("target", "not found", TARGET); return false end
  openProcess(pid)
  targetPid = pid
  log("ce", "version", getCEVersion())
  log("target", "pid", pid, "opened", getOpenedProcessID())
  -- What a reopen of the open process answers, which the bridge's no-op for it
  -- must answer too, and whether it calls the table-facing hook.
  local previousHook = onOpenProcess
  onOpenProcess = function(...)
    reopenHookCalls = reopenHookCalls + 1
    if type(previousHook) == "function" then return previousHook(...) end
  end
  local byPid = table.pack(openProcess(pid))
  local byName = table.pack(openProcess(TARGET))
  log("reopen_return", "pid", byPid.n, type(byPid[1]), tostring(byPid[1]),
    "name", byName.n, type(byName[1]), tostring(byName[1]), "opened", getOpenedProcessID())

  registerSymbol("ceProbeFlag", allocateMemory(1))
  local list = getAddressList()
  failRecord = list.createMemoryRecord()
  failRecord.Type = vtAutoAssembler
  failRecord.Script = FAIL_SCRIPT
  okRecord = list.createMemoryRecord()
  okRecord.Type = vtAutoAssembler
  okRecord.Script = OK_SCRIPT
  valueRecord = list.createMemoryRecord()
  valueRecord.Type = vtDword
  valueRecord.Address = "ceProbeFlag"
  localCall = getAddressSafe("user32.GetForegroundWindow", true)
  log("setup", "local_call", localCall and string.format("0x%X", localCall) or "unresolved")
  targetBase = getAddressSafe(TARGET)
  targetSize = targetBase and getModuleSize(TARGET) or nil
  log("setup", "module", targetBase and string.format("0x%X", targetBase) or "unresolved", targetSize or "?")
  -- Only a phase that needs one of these refuses to run without it.
  for _, phase in ipairs(PHASES) do
    if phase.name == "exec_local" and not localCall then return false end
    if SCANS[phase.name] and not (targetBase and targetSize) then return false end
  end
  local listed = {}
  for _, phase in ipairs(PHASES) do listed[#listed + 1] = phase.name .. "=" .. phase.ms // 1000 .. "s" end
  log("setup", "phases", table.concat(listed, ","))
  log("columns", "event", "phase", "epoch", "operations", "elapsed_ms")
  return true
end

local index, operations, started, born = 0, 0, 0, getTickCount()
local timer = createTimer(nil, false)
timer.Interval = TICK_MS
timer.OnTimer = function()
  local ok, err = pcall(function()
    local now = getTickCount()
    if index == 0 then
      if now - born < SETTLE_MS then return end
      if not setUp() then timer.Enabled = false; closeCE(); return end
      index, operations, started = 1, 0, now
      log("phase", PHASES[index].name, os.time(), 0, 0)
      return
    end
    local phase = PHASES[index]
    if phase.name ~= "idle" then
      for _ = 1, SLOW[phase.name] and 1 or PER_TICK do operate(phase.name); operations = operations + 1 end
    end
    if now - started >= phase.ms then
      log("end", phase.name, os.time(), operations, now - started)
      if phase.name == "aa_fail" then log("aa_fail", "stayed_active", stayedActive) end
      if phase.name == "idle" then log("reopen_hook", "calls", reopenHookCalls) end
      index = index + 1
      if index > #PHASES then
        timer.Enabled = false
        log("done")
        closeCE()
        return
      end
      operations, started, stayedActive = 0, getTickCount(), 0
      log("phase", PHASES[index].name, os.time(), 0, 0)
    end
  end)
  if not ok then timer.Enabled = false; log("error", index, tostring(err)); closeCE() end
end
timer.Enabled = true
