'use strict'

const path = require('node:path')
const test = require('brittle')
const { WorkerRuntimeV2 } = require('@tetherto/mdk-worker')
const { build } = require('@tetherto/mdk-kernel/protocol/envelope')
const { ACTIONS, MESSAGE_TYPES } = require('@tetherto/mdk-kernel/protocol/actions')
const { createServer } = require('../../mock/api-v3-server')

const WORKER_DIR = path.resolve(__dirname, '../..')

const request = (action, deviceId, payload = {}) => build({
  action,
  type: MESSAGE_TYPES.REQUEST,
  sender: 'runtime-v2-test',
  target: 'whatsminer-test',
  deviceId,
  payload
})

test('WorkerRuntimeV2 loads the standalone package and serves a v3 miner', async (t) => {
  const mock = createServer({ password: 'super' })
  const address = await mock.ready
  const runtime = new WorkerRuntimeV2(WORKER_DIR, {
    workerId: 'whatsminer-test',
    // Requests go through handleRequest directly, so no DHT peer ever connects;
    // a placeholder key satisfies the runtime's fail-closed admission check.
    allowedKeys: ['00'.repeat(32)],
    devices: [{
      deviceId: 'wm-v3-0',
      config: {
        address: '127.0.0.1',
        port: address.port,
        apiVersion: '3.0.3',
        account: 'admin',
        password: 'super',
        type: 'miner-wm-m56s'
      }
    }]
  })

  try {
    await runtime.start()

    const identity = await runtime.handleRequest(request(ACTIONS.IDENTITY_REQUEST, null))
    t.is(identity.payload.workerId, 'whatsminer-test')
    t.is(identity.payload.devices[0].deviceId, 'wm-v3-0')

    const capability = await runtime.handleRequest(request(ACTIONS.CAPABILITY_REQUEST, null))
    t.is(capability.payload.contract.metadata.provider, 'microbt')
    t.absent(capability.payload.contract.capabilities.telemetry[0].handler)

    const telemetry = await runtime.handleRequest(request(ACTIONS.TELEMETRY_PULL, 'wm-v3-0', {
      query: { type: 'hashrate_rt' }
    }))
    t.is(telemetry.payload.name, 'hashrate_rt')
    t.is(telemetry.payload.value, 101.84)

    const metrics = await runtime.handleRequest(request(ACTIONS.TELEMETRY_PULL, 'wm-v3-0', {
      query: { type: 'metrics' }
    }))
    t.is(metrics.payload.metrics.api_version, '3.0.3')
    t.is(metrics.payload.metrics.status, 'mining')
    t.is(metrics.payload.metrics.hashboards.length, 1)
    t.is(metrics.payload.metrics.pools[0].url, 'stratum+tcp://pool.example:3333')

    const command = await runtime.handleRequest(request(ACTIONS.COMMAND_REQUEST, 'wm-v3-0', {
      commandId: 'cmd-led-off',
      command: 'setLED',
      params: { enabled: false }
    }))
    t.is(command.payload.status, 'SUCCESS')
    t.is(mock.state.deviceInfo.system.ledstatus, 'auto')

    const invalid = await runtime.handleRequest(request(ACTIONS.COMMAND_REQUEST, 'wm-v3-0', {
      commandId: 'cmd-invalid-power',
      command: 'setPowerPct',
      params: { pct: 201 }
    }))
    t.is(invalid.payload.status, 'FAILED')
    // The runtime validates params against mdk-contract.json (max 200) before dispatch.
    t.is(invalid.payload.error, 'ERR_PARAM_RANGE: pct above max 200')
  } finally {
    await runtime.stop()
    await mock.close()
  }
})

// The host's collection (mdk-shadow-site-iv's whatsminer adapter): the snap,
// then every other channel one at a time. The snap opens a read cycle, so the
// channels reuse its reads and the whole collection costs one device request
// per command and section.
test('WorkerRuntimeV2 collection reads each v3 command once per snap', async (t) => {
  const mock = createServer({ password: 'super' })
  const address = await mock.ready
  const runtime = new WorkerRuntimeV2(WORKER_DIR, {
    workerId: 'whatsminer-test',
    allowedKeys: ['00'.repeat(32)],
    devices: [{
      deviceId: 'wm-v3-0',
      config: { address: '127.0.0.1', port: address.port, apiVersion: '3.0.3', account: 'admin', password: 'super', type: 'miner-wm-m56s' }
    }]
  })

  const pull = async (type) => (await runtime.handleRequest(request(ACTIONS.TELEMETRY_PULL, 'wm-v3-0', { query: { type } }))).payload
  const channels = require('../../mdk-contract.json').capabilities.telemetry
    .map(entry => entry.name)
    .filter(name => name !== 'snap')
  const collect = async () => {
    const snap = await pull('snap')
    for (const name of channels) await pull(name)
    return snap
  }
  const reads = () => mock.requests.map(r => `${r.cmd}:${r.param ?? ''}`).sort()

  try {
    await runtime.start()
    await collect() // first contact also probes the API version

    mock.requests.length = 0
    const snap = await collect()
    t.ok(snap.value.success)
    t.alike(reads(), [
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
  } finally {
    await runtime.stop()
    await mock.close()
  }
})
