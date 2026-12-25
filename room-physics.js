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

function acceptPresenceSequence(data, connection) {
  if (!data || typeof data !== 'object' || !connection || typeof connection !== 'object') return false;
  const hasSequence = Object.prototype.hasOwnProperty.call(data, 'q');
  const mode = connection.presenceSequenceMode || 'legacy';
  // Older clients do not send q. Keep that protocol working until a client opts in.
  if (!hasSequence) return mode !== 'sequenced';

  const sequence = data.q;
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > 0x7fffffff) return false;
  const last = Number.isSafeInteger(connection.lastPresenceSequence)
    ? connection.lastPresenceSequence : -1;
  if (mode === 'sequenced' && sequence <= last) return false;

  connection.presenceSequenceMode = 'sequenced';
  connection.lastPresenceSequence = sequence;
  return true;
}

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
  let jumpActive = !!(previous && previous.ja === true);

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

    const groundedBefore = previous.g === true;
    const jumpRequested = data.j === true;
    const legacyClient = typeof data.j !== 'boolean';

    // Consume a jump press from the last server-accepted grounded frame. This
    // also handles the input frame before vertical displacement becomes visible.
    if (groundedBefore && !previous.ja && jumpRequested) jumpActive = true;

    // Legacy clients may omit the jump bit, but upward motion is still allowed
    // only when the previous server snapshot was grounded.
    if (!jumpActive && vy > 0.5) {
      if (groundedBefore && legacyClient) {
        jumpActive = true;
      } else {
        y = previous.y;
        vy = 0;
      }
    }
    // A jump remains active after the button is released; only a server-verified
    // support contact can end the airborne arc.
    if (previous.ja === true) jumpActive = true;

    vz = (z - previous.z) / dt;
  }

  // A client cannot manufacture a grounded state by sending g=true while
  // airborne. Grounded is carried forward only from the last server-accepted
  // support state; resolvePlaceGeometry below independently verifies support
  // against the saved Studio collision geometry.
  const groundedHint = !!(previous && previous.g === true && data.g === true &&
    Math.abs(vy) < 0.5 && data.j !== true);
  if (groundedHint && vy <= 0.5 && data.j !== true) jumpActive = false;

  return {
    x, y, z, r: data.r, vx, vy, vz,
    mv: Math.hypot(vx, vz) > 0.25,
    g: groundedHint && !jumpActive,
    j: vy > 1.5,
    ja: jumpActive,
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


const PLACE_COLLIDER_CACHE = new WeakMap();
const MAX_PLACE_COLLIDERS = 8192;
const COLLIDABLE_TYPES = new Set(['cube', 'plate', 'sphere', 'cyl', 'cone', 'model']);
const COLLISION_EPSILON = 0.012;

function placeColliders(place) {
  if (!place || typeof place !== 'object') return [];
  const raw = place.objs;
  let serialized = '';
  try {
    serialized = typeof raw === 'string' ? raw : Array.isArray(raw) ? JSON.stringify(raw) : '';
  } catch {
    serialized = '';
  }
  // Hash the actual geometry payload: revision/length alone can collide when
  // a Studio object is replaced by another object with the same JSON length.
  let geometryHash = 2166136261;
  for (let i = 0; i < serialized.length; i++) {
    geometryHash ^= serialized.charCodeAt(i);
    geometryHash = Math.imul(geometryHash, 16777619);
  }
  const signature = String(place.rev || 0) + ':' + String(place.updated || 0) + ':' +
    serialized.length + ':' + (geometryHash >>> 0).toString(16);
  const cached = PLACE_COLLIDER_CACHE.get(place);
  if (cached && cached.signature === signature) return cached.colliders;

  let objects = [];
  try {
    objects = Array.isArray(raw) ? raw : typeof raw === 'string' ? JSON.parse(raw) : [];
  } catch {
    objects = [];
  }
  const colliders = [];
  if (Array.isArray(objects)) {
    for (const object of objects) {
      if (colliders.length >= MAX_PLACE_COLLIDERS) break;
      if (!object || typeof object !== 'object' || !COLLIDABLE_TYPES.has(object.t)) continue;
      const position = object.p, size = object.s;
      if (!Array.isArray(position) || !Array.isArray(size) ||
          position.length < 3 || size.length < 3) continue;
      const [x, y, z] = position.map(Number);
      const [sx, sy, sz] = size.map(Number);
      if (![x, y, z, sx, sy, sz].every(Number.isFinite) ||
          Math.abs(x) > 5000 || Math.abs(y) > 5000 || Math.abs(z) > 5000 ||
          sx <= 0 || sy <= 0 || sz <= 0 || sx > 1000 || sy > 1000 || sz > 1000) continue;
      const rotation = Array.isArray(object.r) ? object.r : [0, 0, 0];
      const rx = clamp((Number(rotation[0]) || 0) * Math.PI / 180, -Math.PI * 20, Math.PI * 20);
      const ry = clamp((Number(rotation[1]) || 0) * Math.PI / 180, -Math.PI * 20, Math.PI * 20);
      const rz = clamp((Number(rotation[2]) || 0) * Math.PI / 180, -Math.PI * 20, Math.PI * 20);
      const cx = Math.cos(rx), sxr = Math.sin(rx);
      const cy = Math.cos(ry), syr = Math.sin(ry);
      const cz = Math.cos(rz), szr = Math.sin(rz);

      // Rz * Ry * Rx; use the resulting world-space AABB so pitched/rolled Studio parts
      // remain solid rather than letting players pass through their rotated corners.
      const m00 = cz * cy;
      const m01 = cz * syr * sxr - szr * cx;
      const m02 = cz * syr * cx + szr * sxr;
      const m10 = szr * cy;
      const m11 = szr * syr * sxr + cz * cx;
      const m12 = szr * syr * cx - cz * sxr;
      const m20 = -syr;
      const m21 = cy * sxr;
      const m22 = cy * cx;
      const hx = Math.abs(m00) * sx * 0.5 + Math.abs(m01) * sy * 0.5 + Math.abs(m02) * sz * 0.5;
      const hy = Math.abs(m10) * sx * 0.5 + Math.abs(m11) * sy * 0.5 + Math.abs(m12) * sz * 0.5;
      const hz = Math.abs(m20) * sx * 0.5 + Math.abs(m21) * sy * 0.5 + Math.abs(m22) * sz * 0.5;
      colliders.push({ minX: x - hx, maxX: x + hx, minY: y - hy, maxY: y + hy,
        minZ: z - hz, maxZ: z + hz });
    }
  }
  PLACE_COLLIDER_CACHE.set(place, { signature, colliders });
  return colliders;
}

/**
 * Resolve the local player's upright capsule against the saved place's part geometry.
 * Studio transforms are treated as conservative world-space AABBs after full Euler rotation.
 * The previous accepted position is retained when a geometry correction would exceed the
 * normal horizontal movement budget, preventing a correction from becoming a teleport.
 */
function resolvePlaceGeometry(snapshot, previous, place) {
  if (!snapshot) return snapshot;
  if (!place || typeof place !== 'object') {
    // Without authoritative geometry there is no server proof of support.
    if (snapshot.g === true) snapshot.g = false;
    return snapshot;
  }
  const colliders = placeColliders(place);
  if (!colliders.length) {
    if (snapshot.g === true) snapshot.g = false;
    return snapshot;
  }

  let x = snapshot.x, y = snapshot.y, z = snapshot.z;
  const height = snapshot.c === true ? CROUCHING_PLAYER_HEIGHT : PLAYER_HEIGHT;
  const previousHeight = previous && previous.c === true ? CROUCHING_PLAYER_HEIGHT : PLAYER_HEIGHT;
  let corrected = false;
  let hasSupport = false;

  for (let pass = 0; pass < 4; pass++) {
    let moved = false;
    for (const box of colliders) {
      const closestX = clamp(x, box.minX, box.maxX);
      const closestZ = clamp(z, box.minZ, box.maxZ);
      let dx = x - closestX, dz = z - closestZ;
      const horizontalGap = Math.hypot(dx, dz);
      if (horizontalGap >= PLAYER_RADIUS) continue;

      // A near-zero vertical gap to a supporting face is server-grounded even
      // if a client sends a stale/false hint. Remember support for the final
      // grounded-state validation too, so walking off an edge clears grounded.
      const supportY = box.maxY + COLLISION_EPSILON;
      if (Math.abs(y - supportY) <= 0.06 && horizontalGap <= PLAYER_RADIUS &&
          (snapshot.vy || 0) <= 0.5) hasSupport = true;
      if (Math.abs(y - supportY) <= 0.06 && (snapshot.vy || 0) <= 0.5) {
        const supportChanged = Math.abs(y - supportY) > 0.001 ||
          (snapshot.vy || 0) !== 0 || snapshot.g !== true || snapshot.j === true;
        if (supportChanged) {
          y = supportY;
          snapshot.vy = 0;
          snapshot.g = true;
          snapshot.j = false;
          snapshot.ja = false;
          corrected = true;
          moved = true;
        }
        continue;
      }

      // Sweep the avatar's vertical interval between accepted samples. Land on
      // the top face while falling, and stop upward motion at the underside.
      const hasPreviousY = previous && Number.isFinite(previous.y);
      const previousTop = hasPreviousY ? previous.y + previousHeight : NaN;
      const descendingAcrossTop = hasPreviousY && previous.y >= box.maxY - 0.001 &&
        y < box.maxY && (snapshot.vy || 0) < -0.001;
      if (descendingAcrossTop) {
        y = box.maxY + COLLISION_EPSILON;
        snapshot.vy = 0;
        snapshot.g = true;
        snapshot.j = false;
        snapshot.ja = false;
        corrected = true;
        moved = true;
        continue;
      }
      const ascendingIntoUnderside = hasPreviousY && previousTop <= box.minY + 0.001 &&
        y + height > box.minY && (snapshot.vy || 0) > 0.001;
      if (ascendingIntoUnderside) {
        y = box.minY - height - COLLISION_EPSILON;
        snapshot.vy = 0;
        snapshot.g = false;
        snapshot.j = false;
        snapshot.ja = false;
        corrected = true;
        moved = true;
        continue;
      }

      // Touching a top face is valid grounding; only resolve side/embedded overlap.
      if (y >= box.maxY - 0.03 || y + height <= box.minY + 0.001) continue;

      const distance = Math.hypot(dx, dz);
      if (distance > 1e-6) {
        const push = PLAYER_RADIUS - distance + COLLISION_EPSILON;
        x += dx / distance * push;
        z += dz / distance * push;
      } else {
        // The player's centre is inside the box. Move out through its nearest face.
        const choices = [
          { distance: x - box.minX + PLAYER_RADIUS + COLLISION_EPSILON, axis: 'x', value: box.minX - PLAYER_RADIUS - COLLISION_EPSILON },
          { distance: box.maxX - x + PLAYER_RADIUS + COLLISION_EPSILON, axis: 'x', value: box.maxX + PLAYER_RADIUS + COLLISION_EPSILON },
          { distance: z - box.minZ + PLAYER_RADIUS + COLLISION_EPSILON, axis: 'z', value: box.minZ - PLAYER_RADIUS - COLLISION_EPSILON },
          { distance: box.maxZ - z + PLAYER_RADIUS + COLLISION_EPSILON, axis: 'z', value: box.maxZ + PLAYER_RADIUS + COLLISION_EPSILON }
        ];
        choices.sort((a, b) => a.distance - b.distance);
        if (choices[0].axis === 'x') x = choices[0].value;
        else z = choices[0].value;
      }
      moved = true;
      corrected = true;
    }
    if (!moved) break;
  }

  if (snapshot.g === true && !hasSupport && (snapshot.vy || 0) <= 0.5) {
    snapshot.g = false;
    if (snapshot.ja !== true) snapshot.j = false;
    corrected = true;
  }
  if (!corrected) return snapshot;
  if (previous && Number.isFinite(previous.x) && Number.isFinite(previous.z) &&
      Number.isFinite(previous.st) && Number.isFinite(snapshot.st)) {
    const dt = clamp((snapshot.st - previous.st) / 1000, MIN_SAMPLE_SECONDS, MAX_SAMPLE_SECONDS);
    const distance = Math.hypot(x - previous.x, z - previous.z);
    if (distance > MAX_HORIZONTAL_SPEED * dt) {
      // Previous position was already server-accepted; stop at it rather than clipping through.
      x = previous.x;
      z = previous.z;
    }
    snapshot.vx = (x - previous.x) / dt;
    snapshot.vz = (z - previous.z) / dt;
  }
  snapshot.x = x;
  snapshot.y = y;
  snapshot.z = z;
  snapshot.mv = Math.hypot(snapshot.vx || 0, snapshot.vz || 0) > 0.25;
  return snapshot;
}


const DEFAULT_RECONNECT_GRACE_MS = 12000;

function createReconnectSnapshot(roomId, placeId, presence, now = Date.now(),
                                 graceMs = DEFAULT_RECONNECT_GRACE_MS, lastGroundedPresence = null) {
  if (typeof roomId !== 'string' || !roomId || typeof placeId !== 'string' || !placeId ||
      !presence || !validPosition(presence) || !Number.isFinite(now) ||
      !Number.isFinite(graceMs) || graceMs <= 0) return null;

  // If the socket disappears in mid-air, recover to the latest server-verified
  // support point instead of restoring an ungrounded position over a gap.
  const useGroundedCheckpoint = presence.g !== true &&
    lastGroundedPresence && validPosition(lastGroundedPresence) &&
    lastGroundedPresence.g === true;
  const recoveryPresence = useGroundedCheckpoint ? lastGroundedPresence : presence;
  return {
    roomId,
    placeId,
    expiresAt: Math.floor(now + Math.min(graceMs, 30000)),
    usedGroundedCheckpoint: !!useGroundedCheckpoint,
    presence: {
      ...recoveryPresence,
      vx: 0, vy: 0, vz: 0, mv: false,
      g: false, j: false, ja: false,
      st: Math.floor(now)
    }
  };
}

function restoreReconnectSnapshot(saved, placeId, now = Date.now()) {
  if (!saved || typeof saved !== 'object' || saved.placeId !== placeId ||
      !Number.isFinite(saved.expiresAt) || !Number.isFinite(now) ||
      saved.expiresAt < now || !saved.presence || !validPosition(saved.presence)) return null;
  return {
    ...saved.presence,
    vx: 0, vy: 0, vz: 0, mv: false,
    g: false, j: false, ja: false,
    st: Math.floor(now)
  };
}

function resolveRoomMotion(snapshot, previous, place, peers, localId = '') {
  const mapResolved = resolvePlaceGeometry(snapshot, previous, place);
  const peerResolved = resolvePeerCapsuleCollisions(mapResolved, previous, peers, localId);
  return resolvePlaceGeometry(peerResolved, previous, place);
}

module.exports = {
  createMotionSnapshot,
  acceptPresenceSequence,
  createReconnectSnapshot,
  restoreReconnectSnapshot,
  resolvePeerCapsuleCollisions,
  resolvePlaceGeometry,
  resolveRoomMotion,
  validPosition,
  PLAYER_RADIUS,
  PLAYER_HEIGHT,
  MIN_PEER_DISTANCE
};
