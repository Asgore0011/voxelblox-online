'use strict';

const DEFAULT_ICE_SERVERS = Object.freeze([
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' })
]);
const MAX_SERVERS = 8;
const MAX_URLS_PER_SERVER = 8;
const MAX_URL_LENGTH = 512;
const MAX_CREDENTIAL_LENGTH = 512;

function validUrl(value) {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_URL_LENGTH &&
    !/\s|,/.test(value) &&
    /^(stun|stuns|turn|turns):[^\s,]+$/i.test(value);
}

function getIceServers(env = process.env) {
  const raw = typeof env.WEBRTC_ICE_SERVERS === 'string'
    ? env.WEBRTC_ICE_SERVERS.trim()
    : '';
  if (!raw) return DEFAULT_ICE_SERVERS.map(server => ({ ...server }));

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_SERVERS) {
      return DEFAULT_ICE_SERVERS.map(server => ({ ...server }));
    }
    const result = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('invalid ICE server');
      const urls = typeof entry.urls === 'string'
        ? [entry.urls]
        : Array.isArray(entry.urls) ? entry.urls : [];
      if (urls.length === 0 || urls.length > MAX_URLS_PER_SERVER || !urls.every(validUrl)) {
        throw new Error('invalid ICE URLs');
      }
      const hasUsername = Object.prototype.hasOwnProperty.call(entry, 'username');
      const hasCredential = Object.prototype.hasOwnProperty.call(entry, 'credential');
      if (hasUsername !== hasCredential) throw new Error('ICE credentials must be paired');
      const server = { urls: urls.length === 1 ? urls[0] : urls.slice() };
      if (hasUsername) {
        if (typeof entry.username !== 'string' || entry.username.length === 0 ||
            entry.username.length > MAX_CREDENTIAL_LENGTH ||
            typeof entry.credential !== 'string' || entry.credential.length === 0 ||
            entry.credential.length > MAX_CREDENTIAL_LENGTH) {
          throw new Error('invalid ICE credentials');
        }
        server.username = entry.username;
        server.credential = entry.credential;
      }
      result.push(server);
    }
    return result;
  } catch {
    return DEFAULT_ICE_SERVERS.map(server => ({ ...server }));
  }
}

module.exports = { getIceServers };
