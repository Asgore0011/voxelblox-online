'use strict';

const MAX_HORIZONTAL_SPEED = 9;
const MAX_VERTICAL_SPEED = 10;
const MIN_SAMPLE_SECONDS = 0.05;
const MAX_SAMPLE_SECONDS = 1.5;
const PLAYER_RADIUS = 0.30;
const PLAYER_HEIGHT = 1.80;
const CROUCHING_PLAYER_HEIGHT = 1.20;
const MIN_PEER_DISTANCE = PLAYER_RADIUS * 2 + 0.02;

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function validPosition(data) {
  return !!data && typeof data === 'object' &&
    Number.isFinite(data.x) && Number.isFinite(data.y) &&
    Number.isFinite(data.z) && Number.isFinite(data.r) &&
    Math.abs(data.x) <= 10000 && data.y >= -200 && data.y <= 2000 &&
    Math.abs(data.z) <= 10000 && Math.abs(data.r) <= 100;
}

function createMotionSnapshot(data, previous, now = Date.now()) {
  if (!validPosition(data) || !Number.isFinite(now)) return null;

  let x = data.x, y = data.y, z = data.z;
  let vx = 0, vy = 0, vz = 0;
  let dt = 0;

  if (previous && Number.isFinite(previous.x) && Number.isFinite(previous.y) &&
      Number.isFinite(previous.z) && Number.isFinite(previous.st)) {
    dt = clamp((now - previous.st) / 1000, MIN_SAMPLE_SECONDS, MAX_SAMPLE_SECONDS);
    const dx = x - previous.x, dz = z - previous.z;
    const horizontalDistance = Math.hypot(dx, dz);
    const maxHorizontalDistance = MAX_HORIZONTAL_SPEED * dt;
    if (horizontalDistance > maxHorizontalDistance && horizontalDistance > 0) {
      const scale = maxHorizontalDistance / horizontalDistance;
      x = previous.x + dx * scale;
      z = previous.z + dz * scale;
    }

    const dy = y - previous.y;
    const maxVerticalDistance = MAX_VERTICAL_SPEED * dt;
    y = previous.y + clamp(dy, -maxVerticalDistance, maxVerticalDistance);
    vx = (x - previous.x) / dt;
    vy = (y - previous.y) / dt;
    vz = (z - previous.z) / dt;
  }

  return {
    x, y, z, r: data.r, vx, vy, vz,
    mv: Math.hypot(vx, vz) > 0.25,
    g: data.g === true && Math.abs(vy) < 0.5,
    j: vy > 1.5,
    c: data.c === true,
    st: Math.floor(now)
  };
}

function deterministicSeparation(peerId, localId) {
  const text = String(peerId || '') + ':' + String(localId || '');
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const angle = (hash >>> 0) / 0x100000000 * Math.PI * 2;
  return { x: Math.cos(angle), z: Math.sin(angle) };
}

/**
 * Server-side horizontal separation of overlapping player capsules.
 *
 * The place server currently does not load a collision representation of each
 * saved map, so this resolves player-vs-player overlaps only. It preserves the
 * movement speed cap after correction and derives a fresh velocity snapshot.
 */
function resolvePeerCapsuleCollisions(snapshot, previous, peers, localId = '') {
  if (!snapshot || !Array.isArray(peers)) return snapshot;
  let x = snapshot.x, z = snapshot.z;
  const y = snapshot.y;
  let corrected = false;

  for (let pass = 0; pass < 3; pass++) {
    let moved = false;
    for (const peer of peers) {
      if (!peer || peer.pid === localId || !peer.pres) continue;
      const other = peer.pres;
      if (![other.x, other.y, other.z].every(Number.isFinite)) continue;
      const localHeight = snapshot.c === true ? CROUCHING_PLAYER_HEIGHT : PLAYER_HEIGHT;
      const peerHeight = other.c === true ? CROUCHING_PLAYER_HEIGHT : PLAYER_HEIGHT;
      const verticalOverlap = y < other.y + peerHeight && y + localHeight > other.y;
      if (!verticalOverlap) continue;

      let dx = x - other.x, dz = z - other.z;
      let distance = Math.hypot(dx, dz);
      if (distance >= MIN_PEER_DISTANCE) continue;
      if (distance < 1e-6) {
        const fallback = deterministicSeparation(peer.pid, localId);
        dx = fallback.x; dz = fallback.z; distance = 1;
      }
      const scale = MIN_PEER_DISTANCE / distance;
      x = other.x + dx * scale;
      z = other.z + dz * scale;
      moved = true;
      corrected = true;
    }
    if (!moved) break;
  }

  if (!corrected) return snapshot;

  if (previous && Number.isFinite(previous.x) && Number.isFinite(previous.z) &&
      Number.isFinite(previous.st)) {
    const dt = clamp((snapshot.st - previous.st) / 1000, MIN_SAMPLE_SECONDS, MAX_SAMPLE_SECONDS);
    const dx = x - previous.x, dz = z - previous.z;
    const distance = Math.hypot(dx, dz);
    const maxDistance = MAX_HORIZONTAL_SPEED * dt;
    if (distance > maxDistance && distance > 0) {
      const scale = maxDistance / distance;
      x = previous.x + dx * scale;
      z = previous.z + dz * scale;
    }
    snapshot.vx = (x - previous.x) / dt;
    snapshot.vy = snapshot.vy || 0;
    snapshot.vz = (z - previous.z) / dt;
  }

  snapshot.x = x;
  snapshot.z = z;
  snapshot.mv = Math.hypot(snapshot.vx || 0, snapshot.vz || 0) > 0.25;
  return snapshot;
}

module.exports = {
  createMotionSnapshot,
  resolvePeerCapsuleCollisions,
  validPosition,
  PLAYER_RADIUS,
  PLAYER_HEIGHT,
  MIN_PEER_DISTANCE
};
