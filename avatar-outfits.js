'use strict';

const MAX_OUTFITS = 12;
const SLOT_KEYS = Object.freeze(['sh', 'hat', 'hair', 'acc', 'shirt', 'pants']);
const BODY_COLOR_KEYS = Object.freeze(['head', 'torso', 'armL', 'armR', 'legL', 'legR']);
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function normalizeOutfitPreset(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' && /^[a-f0-9]{16}$/i.test(raw.id) ? raw.id.toLowerCase() : '';
  const name = typeof raw.name === 'string' ? raw.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/\s+/g, ' ').slice(0, 32) : '';
  if (!id || !name) return null;

  const sourceEq = raw.eq && typeof raw.eq === 'object' && !Array.isArray(raw.eq) ? raw.eq : {};
  const eq = {};
  for (const key of SLOT_KEYS) {
    const value = sourceEq[key];
    if (typeof value === 'string' && value.length > 0 && value.length <= 100) eq[key] = value;
  }
  if (typeof sourceEq.hc === 'string' && HEX_COLOR.test(sourceEq.hc)) eq.hc = sourceEq.hc.toLowerCase();

  const sourceBody = raw.body && typeof raw.body === 'object' && !Array.isArray(raw.body) ? raw.body : {};
  const body = { rig: sourceBody.rig === 'f' ? 'f' : 'm', c: {} };
  const colors = sourceBody.c && typeof sourceBody.c === 'object' && !Array.isArray(sourceBody.c)
    ? sourceBody.c : {};
  for (const key of BODY_COLOR_KEYS) {
    if (typeof colors[key] === 'string' && HEX_COLOR.test(colors[key])) {
      body.c[key] = colors[key].toLowerCase();
    }
  }

  return {
    id,
    name,
    eq,
    body,
    createdAt: Math.max(0, Math.floor(Number(raw.createdAt) || 0)),
    updatedAt: Math.max(0, Math.floor(Number(raw.updatedAt) || 0))
  };
}

function canApplyOutfitPreset(preset, canUseItem) {
  if (!preset || typeof preset !== 'object' || !preset.eq ||
      typeof preset.eq !== 'object' || !preset.body ||
      !['m', 'f'].includes(preset.body.rig) || typeof canUseItem !== 'function') return false;
  for (const [slot, value] of Object.entries(preset.eq)) {
    if (slot === 'hc') {
      if (typeof value !== 'string' || !HEX_COLOR.test(value)) return false;
      continue;
    }
    if (!SLOT_KEYS.includes(slot) || typeof value !== 'string' ||
        !value || value.length > 100 || !canUseItem(slot, value)) return false;
  }
  if (preset.eq.hat && preset.eq.acc) return false;
  return true;
}

function normalizeOutfitList(raw) {
  if (!Array.isArray(raw)) return [];
  const result = [];
  const seen = new Set();
  for (let index = raw.length - 1; index >= 0 && result.length < MAX_OUTFITS; index--) {
    const preset = normalizeOutfitPreset(raw[index]);
    if (!preset || seen.has(preset.id)) continue;
    seen.add(preset.id);
    result.push(preset);
  }
  return result.reverse();
}

module.exports = {
  MAX_OUTFITS,
  SLOT_KEYS,
  BODY_COLOR_KEYS,
  normalizeOutfitPreset,
  normalizeOutfitList,
  canApplyOutfitPreset
};
