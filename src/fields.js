'use strict'

// Flat, typed telemetry fields shared by API v2 and API v3. Each field reads
// only the device data it needs, through fetchDeviceData, so fields read in
// the same tick share one request per command. A field the connected firmware
// does not report fails with ERR_TELEMETRY_UNAVAILABLE instead of returning
// an invented value.

const MHZ_TO_HZ = 1e6
const MHS_TO_THS = 1e6
const GHS_TO_THS = 1e3

const POWER_MODES = new Set(['low', 'normal', 'high'])
const POOL_STATUSES = new Set(['alive', 'dead', 'rejecting', 'disabled'])

const unavailable = (field) => new Error(`ERR_TELEMETRY_UNAVAILABLE: ${field}`)

const isMissing = (value) => value === undefined || value === null || value === ''

const num = (value) => {
  if (isMissing(value) || typeof value === 'boolean') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

const floor2 = (value) => Math.floor(value * 100) / 100

const required = (field, value) => {
  if (value === undefined) throw unavailable(field)
  return value
}

const requiredNum = (field, value) => required(field, num(value))

// Firmware reports flags as booleans, 0/1, "true"/"false", "enable"/"disable"
// or "Y"/"N", depending on the command and API generation.
const bool = (value) => {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value !== 'string') return undefined
  const text = value.trim().toLowerCase()
  if (['true', 'enable', 'enabled', 'yes', 'y', 'on', '1'].includes(text)) return true
  if (['false', 'disable', 'disabled', 'no', 'n', 'off', '0'].includes(text)) return false
  return undefined
}

const requiredBool = (field, value) => required(field, bool(value))

// Epoch seconds from an epoch number (seconds or milliseconds) or a date
// string such as "2023-08-22 06:24:29".
const epochSeconds = (value) => {
  if (isMissing(value)) return undefined
  const numeric = num(value)
  if (numeric !== undefined) return numeric > 1e12 ? Math.floor(numeric / 1000) : Math.floor(numeric)
  const parsed = Date.parse(String(value).trim().replace(' ', 'T'))
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : undefined
}

const stats = (device) => device.fetchDeviceData(device.getMinerStats)
const status = (device) => device.fetchDeviceData(device.getMinerStatus)
const pools = (device) => device.fetchDeviceData(device.getPools)
const errors = (device) => device.fetchDeviceData(device.getErrors)
const psu = (device) => device.fetchDeviceData(device.getPSUInformation)
const minerInfo = (device) => device.fetchDeviceData(device.getMinerInfo)
const version = (device) => device.fetchDeviceData(device.getVersion)

const boards = async (device) => {
  const devices = await device.fetchDeviceData(device.getDevices)
  return [...devices].sort((a, b) => (num(a.slot) ?? 0) - (num(b.slot) ?? 0))
}

const boardArray = (field, list, read) => list.map((board, index) => required(field, read(board, index)))

// The pool the miner is mining on: the stratum-active one, else the first.
const activePool = async (device) => {
  const list = await pools(device)
  return list.find(pool => bool(pool.stratum_active) === true) || list[0]
}

// Current firmware reports `mineroff`; older API v2 firmware `btmineroff`.
const minerOff = (value) => bool(value.mineroff ?? value.btmineroff)

const psuElectrical = async (device) => {
  const info = await psu(device)
  let voltage = num(info.powerInput?.voltage)
  let current = num(info.powerInput?.current)
  // API v2 get_psu reports vin and iin in hundredths (vin "22500" = 225.00 V).
  // No miner PSU is fed above 1000 V, so a larger value is a scaled reading.
  if (voltage !== undefined && voltage > 1000) {
    voltage = voltage / 100
    if (current !== undefined) current = current / 100
  }
  return { info, voltage, current }
}

const fields = {
  // Miner state and clocks
  coolant_temp: async (device) => requiredNum('coolant_temp', (await status(device)).liquid_temp),

  miner_off: async (device) => required('miner_off', minerOff(await status(device))),

  miner_off_reason: async (device) => {
    const value = await status(device)
    const off = minerOff(value)
    if (off === undefined || value.mineroff_reason === undefined) throw unavailable('miner_off_reason')
    if (off === false) return 'none'
    const reason = String(value.mineroff_reason).trim().toLowerCase().replace(/[\s-]+/g, '_')
    return reason || 'unknown'
  },

  miner_off_since: async (device) => {
    const value = await status(device)
    const off = minerOff(value)
    if (off === false) return 0
    const since = epochSeconds(value.mineroff_time)
    if (off === undefined || since === undefined) throw unavailable('miner_off_since')
    return since
  },

  tuning_done: async (device) => {
    const summary = bool((await stats(device)).upfreq_complete)
    if (summary !== undefined) return summary
    const flags = (await boards(device)).map(board => bool(board.upfreq_complete))
    if (flags.length === 0 || flags.includes(undefined)) throw unavailable('tuning_done')
    return flags.every(Boolean)
  },

  hash_stable: async (device) => requiredBool('hash_stable', (await stats(device)).hash_stable),

  hash_stable_time: async (device) => requiredNum('hash_stable_time', (await stats(device)).hash_stable_cost_seconds),

  elapsed: async (device) => requiredNum('elapsed', (await stats(device)).elapsed),

  // Set once the summary read succeeds, so it fails while the miner is down.
  sampled_at: async (device) => {
    await stats(device)
    return Math.floor(Date.now() / 1000)
  },

  // Performance and temperatures
  hashrate_1m: async (device) => floor2(requiredNum('hashrate_1m', (await stats(device)).mhs_1m) / MHS_TO_THS),

  hashrate_15m: async (device) => floor2(requiredNum('hashrate_15m', (await stats(device)).mhs_15m) / MHS_TO_THS),

  factory_hashrate: async (device) => floor2(requiredNum('factory_hashrate', (await stats(device)).factory_ghs) / GHS_TO_THS),

  power_limit: async (device) => requiredNum('power_limit', (await stats(device)).power_limit),

  chip_temp_min: async (device) => chipTemp(device, 'chip_temp_min', 'min'),
  chip_temp_avg: async (device) => chipTemp(device, 'chip_temp_avg', 'avg'),
  chip_temp_max: async (device) => chipTemp(device, 'chip_temp_max', 'max'),

  env_temp: async (device) => requiredNum('env_temp', (await stats(device)).env_temp),

  freq_avg: async (device) => requiredNum('freq_avg', (await stats(device)).freq_avg) * MHZ_TO_HZ,

  // Settings
  power_pct: async (device) => requiredNum('power_pct', (await status(device)).power_pct),

  power_mode_set: async (device) => {
    const value = await status(device)
    const mode = value.power_mode ?? (await stats(device)).power_mode
    const normalized = String(mode ?? '').trim().toLowerCase()
    if (!POWER_MODES.has(normalized)) throw unavailable('power_mode_set')
    return normalized
  },

  power_limit_set: async (device) => requiredNum('power_limit_set', (await status(device)).power_limit_set),

  hash_percent: async (device) => requiredNum('hash_percent', (await status(device)).hash_percent),

  target_freq: async (device) => requiredNum('target_freq', (await stats(device)).target_freq) * MHZ_TO_HZ,

  fast_mining: async (device) => requiredBool('fast_mining', (await status(device)).fast_mining),

  fast_hash: async (device) => requiredBool('fast_hash', (await status(device)).fast_hash),

  // PSU
  psu_input_voltage: async (device) => floor2(required('psu_input_voltage', (await psuElectrical(device)).voltage)),

  psu_input_current: async (device) => floor2(required('psu_input_current', (await psuElectrical(device)).current)),

  psu_power: async (device) => requiredNum('psu_power', (await psu(device)).power),

  psu_temp: async (device) => requiredNum('psu_temp', (await psu(device)).temperature),

  psu_fan_speed: async (device) => requiredNum('psu_fan_speed', (await psu(device)).fanSpeed),

  // Active pool and errors
  pool_status: async (device) => {
    const pool = await activePool(device)
    const value = String(pool?.status ?? '').trim().toLowerCase()
    return POOL_STATUSES.has(value) ? value : 'unknown'
  },

  pool_last_share_time: async (device) => {
    const pool = await activePool(device)
    if (!pool) return 0
    return required('pool_last_share_time', epochSeconds(pool.last_share_time))
  },

  pool_reject_pct: async (device) => {
    const pool = await activePool(device)
    if (pool) return requiredNum('pool_reject_pct', pool.pool_rejected)
    return requiredNum('pool_reject_pct', (await stats(device)).pool_rejected)
  },

  pool_stale_pct: async (device) => {
    const pool = await activePool(device)
    if (pool) return requiredNum('pool_stale_pct', pool.pool_stale)
    return requiredNum('pool_stale_pct', (await stats(device)).pool_stale)
  },

  error_codes: async (device) => (await errors(device)).map(error => requiredNum('error_codes', error.code)),

  error_since: async (device) => {
    const list = await errors(device)
    if (list.length === 0) return 0
    const times = list.map(error => epochSeconds(error.since))
    if (times.includes(undefined)) throw unavailable('error_since')
    return Math.min(...times)
  },

  // Per board, in slot order
  board_hashrate: async (device) => boardArray('board_hashrate', await boards(device),
    board => num(board.mhs_av) === undefined ? undefined : floor2(num(board.mhs_av) / MHS_TO_THS)),

  board_factory_hashrate: async (device) => boardArray('board_factory_hashrate', await boards(device),
    board => num(board.factory_ghs) === undefined ? undefined : floor2(num(board.factory_ghs) / GHS_TO_THS)),

  board_freq: async (device) => boardArray('board_freq', await boards(device),
    board => num(board.chip_frequency) === undefined ? undefined : num(board.chip_frequency) * MHZ_TO_HZ),

  board_effective_chips: async (device) => boardArray('board_effective_chips', await boards(device),
    board => num(board.effective_chips)),

  // API v2 edevs report each board's PCB temperature; API v3 reports them as
  // the summary's board-temperature list, in slot order.
  board_pcb_temp: async (device) => {
    const list = await boards(device)
    const fromBoards = list.map(board => num(board.temperature))
    if (list.length > 0 && !fromBoards.includes(undefined)) return fromBoards
    const summary = (await stats(device)).board_temperature
    const temps = Array.isArray(summary) ? summary.map(num) : []
    return boardArray('board_pcb_temp', list, (board, index) => fromBoards[index] ?? temps[index])
  },

  board_chip_temp_avg: async (device) => boardArray('board_chip_temp_avg', await boards(device),
    board => num(board.chip_temp_avg)),

  board_chip_temp_max: async (device) => boardArray('board_chip_temp_max', await boards(device),
    board => num(board.chip_temp_max)),

  board_tuning_done: async (device) => boardArray('board_tuning_done', await boards(device),
    board => bool(board.upfreq_complete)),

  // API v3 may report board serials on get.device.info's miner section as
  // pcbsn<slot> instead of on each board.
  board_pcb_sn: async (device) => {
    const list = await boards(device)
    let info
    if (list.some(board => isMissing(board.pcb_sn))) info = await minerInfo(device)
    return boardArray('board_pcb_sn', list, board => {
      const sn = isMissing(board.pcb_sn) ? info?.[`pcbsn${num(board.slot) ?? 0}`] : board.pcb_sn
      return isMissing(sn) ? undefined : String(sn)
    })
  },

  // Identity
  miner_sn: async (device) => {
    const info = await minerInfo(device)
    const sn = info?.minersn ?? info?.['miner-sn']
    if (isMissing(sn)) throw unavailable('miner_sn')
    return String(sn)
  },

  // API v2 get_miner_info has no model; devdetails reports it per board.
  miner_type: async (device) => {
    const info = await minerInfo(device)
    let type = info?.type
    if (isMissing(type) && typeof device.getDevicesInfo === 'function') {
      type = (await device.fetchDeviceData(device.getDevicesInfo))[0]?.model
    }
    if (isMissing(type)) throw unavailable('miner_type')
    return String(type)
  },

  firmware_version: async (device) => {
    const firmware = (await version(device))?.whatsminer?.firmware
    if (isMissing(firmware)) throw unavailable('firmware_version')
    return String(firmware)
  },

  psu_sn: async (device) => {
    const sn = (await psu(device)).serialNumber
    if (isMissing(sn)) throw unavailable('psu_sn')
    return String(sn)
  },

  psu_model: async (device) => {
    const model = (await psu(device)).model
    if (isMissing(model)) throw unavailable('psu_model')
    return String(model)
  }
}

// The summary's chip temperature, else the hottest, coolest or mean board.
async function chipTemp (device, field, kind) {
  const summary = num((await stats(device))[field])
  if (summary !== undefined) return summary
  const values = (await boards(device)).map(board => num(board[field]))
  if (values.length === 0 || values.includes(undefined)) throw unavailable(field)
  if (kind === 'min') return Math.min(...values)
  if (kind === 'max') return Math.max(...values)
  return floor2(values.reduce((total, value) => total + value, 0) / values.length)
}

const handler = (name) => {
  const read = fields[name]
  if (!read) throw new Error(`ERR_UNKNOWN_FIELD: ${name}`)
  // Required here, not at load, so the field readers can be tested without
  // the runtime's ambient device module.
  return require('./with-device')(read)
}

module.exports = { fields, handler }
