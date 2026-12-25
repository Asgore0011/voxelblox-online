'use strict';

const { SLOT_KEYS, BODY_COLOR_KEYS, canApplyOutfitPreset } = require('./avatar-outfits');
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAvatarState(raw) {
  if (!isRecord(raw) || !isRecord(raw.eq) || !isRecord(raw.body)) return null;

  for (const key of Object.keys(raw.eq)) {
    if (key !== 'hc' && !SLOT_KEYS.includes(key)) return null;
  }

  const eq = {};
  for (const key of SLOT_KEYS) {
    if (!Object.hasOwn(raw.eq, key)) continue;
    const value = raw.eq[key];
    if (value === null || value === '') continue;
    if (typeof value !== 'string' || !value.trim() || value.length > 100) return null;
    eq[key] = value;
  }

  if (Object.hasOwn(raw.eq, 'hc')) {
    const hairColor = raw.eq.hc;
    if (hairColor !== null && hairColor !== '') {
      if (typeof hairColor !== 'string' || !HEX_COLOR.test(hairColor)) return null;
      eq.hc = hairColor.toLowerCase();
    }
  }

  if (raw.body.rig !== 'm' && raw.body.rig !== 'f') return null;
  const sourceColors = raw.body.c === undefined ? {} : raw.body.c;
  if (!isRecord(sourceColors)) return null;
  for (const key of Object.keys(sourceColors)) {
    if (!BODY_COLOR_KEYS.includes(key)) return null;
  }

  const colors = {};
  for (const key of BODY_COLOR_KEYS) {
    if (!Object.hasOwn(sourceColors, key)) continue;
    const value = sourceColors[key];
    if (value === null || value === '') continue;
    if (typeof value !== 'string' || !HEX_COLOR.test(value)) return null;
    colors[key] = value.toLowerCase();
  }

  return { eq, body: { rig: raw.body.rig, c: colors } };
}

function canApplyAvatarState(state, canUseItem) {
  if (!state || typeof state !== 'object') return false;
  return canApplyOutfitPreset({ eq: state.eq, body: state.body }, canUseItem);
}

module.exports = { normalizeAvatarState, canApplyAvatarState };
