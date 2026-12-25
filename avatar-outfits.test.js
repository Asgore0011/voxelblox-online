'use strict';

const assert = require('node:assert/strict');
const { MAX_OUTFITS, normalizeOutfitPreset, normalizeOutfitList } = require('./avatar-outfits');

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
console.log('Avatar outfit normalization tests passed');
