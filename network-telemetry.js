'use strict';

const PING_BYTES = 8;
const STALE_AFTER_MS = 75000;
const MAX_SAMPLE_MS = 60000;
const EWMA_ALPHA = 0.25;

function createNetworkTelemetry() {
  return { rttMs: null, lastPongAt: 0, samples: 0 };
}

function createPingPayload(now = Date.now()) {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new RangeError('Ping timestamp must be a non-negative safe integer');
  }
  const payload = Buffer.alloc(PING_BYTES);
  payload.writeBigUInt64BE(BigInt(now), 0);
  return payload;
}

function recordPong(state, payload, now = Date.now()) {
  if (!state || typeof state !== 'object' ||
      !Buffer.isBuffer(payload) || payload.length !== PING_BYTES ||
      !Number.isFinite(now) || now < 0) return false;

  let sentAt;
  try {
    const raw = payload.readBigUInt64BE(0);
    if (raw > BigInt(Number.MAX_SAFE_INTEGER)) return false;
    sentAt = Number(raw);
  } catch {
    return false;
  }

  const sample = now - sentAt;
  if (!Number.isFinite(sample) || sample < 0 || sample > MAX_SAMPLE_MS) return false;

  state.rttMs = Number.isFinite(state.rttMs)
    ? state.rttMs * (1 - EWMA_ALPHA) + sample * EWMA_ALPHA
    : sample;
  state.lastPongAt = Math.floor(now);
  state.samples = Math.min(1000000, (Number.isSafeInteger(state.samples) && state.samples > 0 ? state.samples : 0) + 1);
  return true;
}

function networkSnapshot(state, now = Date.now()) {
  const samples = state && Number.isSafeInteger(state.samples) && state.samples > 0
    ? state.samples
    : 0;
  const lastPongAt = state && Number.isFinite(state.lastPongAt) ? state.lastPongAt : 0;
  const fresh = lastPongAt > 0 && Number.isFinite(now) && now >= lastPongAt &&
    now - lastPongAt <= STALE_AFTER_MS;
  const rttMs = fresh && state && Number.isFinite(state.rttMs)
    ? Math.max(0, Math.round(state.rttMs))
    : null;
  const quality = rttMs === null
    ? 'unknown'
    : rttMs <= 120 ? 'good' : rttMs <= 300 ? 'fair' : 'poor';
  return {
    rttMs,
    quality,
    ageMs: fresh ? Math.max(0, Math.round(now - lastPongAt)) : null,
    samples
  };
}

module.exports = {
  createNetworkTelemetry,
  createPingPayload,
  recordPong,
  networkSnapshot
};
