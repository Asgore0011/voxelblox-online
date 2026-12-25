'use strict';

const assert = require('node:assert/strict');
const { MAX_OUTFITS, normalizeOutfitPreset, normalizeOutfitList, canApplyOutfitPreset } = require('./avatar-outfits');

const saved = normalizeOutfitPreset({
  id: '0123456789abcdef',
  name: '  Winter   Outfit  ',
  eq: { sh: 'blue', shirt: 'u:abc123', hc: '#AABBCC', unknown: 'ignored' },
  body: { rig: 'f', c: { head: '#ABCDEF', torso: '#112233', invalid: 'red' } },
  createdAt: 123.9,
  updatedAt: 456.2
});
assert.ok(saved);
assert.equal(saved.name, 'Winter Outfit');
assert.deepEqual(saved.eq, { sh: 'blue', shirt: 'u:abc123', hc: '#aabbcc' });
assert.deepEqual(saved.body, { rig: 'f', c: { head: '#abcdef', torso: '#112233' } });
assert.equal(saved.createdAt, 123);
assert.equal(saved.updatedAt, 456);

assert.equal(normalizeOutfitPreset(null), null);
assert.equal(normalizeOutfitPreset({ id: '../unsafe', name: 'Invalid' }), null);
assert.equal(normalizeOutfitPreset({ id: '0123456789abcdef', name: '   ' }), null);
assert.equal(normalizeOutfitPreset({
  id: '0123456789abcdef', name: 'bad colour', eq: { hc: '#123' }
}).eq.hc, undefined);

const validOwnedPreset = normalizeOutfitPreset({
  id: '1123456789abcdef',
  name: 'Owned set',
  eq: { shirt: 'u:owned123', hat: 'black' },
  body: { rig: 'm', c: {} }
});
assert.equal(canApplyOutfitPreset(validOwnedPreset, (slot, value) =>
  (slot === 'shirt' && value === 'u:owned123') || (slot === 'hat' && value === 'black')), true);
assert.equal(canApplyOutfitPreset(validOwnedPreset, (slot, value) =>
  slot === 'hat' && value === 'black'), false, 'unowned shirt must block outfit apply');
const conflictingHeadwear = normalizeOutfitPreset({
  id: '2123456789abcdef',
  name: 'Conflicting headwear',
  eq: { hat: 'black', acc: 'glasses' },
  body: { rig: 'm', c: {} }
});
assert.equal(canApplyOutfitPreset(conflictingHeadwear, () => true), false);
assert.equal(canApplyOutfitPreset(validOwnedPreset, null), false);

const many = Array.from({ length: MAX_OUTFITS + 3 }, (_, index) => ({
  id: index.toString(16).padStart(16, '0'),
  name: 'Outfit ' + index,
  eq: {},
  body: { rig: 'm', c: {} }
}));
const limited = normalizeOutfitList(many);
assert.equal(limited.length, MAX_OUTFITS);
assert.equal(limited[0].name, 'Outfit 3');
assert.deepEqual(normalizeOutfitList('not an array'), []);

const duplicateIds = normalizeOutfitList([
  { id: '3123456789abcdef', name: 'Old name', eq: {}, body: { rig: 'm', c: {} } },
  { id: '3123456789abcdef', name: 'Latest name', eq: {}, body: { rig: 'm', c: {} } }
]);
assert.equal(duplicateIds.length, 1);
assert.equal(duplicateIds[0].name, 'Latest name');
const cleanName = normalizeOutfitPreset({
  id: '4123456789abcdef', name: 'Bad' + String.fromCharCode(0) + '\nName', eq: {}, body: { rig: 'm', c: {} }
});
assert.equal(cleanName.name, 'BadName');
console.log('Avatar outfit normalization tests passed');
