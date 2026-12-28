-- M.O.U.S.E. GPS-denied EKF source switcher (ArduPilot Lua, 4.3+).
--
-- Runs on the flight controller, so it keeps working when the ground link is
-- down. No RC switch is needed. It watches the GPS and the non-GPS source
-- configured in EKF3 source set GDN_SET (written by the M.O.U.S.E. GCS
-- "GPS-denied navigation" setup):
--   * GPS lost (no 3D fix, too few satellites or poor speed accuracy) for
--     GDN_VOTES checks (100 ms each) and the non-GPS source healthy
--       -> switch to source set GDN_SET
--   * GPS healthy again for GDN_RET checks -> switch back to source set 1
--   * GPS lost and no healthy non-GPS source -> stay, warn; the EKF failsafe
--     (FS_EKF_ACTION) lands the vehicle if the position estimate is lost.
-- If someone else changes the source set (RC option 90 switch or a GCS
-- MAV_CMD_SET_EKF_SOURCE_SET), the script follows that and does not act for 30 s.
-- It reports NAMED_VALUE_FLOAT GDN_SRC (active set 1..3), GDN_GPS (1 = GPS
-- usable) and GDN_NGPS (1 = non-GPS source usable) once per second while
-- enabled (nothing while GDN_ENABLE = 0, so the GCS monitor takes over).
--
-- Install: copy to APM/scripts/ on the SD card (the GCS uploads it with
-- MAVFTP), set SCR_ENABLE = 1 and reboot.

local TABLE_KEY = 157
local PREFIX = "GDN_"
local SEV_WARNING = 4
local SEV_INFO = 6
local ROTATION_PITCH_270 = 25 -- downward-facing rangefinder
local SRC_OPTFLOW = 5
local SRC_EXTNAV = 6
local SRC_GPS = 3
local TICK_MS = 100
local OVERRIDE_TICKS = 300 -- 30 s

assert(param:add_table(TABLE_KEY, PREFIX, 8), "GDN: could not add parameter table")

local function add_param(name, idx, default)
  assert(param:add_param(TABLE_KEY, idx, name, default), "GDN: could not add " .. name)
  local p = Parameter()
  assert(p:init(PREFIX .. name), "GDN: could not bind " .. name)
  return p
end

-- @Param: GDN_ENABLE  @Values: 0:Disabled,1:Enabled
local GDN_ENABLE = add_param("ENABLE", 1, 1)
-- @Param: GDN_SET  @Description: EKF source set (2 or 3) to use without GPS
local GDN_SET = add_param("SET", 2, 2)
-- @Param: GDN_SATS  @Description: fewer satellites than this = GPS unusable
local GDN_SATS = add_param("SATS", 3, 6)
-- @Param: GDN_SACC  @Units: m/s  @Description: GPS speed accuracy worse than this = GPS unusable
local GDN_SACC = add_param("SACC", 4, 1.0)
-- @Param: GDN_FLOW_Q  @Description: minimum optical flow quality (0-255)
local GDN_FLOW_Q = add_param("FLOW_Q", 5, 50)
-- @Param: GDN_RNG_MAX  @Units: m  @Description: optical flow only below this rangefinder distance (0 = rangefinder maximum)
local GDN_RNG_MAX = add_param("RNG_MAX", 6, 0)
-- @Param: GDN_VOTES  @Description: consecutive 100 ms checks of GPS loss before switching away from GPS
local GDN_VOTES = add_param("VOTES", 7, 10)
-- @Param: GDN_RET  @Description: consecutive 100 ms checks of healthy GPS before switching back to GPS
local GDN_RET = add_param("RET", 8, 100)

local bad_votes = 0
local good_votes = 0
local last_set = nil       -- 0-based set this script last saw or chose
local override_ticks = 0
local tick = 0
local warned_no_nongps = 0
local warned_config = false

local function gps_usable()
  local gps_type = param:get("GPS1_TYPE") or param:get("GPS_TYPE")
  if gps_type ~= nil and gps_type == 0 then
    return false
  end
  local inst = gps:primary_sensor()
  if gps:status(inst) < gps.GPS_OK_FIX_3D then
    return false
  end
  if gps:num_sats(inst) < GDN_SATS:get() then
    return false
  end
  local sacc = gps:speed_accuracy(inst)
  if sacc ~= nil and sacc > GDN_SACC:get() then
    return false
  end
  return true
end

local function src(set_idx, field)
  return param:get(string.format("EK3_SRC%d_%s", set_idx, field))
end

-- set_idx is 1-based
local function nongps_usable(set_idx)
  local posxy = src(set_idx, "POSXY")
  local velxy = src(set_idx, "VELXY")
  if posxy == nil or velxy == nil then
    return false, "set not found"
  end
  if posxy == SRC_GPS or velxy == SRC_GPS then
    return false, "set uses GPS"
  end
  if posxy == SRC_EXTNAV or velxy == SRC_EXTNAV then
    if visual_odom == nil then
      return false, "no visual odometry support"
    end
    if not visual_odom:healthy() then
      return false, "visual odometry unhealthy"
    end
    local q = visual_odom:quality()
    if q ~= nil and q < 0 then
      return false, "visual odometry failed"
    end
    return true, "extnav"
  end
  if velxy == SRC_OPTFLOW then
    if optical_flow == nil or not optical_flow:enabled() or not optical_flow:healthy() then
      return false, "optical flow unhealthy"
    end
    if optical_flow:quality() < GDN_FLOW_Q:get() then
      return false, "optical flow quality low"
    end
    if not rangefinder:has_data_orient(ROTATION_PITCH_270) then
      return false, "no downward rangefinder data"
    end
    local limit = GDN_RNG_MAX:get()
    if limit <= 0 then
      limit = rangefinder:max_distance_orient(ROTATION_PITCH_270)
    end
    if rangefinder:distance_orient(ROTATION_PITCH_270) > limit then
      return false, "too high for optical flow"
    end
    return true, "optflow"
  end
  return false, "set has no horizontal source"
end

local function switch_to(set0, why)
  ahrs:set_posvelyaw_source_set(set0)
  last_set = set0
  bad_votes = 0
  good_votes = 0
  gcs:send_text(set0 == 0 and SEV_INFO or SEV_WARNING, string.format("GDN: %s, EKF source set %d", why, set0 + 1))
end

local function update()
  tick = tick + 1
  local active = ahrs:get_posvelyaw_source_set() -- 0-based
  local enabled = GDN_ENABLE:get() > 0
  local target = math.floor(GDN_SET:get())
  if target < 2 or target > 3 then
    target = 2
  end
  local gps_ok = gps_usable()
  local ngps_ok, ngps_why = nongps_usable(target)

  if not enabled then
    -- Silent while disabled, so a ground station knows nobody is switching on board.
    last_set = active
    return update, TICK_MS
  end

  if tick % 10 == 0 then
    gcs:send_named_float("GDN_SRC", active + 1)
    gcs:send_named_float("GDN_GPS", gps_ok and 1 or 0)
    gcs:send_named_float("GDN_NGPS", ngps_ok and 1 or 0)
  end

  -- Set 1 must be the GPS set for switching to make sense.
  local s1 = src(1, "POSXY")
  if s1 ~= SRC_GPS and src(1, "VELXY") ~= SRC_GPS then
    if not warned_config then
      gcs:send_text(SEV_INFO, "GDN: source set 1 is not GPS, switching idle")
      warned_config = true
    end
    last_set = active
    return update, TICK_MS
  end
  warned_config = false

  -- Someone else changed the source set: follow it and stand back for 30 s.
  if last_set ~= nil and active ~= last_set then
    override_ticks = OVERRIDE_TICKS
    gcs:send_text(SEV_INFO, string.format("GDN: source set %d chosen externally, auto paused 30 s", active + 1))
  end
  last_set = active
  if override_ticks > 0 then
    override_ticks = override_ticks - 1
    return update, TICK_MS
  end

  if active == 0 then
    if not gps_ok then
      if ngps_ok then
        bad_votes = bad_votes + 1
        if bad_votes >= GDN_VOTES:get() then
          switch_to(target - 1, "GPS lost")
        end
      else
        bad_votes = 0
        if tick - warned_no_nongps >= 100 then
          warned_no_nongps = tick
          gcs:send_text(SEV_WARNING, "GDN: GPS lost, no usable non-GPS source (" .. ngps_why .. ")")
        end
      end
    else
      bad_votes = 0
    end
  else
    if gps_ok then
      good_votes = good_votes + 1
      -- Return quickly if the non-GPS source has also failed.
      local needed = ngps_ok and GDN_RET:get() or GDN_VOTES:get()
      if good_votes >= needed then
        switch_to(0, "GPS healthy")
      end
    else
      good_votes = 0
      if not ngps_ok and tick - warned_no_nongps >= 100 then
        warned_no_nongps = tick
        gcs:send_text(SEV_WARNING, "GDN: non-GPS source degraded (" .. ngps_why .. ")")
      end
    end
  end
  return update, TICK_MS
end

gcs:send_text(SEV_INFO, "GDN: GPS-denied source switcher loaded")
return update, 1000
