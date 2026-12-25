'use strict';

const assert = require('node:assert/strict');
const { createMotionSnapshot, createReconnectSnapshot, restoreReconnectSnapshot, resolvePeerCapsuleCollisions, validPosition, acceptPresenceSequence, MIN_PEER_DISTANCE } = require('./room-physics');

assert.equal(validPosition({ x: 0, y: 0, z: 0, r: 0 }), true);
assert.equal(validPosition({ x: Infinity, y: 0, z: 0, r: 0 }), false);
assert.equal(validPosition({ x: 0, y: 2500, z: 0, r: 0 }), false);

const legacySequence = {};
assert.equal(acceptPresenceSequence({ x: 0 }, legacySequence), true);
assert.equal(legacySequence.presenceSequenceMode, undefined);
const orderedSequence = {};
assert.equal(acceptPresenceSequence({ q: 4 }, orderedSequence), true);
assert.equal(acceptPresenceSequence({ q: 6 }, orderedSequence), true);
assert.equal(orderedSequence.lastPresenceSequence, 6);
// A delayed older frame and a duplicate cannot replace the last accepted snapshot.
assert.equal(acceptPresenceSequence({ q: 5 }, orderedSequence), false);
assert.equal(acceptPresenceSequence({ q: 6 }, orderedSequence), false);
// Once a connection opts into ordered frames, omitting q cannot bypass the check.
assert.equal(acceptPresenceSequence({ x: 7 }, orderedSequence), false);
assert.equal(acceptPresenceSequence({ q: -1 }, orderedSequence), false);
assert.equal(acceptPresenceSequence({ q: 1.5 }, orderedSequence), false);
assert.equal(acceptPresenceSequence({ q: '7' }, orderedSequence), false);
assert.equal(acceptPresenceSequence({ q: 0x80000000 }, orderedSequence), false);
// A new socket starts a fresh sequence epoch after reconnect/join.
const reconnectedSequence = {};
assert.equal(acceptPresenceSequence({ q: 0 }, reconnectedSequence), true);
assert.equal(reconnectedSequence.lastPresenceSequence, 0);

const first = createMotionSnapshot({ x: 0, y: 0, z: 0, r: 0, mv: true, vx: 9999 }, null, 1000);
assert.ok(first);
assert.equal(first.vx, 0);
assert.equal(first.mv, false);
assert.equal(first.st, 1000);

const normal = createMotionSnapshot({ x: 1, y: 0, z: 0, r: 0.1, mv: false, vx: 9999, g: true }, first, 1100);
assert.ok(normal);
assert.ok(Math.abs(normal.x - 0.9) < 1e-9);
assert.ok(Math.abs(normal.vx - 9) < 1e-9);
assert.equal(normal.mv, true);
// The client says grounded, but the prior accepted snapshot was not supported.
assert.equal(normal.g, false);
assert.equal(normal.j, false);

const teleport = createMotionSnapshot({ x: 1000, y: 1000, z: 1000, r: 0 }, normal, 1200);
assert.ok(teleport);
assert.ok(Math.hypot(teleport.x - normal.x, teleport.z - normal.z) <= 0.900001);
assert.ok(Math.abs(teleport.y - normal.y) <= 1.000001);
assert.ok(Math.hypot(teleport.vx, teleport.vz) <= 9.0001);
assert.ok(Math.abs(teleport.vy) <= 10.0001);

// The server refuses to start a fresh jump from an airborne snapshot.
const airborneBeforeJump = { x: 0, y: 2, z: 0, r: 0, vx: 0, vy: 0, vz: 0,
  g: false, j: false, ja: false, c: false, st: 1250 };
const rejectedAirJump = createMotionSnapshot(
  { x: 0, y: 2.8, z: 0, r: 0, g: false, j: true }, airborneBeforeJump, 1350
);
assert.ok(rejectedAirJump);
assert.equal(rejectedAirJump.y, 2);
assert.equal(rejectedAirJump.vy, 0);
assert.equal(rejectedAirJump.ja, false);

// A client cannot spoof grounded in mid-air and use that claim to start a jump.
const spoofedGround = createMotionSnapshot(
  { x: 0, y: 2, z: 0, r: 0, g: true, j: false }, airborneBeforeJump, 1325
);
assert.equal(spoofedGround.g, false);
const spoofedJump = createMotionSnapshot(
  { x: 0, y: 2.8, z: 0, r: 0, g: false, j: true }, spoofedGround, 1375
);
assert.equal(spoofedJump.y, 2);
assert.equal(spoofedJump.ja, false);

// A jump request from the last accepted grounded frame is allowed.
const groundedBeforeJump = { x: 0, y: 0.512, z: 0, r: 0, vx: 0, vy: 0, vz: 0,
  g: true, j: false, ja: false, c: false, st: 1400 };
const approvedJump = createMotionSnapshot(
  { x: 0, y: 1.112, z: 0, r: 0, g: false, j: true }, groundedBeforeJump, 1500
);
assert.ok(approvedJump);
assert.ok(approvedJump.vy > 5.9);
assert.equal(approvedJump.ja, true);

// Releasing jump during ascent does not cancel the accepted airborne arc.
const continuedJump = createMotionSnapshot(
  { x: 0, y: 1.55, z: 0, r: 0, g: false, j: false }, approvedJump, 1550
);
assert.ok(continuedJump.y > approvedJump.y);
assert.equal(continuedJump.ja, true);

const ungroundedJump = createMotionSnapshot(
  { x: teleport.x, y: teleport.y + 3, z: teleport.z, r: 0, g: false, j: true },
  teleport, 1300
);
assert.ok(ungroundedJump);
assert.equal(ungroundedJump.y, teleport.y);
assert.equal(ungroundedJump.ja, false);

const stale = createMotionSnapshot(
  { x: ungroundedJump.x + 100, y: ungroundedJump.y, z: ungroundedJump.z, r: 0 },
  ungroundedJump, 9000
);
assert.ok(stale);
assert.ok(Math.abs(stale.x - ungroundedJump.x) <= 13.500001);

// Two capsule bases at the same height cannot occupy the same horizontal space.
const moverPrevious = { x: -0.2, y: 0, z: 0, st: 2000 };
const mover = createMotionSnapshot({ x: 0.05, y: 0, z: 0, r: 0 }, moverPrevious, 2100);
const corrected = resolvePeerCapsuleCollisions(
  mover, moverPrevious,
  [{ pid: 'p22', pres: { x: 0.35, y: 0, z: 0, st: 2100 } }],
  'p11'
);
assert.ok(Math.hypot(corrected.x - 0.35, corrected.z) >= MIN_PEER_DISTANCE - 1e-6);
assert.ok(Math.hypot(corrected.vx, corrected.vz) <= 9.0001);

// Players on vertically separated floors should not push each other.
const upper = createMotionSnapshot({ x: 0.1, y: 3, z: 0, r: 0 }, null, 2200);
const upperUnchanged = resolvePeerCapsuleCollisions(
  upper, null,
  [{ pid: 'p22', pres: { x: 0, y: 0, z: 0, st: 2200 } }],
  'p11'
);
assert.ok(Math.abs(upperUnchanged.x - 0.1) < 1e-9);

// Crouching reduces capsule height and prevents pushes across a nearby upper floor.
const crouched = createMotionSnapshot({ x: 0.1, y: 1, z: 0, r: 0, c: true }, null, 2250);
const crouchedUnchanged = resolvePeerCapsuleCollisions(
  crouched, null,
  [{ pid: 'p22', pres: { x: 0, y: 2.35, z: 0, c: false } }],
  'p11'
);
assert.ok(Math.abs(crouchedUnchanged.x - 0.1) < 1e-9);
const standing = createMotionSnapshot({ x: 0.1, y: 1, z: 0, r: 0, c: false }, null, 2260);
const standingSeparated = resolvePeerCapsuleCollisions(
  standing, null,
  [{ pid: 'p22', pres: { x: 0, y: 2.35, z: 0, c: false } }],
  'p11'
);
assert.ok(Math.hypot(standingSeparated.x, standingSeparated.z) >= MIN_PEER_DISTANCE - 1e-6);

// Exact coincidences use a deterministic separation direction.
const coincident = createMotionSnapshot({ x: 0, y: 0, z: 0, r: 0 }, null, 2300);
const firstCorrection = resolvePeerCapsuleCollisions(
  { ...coincident }, null, [{ pid: 'p22', pres: { x: 0, y: 0, z: 0 } }], 'p11'
);
const secondCorrection = resolvePeerCapsuleCollisions(
  { ...coincident }, null, [{ pid: 'p22', pres: { x: 0, y: 0, z: 0 } }], 'p11'
);
assert.equal(firstCorrection.x, secondCorrection.x);
assert.equal(firstCorrection.z, secondCorrection.z);
assert.ok(Math.abs(Math.hypot(firstCorrection.x, firstCorrection.z) - MIN_PEER_DISTANCE) < 1e-6);

assert.equal(createMotionSnapshot({ x: 1, y: NaN, z: 0, r: 0 }, first, 1100), null);

const { resolvePlaceGeometry } = require('./room-physics');

// Saved Studio parts block accepted movement, and the server sends the corrected pose back.
const wallPlace = {
  rev: 1, updated: 1,
  objs: JSON.stringify([{ id: 'wall', t: 'cube', p: [1, 1, 0], r: [0, 0, 0], s: [0.8, 2, 4] }])
};
const wallPrevious = { x: 0, y: 0.5, z: 0, st: 3000 };
const wallAttempt = { x: 0.5, y: 0.5, z: 0, r: 0, vx: 5, vy: 0, vz: 0, mv: true, st: 3100, c: false };
const wallCorrected = resolvePlaceGeometry(wallAttempt, wallPrevious, wallPlace);
assert.ok(wallCorrected.x < 0.31 && wallCorrected.x > 0.20);
assert.ok(Math.abs(wallCorrected.vx) < 3.1);
assert.equal(wallCorrected.mv, true);

// Standing on a platform top is valid; the floor must not eject a grounded player sideways.
const platformPlace = {
  rev: 1, updated: 1,
  objs: JSON.stringify([{ id: 'floor', t: 'plate', p: [0, 0, 0], r: [0, 0, 0], s: [8, 1, 8] }])
};
const standingOnFloor = { x: 0, y: 0.5, z: 0, r: 0, vx: 0, vy: 0, vz: 0, mv: false, st: 3200, c: false };
const floorResult = resolvePlaceGeometry({ ...standingOnFloor, g: false, j: false }, null, platformPlace);
assert.equal(floorResult.x, 0);
assert.equal(floorResult.z, 0);
assert.equal(floorResult.g, true);
assert.equal(floorResult.j, false);
assert.equal(floorResult.vy, 0);
assert.ok(Math.abs(floorResult.y - 0.512) < 1e-6);

// A crouching avatar can pass under a low part that blocks a standing avatar.
const lowLintel = {
  rev: 1, updated: 1,
  objs: JSON.stringify([{ id: 'lintel', t: 'cube', p: [0, 1.7, 0], r: [0, 0, 0], s: [3, 0.5, 3] }])
};
const crouchedUnderLintel = resolvePlaceGeometry(
  { x: 0, y: 0.2, z: 0, vx: 0, vy: 0, vz: 0, mv: false, st: 3300, c: true }, null, lowLintel
);
const standingAtLintel = resolvePlaceGeometry(
  { x: 0, y: 0.2, z: 0, vx: 0, vy: 0, vz: 0, mv: false, st: 3300, c: false }, null, lowLintel
);
assert.equal(crouchedUnderLintel.x, 0);
assert.ok(Math.abs(standingAtLintel.x) > 0.5 || Math.abs(standingAtLintel.z) > 0.5);

// Rotated Studio geometry uses transformed bounds, and imported models use their saved scale.
const rotatedPlace = {
  rev: 1, updated: 1,
  objs: JSON.stringify([{ id: 'rotated', t: 'cube', p: [0, 1, 0], r: [0, 90, 0], s: [4, 2, 0.4] }])
};
const rotated = resolvePlaceGeometry(
  { x: 0, y: 0.5, z: 0, vx: 0, vy: 0, vz: 0, mv: false, st: 3400 }, null, rotatedPlace
);
assert.ok(Math.abs(rotated.x) > 0.49);

const modelPlace = {
  rev: 1, updated: 1,
  objs: JSON.stringify([{ id: 'mesh', t: 'model', p: [0.8, 1, 0], r: [0, 0, 0], s: [0.8, 2, 4], src: 'mesh_abcd1234.glb' }])
};
const modelHit = resolvePlaceGeometry(
  { x: 0.5, y: 0.5, z: 0, vx: 0, vy: 0, vz: 0, mv: false, st: 3500 }, null, modelPlace
);
assert.ok(modelHit.x < 0.21);

// Non-solid sound/script objects do not create invisible walls.
const nonSolidPlace = {
  rev: 1, updated: 1,
  objs: JSON.stringify([{ id: 'snd', t: 'sound', p: [0, 1, 0], r: [0, 0, 0], s: [10, 10, 10] },
                        { id: 'script', t: 'bin', p: [0, 1, 0], r: [0, 0, 0], s: [10, 10, 10] }])
};
const nonSolid = resolvePlaceGeometry(
  { x: 0, y: 0.5, z: 0, vx: 0, vy: 0, vz: 0, mv: false, st: 3600 }, null, nonSolidPlace
);
assert.equal(nonSolid.x, 0);

// Geometry cache also refreshes when same-length JSON changes without a revision bump.
const sameLengthPlace = {
  rev: 7, updated: 7,
  objs: JSON.stringify([{ t: 'cube', p: [0.8, 1, 0], r: [0, 0, 0], s: [0.5, 2, 4] }])
};
const sameLengthOriginal = sameLengthPlace.objs;
const sameLengthFirst = resolvePlaceGeometry(
  { x: 0.5, y: 0.5, z: 0, vx: 0, vy: 0, vz: 0, st: 3750 }, null, sameLengthPlace
);
assert.ok(sameLengthFirst.x < 0.5);
const sameLengthReplacement = JSON.stringify([{ t: 'cube', p: [4.8, 1, 0], r: [0, 0, 0], s: [0.5, 2, 4] }]);
assert.equal(sameLengthReplacement.length, sameLengthOriginal.length);
sameLengthPlace.objs = sameLengthReplacement;
const sameLengthMoved = resolvePlaceGeometry(
  { x: 0.5, y: 0.5, z: 0, vx: 0, vy: 0, vz: 0, st: 3760 }, null, sameLengthPlace
);
assert.equal(sameLengthMoved.x, 0.5);

// The per-place collider cache refreshes when Studio saves a new revision.
const changingPlace = { rev: 1, updated: 1, objs: JSON.stringify([{ t: 'cube', p: [0.8, 1, 0], r: [0, 0, 0], s: [0.5, 2, 4] }]) };
const firstWall = resolvePlaceGeometry({ x: 0.5, y: 0.5, z: 0, vx: 0, vy: 0, vz: 0, st: 3700 }, null, changingPlace);
assert.ok(firstWall.x < 0.5);
changingPlace.rev = 2;
changingPlace.updated = 2;
changingPlace.objs = JSON.stringify([{ t: 'cube', p: [4, 1, 0], r: [0, 0, 0], s: [0.5, 2, 4] }]);
const movedWall = resolvePlaceGeometry({ x: 0.5, y: 0.5, z: 0, vx: 0, vy: 0, vz: 0, st: 3800 }, null, changingPlace);
assert.equal(movedWall.x, 0.5);

// Geometry correction never turns a blocked move into an over-limit teleport.
const farWall = {
  rev: 1, updated: 1,
  objs: JSON.stringify([{ t: 'cube', p: [20, 1, 0], r: [0, 0, 0], s: [40, 2, 4] }])
};
const capped = resolvePlaceGeometry(
  { x: 19, y: 0.5, z: 0, vx: 9, vy: 0, vz: 0, mv: true, st: 3900 },
  { x: 0, y: 0.5, z: 0, st: 3800 }, farWall
);
assert.equal(capped.x, 0);
assert.equal(capped.vx, 0);

// The server refuses to mark a client as grounded after leaving the last
// authoritative support face, even when the client continues to send g=true.
const ledgePlace = {
  rev: 1, updated: 1,
  objs: JSON.stringify([{ id: 'ledge', t: 'plate', p: [0, 0, 0], r: [0, 0, 0], s: [2, 1, 2] }])
};
const onLedge = resolvePlaceGeometry(
  { x: 0.2, y: 0.512, z: 0, vx: 0, vy: 0, vz: 0, g: true, j: false, ja: false, st: 3950, c: false },
  null, ledgePlace
);
assert.equal(onLedge.g, true);
const walkedOff = resolvePlaceGeometry(
  { x: 2, y: 0.512, z: 0, vx: 1, vy: 0, vz: 0, g: true, j: false, ja: false, st: 3960, c: false },
  onLedge, ledgePlace
);
assert.equal(walkedOff.g, false);

const landingPrevious = { x: 0, y: 1.0, z: 0, st: 4000, c: false };
const landingAttempt = { x: 0, y: -0.4, z: 0, vx: 0, vy: -8, vz: 0,
  mv: false, g: false, j: false, st: 4100, c: false };
const landed = resolvePlaceGeometry(landingAttempt, landingPrevious, platformPlace);
assert.ok(Math.abs(landed.y - (0.5 + 0.012)) < 1e-6);
assert.equal(landed.vy, 0);
assert.equal(landed.g, true);
assert.equal(landed.j, false);
assert.equal(landed.ja, false);

// A jump into the underside of a part stops at its bottom face instead of clipping through.
const ceilingPlace = {
  rev: 1, updated: 1,
  objs: JSON.stringify([{ id: 'ceiling', t: 'cube', p: [0, 0, 0], r: [0, 0, 0], s: [4, 1, 4] }])
};
const jumpPrevious = { x: 0, y: -2.5, z: 0, st: 4200, c: false };
const jumpAttempt = { x: 0, y: -0.2, z: 0, vx: 0, vy: 6, vz: 0,
  mv: false, g: false, j: true, st: 4300, c: false };
const ceilingHit = resolvePlaceGeometry(jumpAttempt, jumpPrevious, ceilingPlace);
assert.ok(Math.abs(ceilingHit.y - (-0.5 - 1.8 - 0.012)) < 1e-6);
assert.equal(ceilingHit.vy, 0);
assert.equal(ceilingHit.g, false);
assert.equal(ceilingHit.j, false);
assert.equal(ceilingHit.ja, false);

const { resolveRoomMotion } = require('./room-physics');
const wallAndPeerPlace = {
  rev: 1, updated: 1,
  objs: JSON.stringify([{ id: 'barrier', t: 'cube', p: [0.8, 1, 0], r: [0, 0, 0], s: [0.6, 2, 4] }])
};
const combined = resolveRoomMotion(
  { x: 0.15, y: 0.5, z: 0, vx: 1.5, vy: 0, vz: 0, r: 0, mv: true, st: 4400, c: false },
  { x: 0, y: 0.5, z: 0, st: 4300, c: false },
  wallAndPeerPlace,
  [{ pid: 'p22', pres: { x: -0.4, y: 0.5, z: 0, st: 4400 } }],
  'p11'
);
// The peer pushes toward the barrier, but the final map pass keeps the owner out of it.
assert.ok(combined.x <= 0.20);
assert.ok(Math.abs(combined.vx) <= 9.0001);
// Reconnect recovery restores only the same place and only inside the grace window.
// Stale momentum/ground/jump state is cleared to prevent a reconnect teleport.
const disconnectedPresence = { x: 4, y: 1.8, z: -2, r: 0.4, vx: 6, vy: 3, vz: -1,
  mv: true, g: true, j: true, ja: true, c: false, st: 5000 };
const reconnectSnapshot = createReconnectSnapshot('place-1|room-a', 'place-1',
  disconnectedPresence, 5000, 12000);
assert.ok(reconnectSnapshot);
const recoveredPresence = restoreReconnectSnapshot(reconnectSnapshot, 'place-1', 9000);
assert.ok(recoveredPresence);
assert.equal(recoveredPresence.x, 4);
assert.equal(recoveredPresence.y, 1.8);
assert.equal(recoveredPresence.vx, 0);
assert.equal(recoveredPresence.vy, 0);
assert.equal(recoveredPresence.vz, 0);
assert.equal(recoveredPresence.g, false);
assert.equal(recoveredPresence.ja, false);
assert.equal(recoveredPresence.st, 9000);
assert.equal(restoreReconnectSnapshot(reconnectSnapshot, 'another-place', 9000), null);
assert.equal(restoreReconnectSnapshot(reconnectSnapshot, 'place-1', 17001), null);

const airborneDisconnect = { x: 4.5, y: 3.2, z: -2, r: 0.4,
  vx: 0, vy: -5, vz: 0, mv: false, g: false, j: false, ja: true, c: false, st: 5100 };
const lastGroundedCheckpoint = { x: 3.0, y: 0.512, z: -1.5, r: 0.2,
  g: true, c: false, st: 5050 };
const rolledBackReconnect = createReconnectSnapshot(
  'place-1|room-a', 'place-1', airborneDisconnect, 5200, 12000, lastGroundedCheckpoint
);
assert.ok(rolledBackReconnect);
assert.equal(rolledBackReconnect.usedGroundedCheckpoint, true);
const rolledBackPresence = restoreReconnectSnapshot(rolledBackReconnect, 'place-1', 6200);
assert.ok(rolledBackPresence);
assert.equal(rolledBackPresence.x, 3.0);
assert.equal(rolledBackPresence.y, 0.512);
assert.equal(rolledBackPresence.z, -1.5);
assert.equal(rolledBackPresence.vx, 0);
assert.equal(rolledBackPresence.vy, 0);
assert.equal(rolledBackPresence.g, false);

// If the disconnect frame itself is grounded, it wins over an older checkpoint.
const groundedDisconnect = { ...disconnectedPresence, x: 8, y: 0.512, g: true, st: 5300 };
const currentGroundedReconnect = createReconnectSnapshot(
  'place-1|room-a', 'place-1', groundedDisconnect, 5300, 12000, lastGroundedCheckpoint
);
assert.equal(currentGroundedReconnect.usedGroundedCheckpoint, false);
assert.equal(currentGroundedReconnect.presence.x, 8);

console.log('Server room physics validation tests passed');
