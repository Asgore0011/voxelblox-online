'use strict';

const assert = require('node:assert/strict');
const { getIceServers } = require('./voice-ice');

const fallback = [{ urls: 'stun:stun.l.google.com:19302' }];
assert.deepEqual(getIceServers({}), fallback);
assert.deepEqual(getIceServers({ WEBRTC_ICE_SERVERS: '{broken' }), fallback);
assert.deepEqual(getIceServers({ WEBRTC_ICE_SERVERS: '[]' }), fallback);

const configured = getIceServers({
  WEBRTC_ICE_SERVERS: JSON.stringify([
    { urls: ['stun:stun.example.net:3478', 'turns:turn.example.net:5349?transport=tcp'],
      username: 'voxelblox-test-user', credential: 'test-secret' }
  ])
});
assert.deepEqual(configured, [{
  urls: ['stun:stun.example.net:3478', 'turns:turn.example.net:5349?transport=tcp'],
  username: 'voxelblox-test-user',
  credential: 'test-secret'
}]);

// A typo or an untrusted URL must not leak into the peer configuration.
assert.deepEqual(getIceServers({
  WEBRTC_ICE_SERVERS: JSON.stringify([{ urls: 'https://attacker.example' }])
}), fallback);
assert.deepEqual(getIceServers({
  WEBRTC_ICE_SERVERS: JSON.stringify([{ urls: 'turn:turn.example.net:3478', username: 'only-user' }])
}), fallback);
assert.deepEqual(getIceServers({
  WEBRTC_ICE_SERVERS: JSON.stringify([{ urls: 'turn:turn.example.net:3478', username: 'u', credential: 'x'.repeat(513) }])
}), fallback);
assert.deepEqual(getIceServers({
  WEBRTC_ICE_SERVERS: JSON.stringify(Array.from({ length: 9 }, (_, i) => ({ urls: `stun:s${i}.example.net:3478` })))
}), fallback);

console.log('WebRTC ICE server configuration tests passed');
