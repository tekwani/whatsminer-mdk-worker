'use strict'

// Device reads shared by everything that asks for the same data.
//
// Outside a read cycle a read is shared only while it is in flight: once it
// settles nothing is kept, so a later read goes back to the device and fails
// if the device has stopped.
//
// A snap opens a read cycle (begin()). Inside it a successful read is also
// kept, so the snap and the telemetry channels read right after it cost one
// device request per underlying command instead of one per channel. A failed
// read is never kept. The cycle ends, and everything kept is dropped, when
// the next one begins, when clear() is called (every write does, since a
// write can change what the device reports), or maxAgeMs after it began,
// whichever comes first. A read still in flight when its cycle ends is not
// kept once it settles.
const DEFAULT_CYCLE_MAX_AGE_MS = 15000

class ReadCache {
  constructor ({ maxAgeMs = DEFAULT_CYCLE_MAX_AGE_MS, now = Date.now } = {}) {
    if (!(Number(maxAgeMs) >= 0)) throw new Error('ERR_READ_CYCLE_MAX_AGE_INVALID')
    this.maxAgeMs = Number(maxAgeMs)
    this.now = now
    this.entries = new Map()
    this.cycle = null
  }

  begin () {
    this.entries.clear()
    this.cycle = { endsAt: this.now() + this.maxAgeMs }
  }

  clear () {
    this.entries.clear()
    this.cycle = null
  }

  _expire () {
    if (!this.cycle || this.now() < this.cycle.endsAt) return
    this.cycle = null
    // Reads still in flight stay shared; only kept values are dropped.
    for (const [key, entry] of this.entries) {
      if (entry.settled) this.entries.delete(key)
    }
  }

  get (key, load) {
    this._expire()
    const existing = this.entries.get(key)
    if (existing) return existing.promise

    const entry = { cycle: this.cycle, settled: false, promise: null }
    const drop = () => {
      if (this.entries.get(key) === entry) this.entries.delete(key)
    }
    entry.promise = Promise.resolve().then(load)
    entry.promise.then(() => {
      entry.settled = true
      if (entry.cycle === null || entry.cycle !== this.cycle) drop()
    }, drop)
    this.entries.set(key, entry)
    return entry.promise
  }
}

module.exports = { ReadCache, DEFAULT_CYCLE_MAX_AGE_MS }
