'use strict'

const path = require('node:path')
const Module = require('node:module')
const test = require('brittle')
const contract = require('../../mdk-contract.json')
const { ReadCache } = require('../../lib/utils/read-cache')
const WhatsminerApiV3Client = require('../../lib/whatsminer-api-v3-client')
const WhatsminerApiV2Client = require('../../lib/whatsminer-api-v2-client')

const ROOT = path.resolve(__dirname, '../..')

// ─── ReadCache ────────────────────────────────────────────────────────────────

const clock = (start = 1000) => {
  const c = { t: start, now: () => c.t }
  return c
}

const counter = (value = 'v') => {
  const load = async () => { load.calls++; return value }
  load.calls = 0
  return load
}

test('read-cache - outside a cycle a settled read is not kept', async (t) => {
  const cache = new ReadCache()
  const load = counter()
  await cache.get('k', load)
  await cache.get('k', load)
  t.is(load.calls, 2)
})

test('read-cache - inside a cycle a settled read is kept', async (t) => {
  const cache = new ReadCache()
  const load = counter()
  cache.begin()
  t.is(await cache.get('k', load), 'v')
  t.is(await cache.get('k', load), 'v')
  t.is(load.calls, 1)
})

test('read-cache - a failed read is never kept, even inside a cycle', async (t) => {
  const cache = new ReadCache()
  let up = false
  let calls = 0
  const load = async () => { calls++; if (!up) throw new Error('ERR_DOWN'); return 'v' }
  cache.begin()
  await t.exception(() => cache.get('k', load), /ERR_DOWN/)
  up = true
  t.is(await cache.get('k', load), 'v')
  t.is(calls, 2)
})

test('read-cache - the next cycle reads afresh', async (t) => {
  const cache = new ReadCache()
  const load = counter()
  cache.begin()
  await cache.get('k', load)
  cache.begin()
  await cache.get('k', load)
  t.is(load.calls, 2)
})

test('read-cache - clear() ends the cycle', async (t) => {
  const cache = new ReadCache()
  const load = counter()
  cache.begin()
  await cache.get('k', load)
  cache.clear()
  await cache.get('k', load)
  await cache.get('k', load)
  t.is(load.calls, 3)
})

test('read-cache - a cycle ends maxAgeMs after it began', async (t) => {
  const c = clock()
  const cache = new ReadCache({ maxAgeMs: 100, now: c.now })
  const load = counter()
  cache.begin()
  await cache.get('k', load)
  c.t += 99
  await cache.get('k', load)
  t.is(load.calls, 1)
  c.t += 1
  await cache.get('k', load)
  await cache.get('k', load)
  t.is(load.calls, 3)
})

test('read-cache - a read that settles after its cycle ended is not kept', async (t) => {
  const cache = new ReadCache()
  let release
  const gate = new Promise(resolve => { release = resolve })
  let calls = 0
  const load = async () => { calls++; await gate; return 'v' }
  cache.begin()
  const first = cache.get('k', load)
  cache.clear()
  release()
  await first
  await cache.get('k', load)
  t.is(calls, 2)
})

test('read-cache - rejects an invalid max age', (t) => {
  t.exception(() => new ReadCache({ maxAgeMs: -1 }), /ERR_READ_CYCLE_MAX_AGE_INVALID/)
})

// ─── One collection: snap, then every telemetry channel ──────────────────────

const V2_RESPONSES = {
  summary: { SUMMARY: [{ Elapsed: 1800, 'MHS av': 230000000, 'MHS 1m': 231000000, 'MHS 15m': 229500000, 'Factory GHS': 239326, 'Power Limit': 7800, 'Chip Temp Min': 40.5, 'Chip Temp Avg': 48.2, 'Chip Temp Max': 55.9, 'Env Temp': '32.10', freq_avg: 535, 'Target Freq': 540, 'Power Mode': 'Normal', 'Hash Stable': true, 'Hash Stable Cost Seconds': 627, 'Upfreq Complete': 1, 'Board Temperature': [50.1, 51.2] }] },
  status: { Code: 131, Msg: { mineroff: 'false', power_mode: 'normal', power_limit_set: '99999', power_pct: '90', hash_percent: '0', fast_mining: 'false', fast_hash: 'true', liquid_temp: 32.375 } },
  edevs: { DEVS: [{ ASC: 0, Slot: 0, Temperature: 50.1, 'Chip Frequency': 535, 'MHS av': 116000000, 'Factory GHS': 120326, 'Effective Chips': 150, 'Chip Temp Avg': 48.4, 'Chip Temp Max': 54, 'Upfreq Complete': 1, 'PCB SN': 'PCB-0' }] },
  pools: { POOLS: [{ POOL: 0, URL: 'stratum+tcp://main:3333', Status: 'Alive', 'Stratum Active': true, 'Last Share Time': 1765700000, 'Pool Rejected%': 0, 'Pool Stale%': 0 }] },
  get_error_code: { Msg: { error_code: [] } },
  get_psu: { Msg: { model: 'P463B', iin: '1987', vin: '39600', pin: '7800', fan_speed: '0', serial_no: 'PSU-SN', temp0: '36.0' } },
  get_miner_info: { Msg: { minersn: 'MINER-SN', ip: '10.0.0.2', dns: '8.8.8.8' } },
  devdetails: { DEVDETAILS: [{ DEVDETAILS: 0, Model: 'M56S_VH30' }] },
  get_version: { Msg: { fw_ver: '20230714.15.Rel', api_ver: '2.0.5' } }
}

const V3_RESPONSES = {
  'get.miner.status:summary+pools': { summary: { elapsed: 1074, 'hash-average': 101.8, 'hash-1min': 102, 'hash-15min': 101.8, 'factory-hash': 101.3, 'power-limit': 3500, 'up-freq-finish': 1, 'freq-avg': 788, 'board-temperature': [69.6] }, pools: [] },
  'get.miner.status:pools': { pools: [{ id: 1, url: 'stratum+tcp://main:3333', status: 'alive', 'stratum-active': true, 'reject-percent': 0, 'last-share-time': 1692685469 }] },
  'get.miner.status:edevs': { edevs: [{ id: 0, slot: 0, 'hash-average': 33.9, 'factory-hash': 33.7, freq: 785, 'effective-chips': 69, 'chip-temp-min': 85, 'chip-temp-avg': 91, 'chip-temp-max': 97.4 }] },
  'get.miner.setting': { 'power-mode': 'high', 'power-percent': 100, 'fast-hash': 'disable' },
  'get.device.info:miner': { miner: { working: 'true', 'power-limit-set': '99999', 'hash-percent': '0' } },
  'get.device.info:power': { power: { model: 'P22', iin: 14.8, vin: 220.5, fanspeed: 6112, sn: 'PSU-SN' } },
  'get.device.info:error-code': { 'error-code': [] },
  'get.device.info:system': { system: { api: '3.0.3', fwversion: 'FW', platform: 'H616' } },
  'get.device.info:': { miner: { type: 'M50S', 'miner-sn': 'MINER-SN', pcbsn0: 'PCB-0' }, network: {}, system: {} }
}

function countingV2 () {
  const client = new WhatsminerApiV2Client({
    socketer: { readStrategy: 'on_end', rpc: () => ({ request: async () => '{}', stop: async () => {} }) },
    address: '127.0.0.1',
    port: 4028,
    password: 'admin',
    type: 'miner-wm-m56s',
    id: 'WM-V2',
    conf: {}
  })
  client.requests = []
  client._requestReadEndpoint = async (command) => {
    client.requests.push(command)
    if (!(command in V2_RESPONSES)) throw new Error(`unexpected command ${command}`)
    return V2_RESPONSES[command]
  }
  return client
}

function countingV3 () {
  const client = new WhatsminerApiV3Client({
    address: '127.0.0.1',
    port: 4433,
    password: 'super',
    type: 'miner-wm-m50s',
    id: 'WM-V3'
  })
  client.requests = []
  client.protocol.requestRead = async (command, params) => {
    const key = `${command}:${params.param || ''}`
    client.requests.push(key)
    return { code: 0, msg: V3_RESPONSES[key] ?? V3_RESPONSES[command] }
  }
  client.protocol.requestWrite = async () => ({ code: 0, msg: 'ok' })
  return client
}

// Loads every contract telemetry handler bound to `device`, the way the
// runtime does, by standing in for src/client.js's getDevice().
function loadHandlers (t, device) {
  const clientPath = require.resolve('../../src/client')
  const withDevicePath = require.resolve('../../src/with-device')
  const handlerPaths = contract.capabilities.telemetry.map(entry => path.resolve(ROOT, entry.handler))
  const owned = [clientPath, withDevicePath, ...handlerPaths]
  const saved = owned.map(id => [id, require.cache[id]])
  for (const id of owned) delete require.cache[id]

  const stub = new Module(clientPath, module)
  stub.filename = clientPath
  stub.loaded = true
  stub.exports = { getDevice: async () => device }
  require.cache[clientPath] = stub

  const handlers = new Map(contract.capabilities.telemetry.map((entry, i) => [entry.name, require(handlerPaths[i])]))

  t.teardown(() => {
    for (const [id, mod] of saved) {
      if (mod) require.cache[id] = mod
      else delete require.cache[id]
    }
  })
  return handlers
}

// What the host's collection does: the snap, then every other channel one at
// a time (whatsminer-adapter's serveTelemetryFromCache).
async function collect (handlers) {
  const snap = await handlers.get('snap')({})
  const values = {}
  for (const [name, handler] of handlers) {
    if (name === 'snap') continue
    try {
      values[name] = { value: await handler({}) }
    } catch (error) {
      values[name] = { error: error.message }
    }
  }
  return { snap, values }
}

test('read-cycle - API v2: one collection costs one request per underlying command', async (t) => {
  const device = countingV2()
  const handlers = loadHandlers(t, device)

  const { snap, values } = await collect(handlers)
  t.ok(snap.success)
  t.is(values.hashrate_15m.value, 229.5)
  t.is(values.psu_model.value, 'P463B')
  t.is(values.miner_type.value, 'M56S_VH30')

  // The snap's 7 reads, plus get_psu and devdetails, which only channels need.
  t.alike([...device.requests].sort(), [
    'devdetails', 'edevs', 'get_error_code', 'get_miner_info', 'get_psu', 'get_version', 'pools', 'status', 'summary'
  ])

  // The next collection reads the device again.
  device.requests.length = 0
  await collect(handlers)
  t.is(device.requests.length, 9)
})

test('read-cycle - API v3: one collection costs one request per command and section', async (t) => {
  const device = countingV3()
  const handlers = loadHandlers(t, device)

  const { snap, values } = await collect(handlers)
  t.ok(snap.success)
  t.is(values.power_mode_set.value, 'high')
  t.is(values.psu_model.value, 'P22')
  t.is(values.miner_type.value, 'M50S')

  t.alike([...device.requests].sort(), [
    'get.device.info:',
    'get.device.info:error-code',
    'get.device.info:miner',
    'get.device.info:power',
    'get.device.info:system',
    'get.miner.setting:',
    'get.miner.status:edevs',
    'get.miner.status:pools',
    'get.miner.status:summary+pools'
  ])
})

test('read-cycle - a write ends the cycle, so the next read goes to the device', async (t) => {
  const device = countingV3()
  const handlers = loadHandlers(t, device)
  await collect(handlers)

  device.requests.length = 0
  await handlers.get('pool_url')({})
  t.is(device.requests.length, 0, 'served from the cycle')

  await device.setPools([{ url: 'stratum+tcp://next:3333', worker_name: 'w' }])
  await handlers.get('pool_url')({})
  t.alike(device.requests, ['get.miner.status:pools'])
})

test('read-cycle - API v2 writes end the cycle too', async (t) => {
  const device = countingV2()
  device.protocolHandler = {
    transformCommand: (command) => command,
    requestWrite: async () => ({ Code: 131, Msg: 'ok' }),
    parseResponse: (res) => res
  }
  device._initPromise = Promise.resolve()
  await device.getSnap()

  device.requests.length = 0
  await device.fetchDeviceData(device.getPools)
  t.is(device.requests.length, 0, 'served from the cycle')

  await device._requestWriteEndpoint('set_led')
  await device.fetchDeviceData(device.getPools)
  t.alike(device.requests, ['pools'])
})
