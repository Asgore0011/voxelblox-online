'use strict';

const assert = require('node:assert/strict');
const { createMotionSnapshot, resolvePeerCapsuleCollisions, validPosition, MIN_PEER_DISTANCE } = require('./room-physics');

assert.equal(validPosition({ x: 0, y: 0, z: 0, r: 0 }), true);
assert.equal(validPosition({ x: Infinity, y: 0, z: 0, r: 0 }), false);
assert.equal(validPosition({ x: 0, y: 2500, z: 0, r: 0 }), false);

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
assert.equal(normal.g, true);
assert.equal(normal.j, false);

const teleport = createMotionSnapshot({ x: 1000, y: 1000, z: 1000, r: 0 }, normal, 1200);
assert.ok(teleport);
assert.ok(Math.hypot(teleport.x - normal.x, teleport.z - normal.z) <= 0.900001);
assert.ok(Math.abs(teleport.y - normal.y) <= 2.400001);
assert.ok(Math.hypot(teleport.vx, teleport.vz) <= 9.0001);
assert.ok(Math.abs(teleport.vy) <= 24.0001);

const jump = createMotionSnapshot({ x: teleport.x, y: teleport.y + 3, z: teleport.z, r: 0, g: false }, teleport, 1300);
assert.ok(jump);
assert.equal(jump.j, true);
assert.equal(jump.g, false);

const stale = createMotionSnapshot({ x: jump.x + 100, y: jump.y, z: jump.z, r: 0 }, jump, 9000);
assert.ok(stale);
assert.ok(Math.abs(stale.x - jump.x) <= 13.500001);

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
console.log('Server room physics validation tests passed');
