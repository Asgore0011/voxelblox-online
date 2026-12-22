'use strict';

const assert = require('node:assert/strict');
const {
  createNetworkTelemetry,
  createPingPayload,
  recordPong,
  networkSnapshot
} = require('./network-telemetry');

const state = createNetworkTelemetry();
assert.deepEqual(networkSnapshot(state, 1000), {
  rttMs: null, quality: 'unknown', ageMs: null, samples: 0
});

const firstPing = createPingPayload(1000);
assert.ok(Buffer.isBuffer(firstPing));
assert.equal(firstPing.length, 8);
assert.equal(recordPong(state, firstPing, 1085), true);
assert.equal(state.rttMs, 85);
assert.deepEqual(networkSnapshot(state, 1085), {
  rttMs: 85, quality: 'good', ageMs: 0, samples: 1
});

// A rolling EWMA smooths spikes instead of making the quality indicator jump wildly.
assert.equal(recordPong(state, createPingPayload(2000), 2300), true);
assert.equal(Math.round(state.rttMs), 139);
assert.equal(networkSnapshot(state, 2300).quality, 'fair');

// Invalid, future-dated, stale and excessively delayed pong frames are ignored.
const beforeInvalid = { ...state };
assert.equal(recordPong(state, Buffer.from([1, 2, 3]), 2400), false);
assert.equal(recordPong(state, createPingPayload(3000), 2900), false);
assert.equal(recordPong(state, createPingPayload(1000), 62001), false);
assert.deepEqual(state, beforeInvalid);
assert.equal(networkSnapshot(state, 2300 + 75001).quality, 'unknown');
assert.equal(networkSnapshot(state, 2300 + 75001).rttMs, null);

assert.throws(() => createPingPayload(-1), RangeError);
assert.throws(() => createPingPayload(Number.MAX_SAFE_INTEGER + 1), RangeError);

console.log('Network telemetry tests passed');
