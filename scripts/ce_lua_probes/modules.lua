-- What Cheat Engine itself knows about the target's modules.
--
-- Run by `scripts/target_ce_lua_probe.py`, which sets CE_LUA_PROBE_TARGET to
-- the program to open and CE_LUA_PROBE_OUT to the Z: path to write. It opens
-- the target, lists modules through Cheat Engine's own `enumModules()` before
-- and after `reinitializeSymbolhandler`, asks its symbol handler for the
-- program and a few system modules, reads the program's header, and closes
-- Cheat Engine. It reads only; nothing is written to the target.
--
-- What it answers: whether this Proton's Wine gives Cheat Engine the target's
-- modules itself. A 32-bit target listing none is the shape the bridge's
-- module fill exists for (`docs/FIELD_NOTES.md`); a whole list is a Proton
-- that no longer needs it.

local OUT = os.getenv("CE_LUA_PROBE_OUT")
local TARGET = os.getenv("CE_LUA_PROBE_TARGET") or ""
local lines = {}
local function log(...)
  local parts = {}
  for i = 1, select("#", ...) do parts[#parts + 1] = tostring((select(i, ...))) end
  lines[#lines + 1] = table.concat(parts, "\t")
end
local function flush()
  local f = OUT and io.open(OUT, "w")
  if f then f:write(table.concat(lines, "\n"), "\n"); f:close() end
end
local function hex(v) if type(v) == "number" then return string.format("0x%X", v) end return tostring(v) end
local function modules(label)
  local ok, list = pcall(enumModules)
  if not ok or type(list) ~= "table" then log(label, "unreadable", tostring(list)); return end
  log(label, "count", #list)
  for i = 1, math.min(#list, 256) do
    local m = list[i]
    log(label, i, m.Name, hex(m.Address), hex(m.Size), tostring(m.Is64Bit))
  end
end
local function lookups(label)
  for _, name in ipairs({ TARGET, '"' .. TARGET .. '"+0', "kernel32.dll", "ntdll.dll" }) do
    local ok, address = pcall(getAddressSafe, name)
    log(label, "lookup", name, ok and hex(address) or ("error " .. tostring(address)))
  end
end

local step, pid = 0, nil
local timer = createTimer(nil, true)
timer.Interval = 1000
timer.OnTimer = function()
  step = step + 1
  local ok, err = pcall(function()
    if step == 2 then
      log("ce", "version", type(getCEVersion) == "function" and getCEVersion() or "?")
      for candidate, name in pairs(getProcesslist()) do
        if type(name) == "string" and string.lower(name) == string.lower(TARGET) then
          pid = pid or tonumber(candidate)
        end
      end
      if not pid then log("target", "not found", TARGET); flush(); closeCE(); return end
      openProcess(pid)
      log("target", "pid", pid, "opened", getOpenedProcessID())
    elseif step == 5 then
      log("target", "is64", tostring(targetIs64Bit()))
      modules("listed")
      lookups("listed")
      reinitializeSymbolhandler(true)
      modules("after-reinit")
      lookups("after-reinit")
      -- The header is read only where Cheat Engine resolved the program; a base
      -- it did not give is not guessed.
      local base = getAddressSafe(TARGET)
      if base then
        local readOk, header = pcall(readInteger, base)
        log("target", "header", readOk and hex(header) or "unreadable")
      else
        log("target", "header", "unresolved")
      end
      flush()
      closeCE()
    end
  end)
  if not ok then log("error", step, tostring(err)); flush(); closeCE() end
end
