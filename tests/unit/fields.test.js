'use strict'

const test = require('brittle')
const contract = require('../../mdk-contract.json')
const { fields } = require('../../src/fields')
const WhatsminerApiV3Client = require('../../lib/whatsminer-api-v3-client')
const WhatsminerApiV2Client = require('../../lib/whatsminer-api-v2-client')

const read = async (device, names) => {
  const out = {}
  for (const name of names) out[name] = await fields[name](device)
  return out
}

const failure = async (fn) => {
  try {
    await fn()
  } catch (error) {
    return error.message
  }
  return null
}

function v3Client (responses) {
  const client = new WhatsminerApiV3Client({
    address: '127.0.0.1',
    port: 4433,
    password: 'super',
    type: 'miner-wm-m50s',
    id: 'WM-V3'
  })
  client.protocol.requestRead = async (command, params) => ({
    code: 0,
    msg: responses[`${command}:${params.param || ''}`] ?? responses[command]
  })
  return client
}

function v2Client (responses) {
  const client = new WhatsminerApiV2Client({
    socketer: { readStrategy: 'on_end', rpc: () => ({ request: async () => ({}), stop: async () => {} }) },
    address: '127.0.0.1',
    port: 4028,
    password: 'admin',
    type: 'miner-wm-m56s',
    id: 'WM-V2',
    conf: {}
  })
  client._requestReadEndpoint = async (command) => {
    if (!(command in responses)) throw new Error(`unexpected command ${command}`)
    return responses[command]
  }
  return client
}

const V2_RESPONSES = {
  summary: {
    SUMMARY: [{
      Elapsed: 1800,
      'MHS av': 230000000,
      'MHS 1m': 231000000,
      'MHS 15m': 229500000,
      'Factory GHS': 239326,
      'Power Limit': 7800,
      'Chip Temp Min': 40.5,
      'Chip Temp Avg': 48.2,
      'Chip Temp Max': 55.9,
      'Env Temp': '32.10',
      freq_avg: 535,
      'Target Freq': 540,
      'Power Mode': 'Normal',
      'Hash Stable': true,
      'Hash Stable Cost Seconds': 627,
      'Pool Rejected%': 0.1,
      'Pool Stale%': 0.05,
      'Upfreq Complete': 1,
      'Board Temperature': [50.1, 51.2]
    }]
  },
  status: {
    Code: 131,
    Msg: {
      mineroff: 'false',
      mineroff_reason: '',
      mineroff_time: '',
      power_mode: 'normal',
      power_limit_set: '99999',
      power_pct: '90',
      hash_percent: '0',
      fast_mining: 'false',
      fast_hash: 'true',
      liquid_temp: 32.375
    }
  },
  edevs: {
    DEVS: [
      { ASC: 1, Slot: 1, Temperature: 51.2, 'Chip Frequency': 547, 'MHS av': 115000000, 'Factory GHS': 119000, 'Effective Chips': 152, 'Chip Temp Avg': 48, 'Chip Temp Max': 55.9, 'Upfreq Complete': 1, 'PCB SN': 'PCB-1' },
      { ASC: 0, Slot: 0, Temperature: 50.1, 'Chip Frequency': 535, 'MHS av': 116000000, 'Factory GHS': 120326, 'Effective Chips': 150, 'Chip Temp Avg': 48.4, 'Chip Temp Max': 54, 'Upfreq Complete': 0, 'PCB SN': 'PCB-0' }
    ]
  },
  pools: {
    POOLS: [
      { POOL: 0, URL: 'stratum+tcp://backup:3333', Status: 'Alive', 'Stratum Active': false, 'Last Share Time': 0, 'Pool Rejected%': 0, 'Pool Stale%': 0 },
      { POOL: 1, URL: 'stratum+tcp://main:3333', Status: 'Rejecting', 'Stratum Active': true, 'Last Share Time': 1765700000, 'Pool Rejected%': 2.5, 'Pool Stale%': 0.4 }
    ]
  },
  get_error_code: { Msg: { error_code: [{ 203: '2026-12-14 08:00:00' }, { 530: '2026-12-14 07:00:00' }] } },
  get_psu: { Msg: { model: 'P463B', iin: '1987', vin: '39600', pin: '7800', fan_speed: '0', serial_no: 'PSU-SN', temp0: '36.0' } },
  get_miner_info: { Msg: { minersn: 'MINER-SN', ip: '10.0.0.2' } },
  devdetails: { DEVDETAILS: [{ DEVDETAILS: 0, Model: 'M56S_VH30' }] },
  get_version: { Msg: { fw_ver: '20230714.15.Rel', api_ver: '2.0.5' } }
}

test('fields - every field is declared in the contract with its own handler', (t) => {
  const declared = contract.capabilities.telemetry.filter(entry => entry.name in fields)
  t.is(declared.length, Object.keys(fields).length)
  for (const entry of declared) {
    const source = require('node:fs').readFileSync(require('node:path').resolve(__dirname, '../..', entry.handler), 'utf8')
    t.ok(source.includes(`handler('${entry.name}')`), `${entry.name} handler`)
  }
})

test('fields - API v2 maps summary, status, boards, pools, errors, PSU and identity', async (t) => {
  const device = v2Client(V2_RESPONSES)
  const values = await read(device, Object.keys(fields))

  t.is(values.coolant_temp, 32.375)
  t.is(values.miner_off, false)
  t.is(values.miner_off_reason, 'none')
  t.is(values.miner_off_since, 0)
  t.is(values.tuning_done, true)
  t.is(values.hash_stable, true)
  t.is(values.hash_stable_time, 627)
  t.is(values.elapsed, 1800)
  t.ok(Math.abs(values.sampled_at - Date.now() / 1000) < 5)

  t.is(values.hashrate_1m, 231)
  t.is(values.hashrate_15m, 229.5)
  t.is(values.factory_hashrate, 239.32)
  t.is(values.power_limit, 7800)
  t.is(values.chip_temp_min, 40.5)
  t.is(values.chip_temp_avg, 48.2)
  t.is(values.chip_temp_max, 55.9)
  t.is(values.env_temp, 32.1)
  t.is(values.freq_avg, 535e6)

  t.is(values.power_pct, 90)
  t.is(values.power_mode_set, 'normal')
  t.is(values.power_limit_set, 99999)
  t.is(values.hash_percent, 0)
  t.is(values.target_freq, 540e6)
  t.is(values.fast_mining, false)
  t.is(values.fast_hash, true)

  t.is(values.psu_input_voltage, 396)
  t.is(values.psu_input_current, 19.87)
  t.is(values.psu_power, 7800)
  t.is(values.psu_temp, 36)
  t.is(values.psu_fan_speed, 0)

  t.is(values.pool_status, 'rejecting')
  t.is(values.pool_last_share_time, 1765700000)
  t.is(values.pool_reject_pct, 2.5)
  t.is(values.pool_stale_pct, 0.4)
  t.alike(values.error_codes, [203, 530])
  t.is(values.error_since, Math.floor(Date.parse('2026-12-14T07:00:00') / 1000))

  t.alike(values.board_hashrate, [116, 115])
  t.alike(values.board_factory_hashrate, [120.32, 119])
  t.alike(values.board_freq, [535e6, 547e6])
  t.alike(values.board_effective_chips, [150, 152])
  t.alike(values.board_pcb_temp, [50.1, 51.2])
  t.alike(values.board_chip_temp_avg, [48.4, 48])
  t.alike(values.board_chip_temp_max, [54, 55.9])
  t.alike(values.board_tuning_done, [false, true])
  t.alike(values.board_pcb_sn, ['PCB-0', 'PCB-1'])

  t.is(values.miner_sn, 'MINER-SN')
  t.is(values.miner_type, 'M56S_VH30')
  t.is(values.firmware_version, '20230714.15.Rel')
  t.is(values.psu_sn, 'PSU-SN')
  t.is(values.psu_model, 'P463B')
})

test('fields - API v2 stopped miner reports reason and epoch time', async (t) => {
  const device = v2Client({
    ...V2_RESPONSES,
    status: { Code: 131, Msg: { mineroff: 'true', mineroff_reason: 'Over Heat', mineroff_time: '2026-12-14 06:00:00' } }
  })
  t.is(await fields.miner_off(device), true)
  t.is(await fields.miner_off_reason(device), 'over_heat')
  t.is(await fields.miner_off_since(device), Math.floor(Date.parse('2026-12-14T06:00:00') / 1000))
})

test('fields - API v2 firmware without status fails run-state fields with an ERR_*', async (t) => {
  const device = v2Client({ ...V2_RESPONSES, status: { Code: 132, Msg: 'This command is deprecated.' } })
  t.ok((await failure(() => fields.miner_off(device))).startsWith('ERR_MINER_STATUS_FAILED'))
})

test('fields - API v3 maps native keys and leaves unreported fields unavailable', async (t) => {
  const device = v3Client({
    'get.miner.status:summary+pools': {
      summary: {
        elapsed: 1074,
        'hash-1min': 102.072,
        'hash-15min': 101.847,
        'factory-hash': 101.366,
        'power-limit': 3500,
        'up-freq-finish': 1,
        'freq-avg': 788,
        'target-freq': 0,
        'board-temperature': [69.6, 70.1]
      },
      pools: []
    },
    'get.miner.status:pools': {
      pools: [{ id: 1, status: 'alive', 'stratum-active': true, 'reject-percent': 4.5, 'last-share-time': 1692685469 }]
    },
    'get.miner.status:edevs': {
      edevs: [
        { id: 1, slot: 1, 'hash-average': 34, 'factory-hash': 33.7, freq: 790, 'effective-chips': 70, 'chip-temp-min': 84, 'chip-temp-avg': 92, 'chip-temp-max': 98 },
        { id: 0, slot: 0, 'hash-average': 33.972, 'factory-hash': 33.789, freq: 785, 'effective-chips': 69, 'chip-temp-min': 85, 'chip-temp-avg': 91, 'chip-temp-max': 97.4 }
      ]
    },
    'get.miner.setting': { 'power-mode': 'high', 'power-percent': 100, 'fast-hash': 'disable' },
    'get.device.info:miner': { miner: { working: 'true', 'power-limit-set': '99999', 'hash-percent': '0' } },
    'get.device.info:power': { power: { model: 'P22', iin: 14.8, vin: 220.5, fanspeed: 6112, sn: 'PSU-SN' } },
    'get.device.info:error-code': { 'error-code': [] },
    'get.device.info': { miner: { type: 'M50S', 'miner-sn': 'MINER-SN', pcbsn0: 'PCB-0', pcbsn1: 'PCB-1' }, network: {} }
  })

  t.is(await fields.miner_off(device), false)
  t.is(await fields.power_mode_set(device), 'high')
  t.is(await fields.power_pct(device), 100)
  t.is(await fields.power_limit_set(device), 99999)
  t.is(await fields.hash_percent(device), 0)
  t.is(await fields.fast_hash(device), false)
  t.is(await fields.tuning_done(device), true)
  t.is(await fields.power_limit(device), 3500)
  t.is(await fields.freq_avg(device), 788e6)
  t.is(await fields.chip_temp_max(device), 98)
  t.is(await fields.chip_temp_min(device), 84)
  t.is(await fields.psu_input_voltage(device), 220.5)
  t.is(await fields.psu_input_current(device), 14.8)
  t.is(await fields.pool_status(device), 'alive')
  t.is(await fields.pool_reject_pct(device), 4.5)
  t.alike(await fields.error_codes(device), [])
  t.is(await fields.error_since(device), 0)
  t.alike(await fields.board_pcb_temp(device), [69.6, 70.1])
  t.alike(await fields.board_effective_chips(device), [69, 70])
  t.alike(await fields.board_pcb_sn(device), ['PCB-0', 'PCB-1'])
  t.is(await fields.miner_type(device), 'M50S')

  for (const name of ['coolant_temp', 'miner_off_reason', 'hash_stable', 'hash_stable_time', 'fast_mining',
    'psu_power', 'psu_temp', 'pool_stale_pct', 'board_tuning_done']) {
    t.is(await failure(() => fields[name](device)), `ERR_TELEMETRY_UNAVAILABLE: ${name}`, name)
  }
})

test('fields - pool fields with no configured pool', async (t) => {
  const device = v3Client({ 'get.miner.status:pools': { pools: [] } })
  t.is(await fields.pool_status(device), 'unknown')
  t.is(await fields.pool_last_share_time(device), 0)
})
