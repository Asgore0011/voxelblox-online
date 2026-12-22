'use strict';

const MAX_HORIZONTAL_SPEED = 36;
const MAX_VERTICAL_SPEED = 60;
const MIN_SAMPLE_SECONDS = 0.05;
const MAX_SAMPLE_SECONDS = 1.5;

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function validPosition(data) {
  return !!data && typeof data === 'object' &&
    Number.isFinite(data.x) && Number.isFinite(data.y) &&
    Number.isFinite(data.z) && Number.isFinite(data.r) &&
    Math.abs(data.x) <= 10000 && data.y >= -200 && data.y <= 2000 &&
    Math.abs(data.z) <= 10000 && Math.abs(data.r) <= 100;
}

/**
 * Create a server-timestamped movement snapshot.
 *
 * Coordinates are rate-limited relative to the last accepted snapshot. Client
 * velocity fields are intentionally ignored; velocity is derived from the
 * accepted displacement and server elapsed time.
 *
 * This is server-side kinematic validation, not collision simulation: the
 * current room server does not yet have a loaded collision world for each place.
 */
function createMotionSnapshot(data, previous, now = Date.now()) {
  if (!validPosition(data)) return null;
  if (!Number.isFinite(now)) return null;

  let x = data.x, y = data.y, z = data.z;
  let vx = 0, vy = 0, vz = 0;
  let dt = 0;

  if (previous && Number.isFinite(previous.x) && Number.isFinite(previous.y) &&
      Number.isFinite(previous.z) && Number.isFinite(previous.st)) {
    dt = clamp((now - previous.st) / 1000, MIN_SAMPLE_SECONDS, MAX_SAMPLE_SECONDS);

    const dx = x - previous.x;
    const dz = z - previous.z;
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

  const horizontalSpeed = Math.hypot(vx, vz);
  return {
    x, y, z, r: data.r,
    vx, vy, vz,
    mv: horizontalSpeed > 0.25,
    g: data.g === true && Math.abs(vy) < 0.5,
    j: vy > 1.5,
    c: data.c === true,
    st: Math.floor(now)
  };
}

module.exports = { createMotionSnapshot, validPosition };
