'use strict';

const assert = require('node:assert/strict');
const { normalizeAvatarState, canApplyAvatarState } = require('./avatar-state');

const normalized = normalizeAvatarState({
  eq: { shirt: 'blue', pants: 'u:owned123', hat: null, hc: '#AABBCC' },
  body: { rig: 'f', c: { head: '#ABCDEF', torso: '#112233', armL: null } }
});
assert.deepEqual(normalized, {
  eq: { shirt: 'blue', pants: 'u:owned123', hc: '#aabbcc' },
  body: { rig: 'f', c: { head: '#abcdef', torso: '#112233' } }
});
assert.equal(canApplyAvatarState(normalized, (slot, value) =>
  (slot === 'shirt' && value === 'blue') || (slot === 'pants' && value === 'u:owned123')), true);
assert.equal(canApplyAvatarState(normalized, (slot) => slot === 'shirt'), false,
  'an unavailable custom item must block the whole state');

const conflict = normalizeAvatarState({
  eq: { hat: 'cap', acc: 'glasses' }, body: { rig: 'm', c: {} }
});
assert.equal(canApplyAvatarState(conflict, () => true), false,
  'hat and face accessory cannot be equipped together');
assert.equal(normalizeAvatarState({ eq: [], body: { rig: 'm', c: {} } }), null);
assert.equal(normalizeAvatarState({ eq: { unknown: 'item' }, body: { rig: 'm', c: {} } }), null);
assert.equal(normalizeAvatarState({ eq: { hc: '#1234567' }, body: { rig: 'm', c: {} } }), null);
assert.equal(normalizeAvatarState({ eq: {}, body: { rig: 'robot', c: {} } }), null);
assert.equal(normalizeAvatarState({ eq: {}, body: { rig: 'm', c: { head: 'red' } } }), null);
assert.equal(normalizeAvatarState({
  eq: { shirt: 'x'.repeat(101) }, body: { rig: 'm', c: {} }
}), null);
assert.equal(normalizeAvatarState({ eq: {}, body: { rig: 'm', c: [], } }), null);

console.log('Avatar state validation tests passed');
