#!/usr/bin/env node
'use strict';
// Секреты Turso берутся только из переменных окружения Render.
const TURSO_DATABASE_URL = String(process.env.TURSO_DATABASE_URL || '').trim();
const TURSO_AUTH_TOKEN = String(process.env.TURSO_AUTH_TOKEN || '').trim();
const TURSO_ENABLED = !!(TURSO_DATABASE_URL && TURSO_AUTH_TOKEN);
if (!!TURSO_DATABASE_URL !== !!TURSO_AUTH_TOKEN) throw new Error('Для Turso нужны обе переменные TURSO_DATABASE_URL и TURSO_AUTH_TOKEN.');
if (TURSO_ENABLED) process.env.STORAGE = 'json';
else process.env.STORAGE = process.env.STORAGE || 'json';
// VoxelBlox сервер v3: раздаёт игру, серверная авторизация, аккаунты/плейсы (data.json), мультиплеер в комнатах.
//
// Безопасность (всё проверяется на сервере, клиенту не доверяем):
//  - пароли: scrypt + индивидуальная соль, сравнение за постоянное время; пароль не хранится и не логируется
//  - сессии: случайный 256-битный токен, в базе хранится только его SHA-256, срок жизни 30 дней
//  - права: аккаунты закрыты полностью; плейсы может менять/удалять только владелец; магазин и монеты считает сервер
//  - лимиты: попытки входа по IP и по нику, регистрации по IP, скорость сообщений, размер данных, соединения с одного IP
//  - данные плейсов проверяются и очищаются (структура, размеры, цвета, числа), имена/чат — от управляющих символов
//  - имя и одежда игрока в мультиплеере берутся из аккаунта на сервере — подделать нельзя
//
// Переменные окружения: PORT, DATA_DIR, TRUST_PROXY (число прокси перед сервером), REQUIRE_HTTPS=1,
//   ALLOWED_ORIGINS (через запятую, если игра открывается с другого домена), MAX_ROOM, MAX_CONN, MAX_CONN_IP.
//   WebRTC ICE: WEBRTC_ICE_SERVERS — JSON-массив STUN/TURN серверов с опциональными username/credential.
//   Почта (привязка e-mail и восстановление пароля): SMTP_HOST, SMTP_PORT (465 или 587), SMTP_USER, SMTP_PASS, SMTP_FROM.
//   Без SMTP_HOST коды из писем печатаются в консоль сервера (удобно для локальной игры).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), net = require('net'), tls = require('tls');
const { createMotionSnapshot, createReconnectSnapshot, restoreReconnectSnapshot, resolveRoomMotion, validPosition, acceptPresenceSequence } = require('./room-physics');
const { getIceServers } = require('./voice-ice');
const { MAX_OUTFITS, normalizeOutfitPreset, normalizeOutfitList, canApplyOutfitPreset } = require('./avatar-outfits');
const { normalizeAvatarState, canApplyAvatarState } = require('./avatar-state');
const { filterAvatarCatalog, decorateCatalogItem } = require('./avatar-catalog');
let WebSocketServer;
try { ({ WebSocketServer } = require('ws')) } catch { ({ WebSocketServer } = require('./vendor/ws')) }   // нужен пакет ws: npm install

// ===================== настройки =====================
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || __dirname;
try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch { }
const FILE = path.join(DATA_DIR, 'data.json');
const PUB = path.join(__dirname, 'public');
const REQUIRE_HTTPS = process.env.REQUIRE_HTTPS === '1';
const MAX_ROOM = +process.env.MAX_ROOM || 10;   // игроков на одном сервере (ОШИБКА 416, если сервер полон)
const MAX_CONN = +process.env.MAX_CONN || 5000;
const MAX_CONN_IP = +process.env.MAX_CONN_IP || 30;
const SESSION_MS = 30 * 864e5;
const MAX_SESSIONS_PER_USER = 10;
const MAX_PLACES_PER_USER = 30;
const MAX_OBJS = 1500, MAX_SCRIPTS = 20, MAX_LUA = 50000, MAX_SRC = 900000, MAX_CONTENT = 4000000, MAX_AUDIO = 1600000;
const ICON_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+\/]+={0,2})$/, AUDIO_RE = /^data:audio\/[a-z0-9.+-]+;base64,[A-Za-z0-9+\/]+={0,2}$/i;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
// TRUST_PROXY: сколько прокси стоит перед сервером (Render/Railway/Fly = 1, Cloudflare + платформа = 2).
// Не задано — доверяем X-Forwarded-For только если соединение пришло с локальной/частной сети.
const TRUST_HOPS = process.env.TRUST_PROXY == null || process.env.TRUST_PROXY === '' ? null
  : process.env.TRUST_PROXY === 'true' ? 1 : Math.max(0, parseInt(process.env.TRUST_PROXY, 10) || 0);

const log = (...a) => console.log(new Date().toISOString(), ...a);
class Err extends Error { constructor(msg, code) { super(msg); this.code = code } }
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function headersForKiloFallback(apiKey) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  return headers;
}
const nul = () => Object.create(null);   // объекты без прототипа: ник "__proto__" не сломает сервер
const EMAIL_RE = /^[A-Za-z0-9._%+\-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9\-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9\-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,24}$/;
const EMAILS = new Map();   // подтверждённая почта -> ключ аккаунта (одна почта = один аккаунт)

// ===================== магазин (цены — только на сервере) =====================
const SHOP = [['sh', null, 0], ['sh', '#e74c3c', 50], ['sh', '#3498db', 50], ['sh', '#2ecc71', 50], ['sh', '#f1c40f', 60], ['sh', '#9b59b6', 80], ['sh', '#222222', 80],
  ['hat', null, 0], ['hat', 'cube', 150], ['hat', 'tall', 200], ['hat', 'crown', 500],
  ['shirt','blue',0],['shirt','red',50],['shirt','green',50],['shirt','purple',80],['shirt','black',80],
  ['pants','black',0],['pants','jeans',70],['pants','gray',50],['pants','olive',90],['pants','cargo',100],
  ['hair','brown',0],['hair','black',70],['hair','blond',80],['hair','spiky',100],['hair','long',120],
  ['hair','pack_01',0],['hair','pack_02',70],['hair','pack_03',90],['hair','pack_04',70],['hair','pack_05',90],['hair','pack_06',90],['hair','pack_07',100],['hair','pack_08',0],['hair','pack_09',110],['hair','pack_10',120],['hair','pack_11',120],['hair','pack_12',120],['hair','pack_13',130],['hair','pack_14',150]];
const shopItem = (k, val) => SHOP.find(i => i[0] === k && i[1] === val) || null;
const shopKey = (k, val) => k + ':' + val;
// ===================== яйца (шансы и цена — только на сервере) =====================
const EGG = { price: 250, pets: [
  { id: 'cat', n: 'Cube Cat', e: '🐱', r: 'Common', w: 35 }, { id: 'slime', n: 'Slime', e: '🟢', r: 'Common', w: 25 },
  { id: 'fox', n: 'Fox', e: '🦊', r: 'Uncommon', w: 15 }, { id: 'owl', n: 'Owl', e: '🦉', r: 'Rare', w: 10 },
  { id: 'phx', n: 'Phoenix', e: '🔥', r: 'Epic', w: 10 }, { id: 'dragon', n: 'Dragon', e: '🐲', r: 'Legendary', w: 5 }] };
const EGG_IDS = new Set(EGG.pets.map(p => p.id)), EGG_W = EGG.pets.reduce((s, p) => s + p.w, 0);
function rollPet() { let x = crypto.randomInt(EGG_W); for (const p of EGG.pets) { if (x < p.w) return p; x -= p.w } return EGG.pets[0] }

const UKEY = /^u:[a-z0-9]{6,24}$/, OWN_FREE = Object.create(null);
const CENTER_TYPES = new Set(['friend_request','friend_accepted','game_invite','collab_invite','collab_accepted','announcement','message']);   // OWN_FREE: заполняется своими вещами (бесплатно для автора)
const canonicalFastFoodKey = key => key === 'u:ffmcd1' ? 'u:ffgrimace1' : key;
const SHOP_KEYS = new Set(SHOP.filter(i => i[2] > 0).map(i => shopKey(i[0], i[1])));

// DonationAlerts coin packs are fixed on the server; clients cannot choose arbitrary credit amounts.
const DONATION_PACKS = Object.freeze([
  { coins: 100, rub: 79, tier: 'small' },
  { coins: 200, rub: 159, tier: 'small' },
  { coins: 500, rub: 400, tier: 'small' },
  { coins: 700, rub: 640, tier: 'small' },
  { coins: 1000, rub: 900, tier: 'small' },
  { coins: 2000, rub: 1690, tier: 'large' },
  { coins: 5000, rub: 3990, tier: 'large', gamepassVoucher: true },
  { coins: 10000, rub: 7490, tier: 'large', gamepassVoucher: true }
]);
const DONATION_PACK_BY_COINS = new Map(DONATION_PACKS.map(p => [p.coins, p]));
let DONATIONALERTS_ACCESS_TOKEN = String(process.env.DONATIONALERTS_ACCESS_TOKEN || '').trim();
const DONATIONALERTS_CLIENT_ID = String(process.env.DONATIONALERTS_CLIENT_ID || '23859').trim();
const DONATIONALERTS_CLIENT_SECRET = String(process.env.DONATIONALERTS_CLIENT_SECRET || '').trim();
const DONATIONALERTS_REDIRECT_URI = String(process.env.DONATIONALERTS_REDIRECT_URI || 'https://voxelblox-online.onrender.com/donationalerts/callback').trim();
const DONATIONALERTS_SCOPE = 'oauth-donation-index';
let DONATIONALERTS_REFRESH_TOKEN = '';
let DONATIONALERTS_TOKEN_EXPIRES_AT = 0;
let donationRefreshPromise = null;
const donationOAuthStates = new Map();
const DONATE_URL = 'https://www.donationalerts.com/r/asgore0011';
const DONATION_ORDER_TTL_MS = 24 * 60 * 60 * 1000;

// ===================== очистка текста =====================
const BAD_CHARS = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb]', 'g');
function clean(s, max) {
  if (typeof s !== 'string') return '';
  s = s.normalize('NFC').replace(BAD_CHARS, '').replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, max).join('').trim();
}

// ===================== база данных =====================
let DB = { accounts: nul(), places: nul(), sessions: nul(), items: nul(), assets: nul(), reports: [], supportTickets: nul() };

function toNul(src) { const o = nul(); if (src && typeof src === 'object') for (const k of Object.keys(src)) o[k] = src[k]; return o }

// ===== хранилище: SQLite (node:sqlite, Node >= 22.13) или запасной JSON-файл (STORAGE=json) =====
let sqlite = null;
if (process.env.STORAGE !== 'json') { try { sqlite = new (require('node:sqlite').DatabaseSync)(path.join(DATA_DIR, 'blockverse.db')) } catch (e) { log('SQLite недоступен (' + e.message + '). Нужен Node.js 22.13+. Использую data.json.') } }
function loadJsonFile(f) { return JSON.parse(fs.readFileSync(f, 'utf8')) }
function readJsonDB() {
  if (!fs.existsSync(FILE)) return null;
  try { return loadJsonFile(FILE) } catch (e) {
    log('ОШИБКА: data.json повреждён:', e.message);
    try { const r = loadJsonFile(FILE + '.bak'); log('Загружена резервная копия data.json.bak'); return r } catch (e2) {
      log('Резервная копия тоже недоступна. Сервер остановлен, чтобы не затереть данные. Проверь', FILE); process.exit(1);
    }
  }
}
function loadDB() {
  let raw = null;
  if (sqlite) {
    sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; CREATE TABLE IF NOT EXISTS accounts(k TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS items(k TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS places(k TEXT PRIMARY KEY, owner TEXT, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS sessions(k TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS assets(k TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS support_tickets(k TEXT PRIMARY KEY, data TEXT NOT NULL);');
    const rows = t => sqlite.prepare('SELECT k, data FROM ' + t).all();
    const acc = rows('accounts');
    if (!acc.length && !rows('places').length) {            // первый запуск: переносим старый data.json
      const old = readJsonDB();
      if (old) { raw = old; migrateToSqlite(old); try { fs.renameSync(FILE, FILE + '.migrated') } catch { } log('data.json перенесён в SQLite (файл переименован в data.json.migrated)') }
    } else {
      raw = { accounts: {}, places: {}, sessions: {}, items: {}, assets: {}, supportTickets: {} };
      for (const r of rows('assets')) { try { raw.assets[r.k] = JSON.parse(r.data) } catch { } }
      for (const r of rows('items')) { try { raw.items[r.k] = JSON.parse(r.data) } catch { } }
      for (const r of acc) { try { raw.accounts[r.k] = JSON.parse(r.data) } catch { } }
      for (const r of rows('places')) { try { raw.places[r.k] = JSON.parse(r.data) } catch { } }
      for (const r of rows('sessions')) { try { raw.sessions[r.k] = JSON.parse(r.data) } catch { } }
      for (const r of rows('support_tickets')) { try { raw.supportTickets[r.k] = JSON.parse(r.data) } catch { } }
    }
  } else raw = readJsonDB();
  if (!raw || typeof raw !== 'object') return;
  DB.accounts = toNul(raw.accounts); DB.places = toNul(raw.places); DB.sessions = toNul(raw.sessions); DB.items = toNul(raw.items); DB.assets = toNul(raw.assets || {}); DB.reports = Array.isArray(raw.reports) ? raw.reports.slice(-500) : []; DB.supportTickets = toNul(raw.supportTickets || {});
}
function migrateToSqlite(old) {   // сохраняем «как есть»; нормализация произойдёт при загрузке и запишется при следующем изменении
  sqlite.exec('BEGIN');
  const a = sqlite.prepare('INSERT OR REPLACE INTO accounts(k,data) VALUES(?,?)'), p = sqlite.prepare('INSERT OR REPLACE INTO places(k,owner,data) VALUES(?,?,?)'), q = sqlite.prepare('INSERT OR REPLACE INTO sessions(k,data) VALUES(?,?)'), st = sqlite.prepare('INSERT OR REPLACE INTO support_tickets(k,data) VALUES(?,?)');
  for (const k of Object.keys(old.accounts || {})) a.run(k, JSON.stringify(old.accounts[k]));
  for (const k of Object.keys(old.places || {})) { const v = old.places[k]; p.run(k, String(v && v.owner || ''), JSON.stringify(v)) }
  for (const k of Object.keys(old.sessions || {})) q.run(k, JSON.stringify(old.sessions[k]));
  for (const k of Object.keys(old.supportTickets || {})) st.run(k, JSON.stringify(old.supportTickets[k]));
  sqlite.exec('COMMIT');
}
loadDB();

let tursoReady = false;
let tursoWritePromise = null;
let tursoFlushAgain = false;
function tursoEndpoint() {
  return TURSO_DATABASE_URL.replace(/^libsql:\/\//i, 'https://').replace(/\/+$/, '') + '/v2/pipeline';
}
function hranaArg(value) {
  if (value === null || value === undefined) return { type: 'null' };
  if (typeof value === 'boolean') return { type: 'integer', value: value ? '1' : '0' };
  if (typeof value === 'number') return Number.isInteger(value) ? { type: 'integer', value: String(value) } : { type: 'float', value };
  return { type: 'text', value: String(value) };
}
function hranaValue(value) {
  if (!value || value.type === 'null') return null;
  if (value.type === 'integer') return Number(value.value);
  if (value.type === 'float') return value.value;
  if (value.type === 'text') return value.value;
  if (value.type === 'blob') return Buffer.from(value.base64 || '', 'base64');
  throw new Error('Неизвестный тип значения ответа Turso.');
}
async function tursoPipeline(requests) {
  const response = await fetch(tursoEndpoint(), {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + TURSO_AUTH_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ baton: null, requests: [...requests, { type: 'close' }] }),
    signal: AbortSignal.timeout(20000)
  });
  let payload;
  try { payload = await response.json() } catch { throw new Error('Turso вернул некорректный ответ (HTTP ' + response.status + ').') }
  if (!response.ok) throw new Error('Turso HTTP ' + response.status + (payload && payload.error ? ': ' + String(payload.error).slice(0, 180) : '.'));
  if (!Array.isArray(payload.results) || payload.results.length < requests.length) throw new Error('Turso вернул неполный результат запроса.');
  const out = [];
  for (let i = 0; i < requests.length; i++) {
    const item = payload.results[i];
    if (!item || item.type !== 'ok' || !item.response) {
      const code = item && item.error && item.error.code;
      throw new Error('Ошибка SQL в Turso' + (code ? ' (' + code + ')' : '') + '.');
    }
    out.push(item.response);
  }
  return out;
}
async function tursoExecute(sql, args = [], wantRows = true) {
  const out = await tursoPipeline([{ type: 'execute', stmt: { sql, args: args.map(hranaArg), want_rows: !!wantRows } }]);
  if (!out[0] || out[0].type !== 'execute' || !out[0].result) throw new Error('Turso не вернул результат SQL-запроса.');
  return out[0].result;
}
function currentTursoRecords() {
  const records = [];
  for (const collection of ['accounts', 'places', 'sessions', 'items', 'assets', 'supportTickets']) {
    const table = DB[collection];
    for (const key of Object.keys(table)) records.push({ collection, key, data: JSON.stringify(table[key]) });
  }
  records.push({ collection: 'reports', key: 'reports', data: JSON.stringify(DB.reports || []) });
  return records;
}
async function tursoWriteRecords(records) {
  let batch = [], batchBytes = 0;
  const sendBatch = async () => {
    if (!batch.length) return;
    await tursoPipeline(batch);
    batch = []; batchBytes = 0;
  };
  for (const record of records) {
    const stmt = { type: 'execute', stmt: {
      sql: 'INSERT INTO voxelblox_records(collection, record_key, data) VALUES (?, ?, ?) ON CONFLICT(collection, record_key) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP',
      args: [record.collection, record.key, record.data].map(hranaArg), want_rows: false
    }};
    const bytes = JSON.stringify(stmt).length;
    if (batch.length && (batch.length >= 20 || batchBytes + bytes > 1200000)) await sendBatch();
    batch.push(stmt); batchBytes += bytes;
    if (batch.length >= 20 || batchBytes > 1200000) await sendBatch();
  }
  await sendBatch();
}
async function initTursoStore() {
  await tursoExecute('CREATE TABLE IF NOT EXISTS voxelblox_records (collection TEXT NOT NULL, record_key TEXT NOT NULL, data TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(collection, record_key))', [], false);
  await tursoExecute('CREATE TABLE IF NOT EXISTS voxelblox_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)', [], false);
  const meta = await tursoExecute('SELECT value FROM voxelblox_meta WHERE key = ?', ['initialized'], true);
  const initialized = meta.rows && meta.rows[0] ? hranaValue(meta.rows[0][0]) : null;
  if (initialized !== '1') {
    const legacy = currentTursoRecords();
    // Повторный импорт безопасен благодаря UPSERT; это завершает перенос, если прошлый запуск оборвался посередине.
    if (legacy.length) {
      await tursoWriteRecords(legacy);
      log('Turso: локальные записи проверены/перенесены:', legacy.length);
    }
    await tursoExecute("INSERT INTO voxelblox_meta(key, value) VALUES ('initialized', '1') ON CONFLICT(key) DO UPDATE SET value = '1'", [], false);
  }
  DB.accounts = nul(); DB.places = nul(); DB.sessions = nul(); DB.items = nul(); DB.assets = nul(); DB.reports = []; DB.supportTickets = nul();
  let offset = 0, loaded = 0;
  for (;;) {
    const page = await tursoExecute('SELECT collection, record_key, data FROM voxelblox_records ORDER BY collection, record_key LIMIT ? OFFSET ?', [100, offset], true);
    const rows = page.rows || [];
    for (const row of rows) {
      const collection = String(hranaValue(row[0]) || '');
      const key = String(hranaValue(row[1]) || '');
      const raw = hranaValue(row[2]);
      if (typeof raw !== 'string') throw new Error('В Turso найдена запись с некорректными данными.');
      const value = JSON.parse(raw);
      if (collection === 'reports' && key === 'reports') DB.reports = Array.isArray(value) ? value.slice(-500) : [];
      else if (['accounts', 'places', 'sessions', 'items', 'assets', 'supportTickets'].includes(collection)) DB[collection][key] = value;
      loaded++;
    }
    offset += rows.length;
    if (rows.length < 100) break;
  }
  tursoReady = true;
  log('Turso подключен; загружено записей:', loaded);
}

// --- нормализация старых данных (аккаунты/плейсы из прошлых версий) ---
const NY_EVENT_ID = 'new-year-2026-v1';
const NY_EVENT_START = Date.UTC(2026, 11, 23);
const NY_DAY_MS = 864e5, NY_DAYS = 8, NY_DAILY_REWARD = 25;
function normNewYear(raw) {
  raw = raw && typeof raw === 'object' ? raw : {};
  const days = v => [...new Set((Array.isArray(v) ? v : []).map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= NY_DAYS))].sort((a, b) => a - b);
  return { eventId: NY_EVENT_ID, giftGrantedAt: Math.max(0, Math.floor(+raw.giftGrantedAt || 0)),
    claimedDays: days(raw.claimedDays), wearDays: days(raw.wearDays), newsSent: raw.newsSent === true,
    glassesUnlocked: raw.glassesUnlocked === true, glassesOpenedAt: Math.max(0, Math.floor(+raw.glassesOpenedAt || 0)) };
}
function nyEventDay(now = Date.now()) {
  if (now < NY_EVENT_START) return 0;
  return Math.min(NY_DAYS, Math.floor((now - NY_EVENT_START) / NY_DAY_MS) + 1);
}
const SKEL_MAP = { 'а': 'a', 'в': 'b', 'е': 'e', 'ё': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', '0': 'o', '1': 'l', 'i': 'l', '_': '' };
const skeleton = n => Array.from(String(n).toLowerCase()).map(c => c in SKEL_MAP ? SKEL_MAP[c] : c).join('');
const RESERVED = new Set(['admin', 'administrator', 'moderator', 'mod', 'system', 'server', 'root', 'blockverse', 'voxelblox', 'staff', 'support', 'owner', 'official', 'bot', 'null', 'undefined', 'guest', 'voxelblox'].map(skeleton));
const SKEL = new Map(); // skeleton -> ключ аккаунта (защита от двойников: Admin / Аdmin / adm1n)

function normAccount(key, a) {
  if (!a || typeof a !== 'object') return null;
  const nick = typeof a.nick === 'string' && a.nick ? a.nick : key;
  const r = { nick, created: +a.created || Date.now(), coins: Number.isFinite(+a.coins) ? Math.max(0, Math.floor(+a.coins)) : 25, owned: [], eq: {}, pets: Object.create(null), seen: [], adel: a.adel === true, freeBundleClaimed: a.freeBundleClaimed === true, newYear: normNewYear(a.newYear) };
  r.notifications = (Array.isArray(a.notifications) ? a.notifications : []).slice(0, 80).map(n => {
    if (!n || typeof n !== 'object' || !CENTER_TYPES.has(n.type)) return null;
    const id = typeof n.id === 'string' && /^[a-z0-9_-]{6,48}$/i.test(n.id) ? n.id : '';
    if (!id) return null;
    const item = { id, type: n.type, from: clean(String(n.from || ''), 24), title: clean(String(n.title || ''), 80), text: clean(String(n.text || ''), 800), createdAt: Math.max(0, Math.floor(+n.createdAt || 0)), read: n.read === true };
    if (typeof n.place === 'string' && /^[a-z0-9_-]{1,64}$/i.test(n.place)) item.place = n.place;
    if (typeof n.placeName === 'string') item.placeName = clean(n.placeName, 80);
    return item;
  }).filter(Boolean);
  r.donationOrders = (Array.isArray(a.donationOrders) ? a.donationOrders : []).slice(-20).map(o => {
    if (!o || typeof o !== 'object') return null;
    const pack = DONATION_PACK_BY_COINS.get(Math.floor(+o.coins));
    const code = typeof o.code === 'string' && /^VXB-[A-F0-9]{12}$/.test(o.code) ? o.code : '';
    const status = ['pending', 'paid', 'expired'].includes(o.status) ? o.status : 'pending';
    if (!pack || !code) return null;
    return { code, coins: pack.coins, rub: pack.rub, createdAt: Math.max(0, +o.createdAt || 0),
      expiresAt: Math.max(0, +o.expiresAt || 0), status,
      ...(typeof o.donationId === 'string' ? { donationId: o.donationId.slice(0, 64) } : {}),
      ...(typeof o.paidAt === 'number' ? { paidAt: o.paidAt } : {}),
      ...(typeof o.donor === 'string' ? { donor: clean(o.donor, 50) } : {}),
      ...(typeof o.bonusPlaceId === 'string' ? { bonusPlaceId: o.bonusPlaceId.slice(0, 64) } : {}),
      ...(typeof o.bonusPlaceName === 'string' ? { bonusPlaceName: clean(o.bonusPlaceName, 80) } : {}),
      ...(typeof o.bonusVoucherId === 'string' ? { bonusVoucherId: o.bonusVoucherId.slice(0, 64) } : {}),
      ...(o.bonusGranted === true ? { bonusGranted: true } : {}) };
  }).filter(Boolean);
  r.placePlays = Object.create(null);
  if (a.placePlays && typeof a.placePlays === 'object') {
    for (const [id, raw] of Object.entries(a.placePlays).slice(-200)) {
      if (!/^[a-z0-9_-]{1,64}$/i.test(id)) continue;
      const count = Math.max(0, Math.min(100000, Math.floor(+(raw && raw.count !== undefined ? raw.count : raw) || 0)));
      const lastAt = Math.max(0, Math.floor(+(raw && raw.lastAt || 0)));
      if (count) r.placePlays[id] = { count, lastAt };
    }
  }
  r.gamepassVouchers = (Array.isArray(a.gamepassVouchers) ? a.gamepassVouchers : []).slice(-20).map(v => {
    if (!v || typeof v !== 'object' || typeof v.id !== 'string') return null;
    const id = v.id.slice(0, 64);
    const placeId = typeof v.placeId === 'string' && /^[a-z0-9_-]{1,64}$/i.test(v.placeId) ? v.placeId : '';
    return { id, placeId, placeName: clean(String(v.placeName || ''), 80),
      createdAt: Math.max(0, Math.floor(+v.createdAt || 0)),
      orderCode: typeof v.orderCode === 'string' ? v.orderCode.slice(0, 24) : '',
      status: v.status === 'active' ? 'active' : 'reserved' };
  }).filter(Boolean);
  const body = a.body && typeof a.body === 'object' ? a.body : {};
  r.body = { rig: body.rig === 'f' ? 'f' : 'm', c: {} };
  r.avatarOutfits = normalizeOutfitList(a.avatarOutfits);
  if (body.c && typeof body.c === 'object' && !Array.isArray(body.c)) for (const k of ['head', 'torso', 'armL', 'armR', 'legL', 'legR']) if (typeof body.c[k] === 'string' && /^#[0-9a-f]{6}$/i.test(body.c[k])) r.body.c[k] = body.c[k].toLowerCase();
  if (a.ban && typeof a.ban === 'object') r.ban = { until: Math.max(0, +a.ban.until || 0), reason: clean(String(a.ban.reason || ''), 200), by: String(a.ban.by || '').slice(0, 16), at: +a.ban.at || 0 };
  if (a.pw && typeof a.pw === 'object' && typeof a.pw.h === 'string' && typeof a.pw.s === 'string') r.pw = { s: a.pw.s, h: a.pw.h, N: +a.pw.N || 16384, r: +a.pw.r || 8, p: +a.pw.p || 1 };
  else if (typeof a.hash === 'string') r.hash = a.hash;       // старый формат: SHA-256 из клиента, заменится на scrypt при первом входе
  else return null;                                            // без пароля аккаунт бесполезен
  const owned = Array.isArray(a.owned) ? a.owned : [];
  if (a.pets && typeof a.pets === 'object') for (const id of Object.keys(a.pets)) { const c = Math.floor(+a.pets[id]); if (EGG_IDS.has(id) && c > 0) r.pets[id] = Math.min(c, 1e9) }
  if (Array.isArray(a.seen)) r.seen = [...new Set(a.seen.filter(id => EGG_IDS.has(id)))];
  r.owned = [...new Set(owned.map(canonicalFastFoodKey).filter(k => SHOP_KEYS.has(k) || UKEY.test(k)))];
  const eq = a.eq && typeof a.eq === 'object' ? a.eq : {};
  for (const k of ['sh', 'hat', 'hair', 'acc', 'shirt', 'pants']) {
    const v = eq[k] === undefined ? null : eq[k];
    if (v === null) continue;
    if (typeof v === 'string' && UKEY.test(v)) { const key = canonicalFastFoodKey(v), target = key === 'u:ffgrimace1' ? 'acc' : k; if (target !== 'sh') r.eq[target] = key; continue }   // старый ID Grimace переносится в слот аксессуара
    const it = shopItem(k, v);
    if (it && (it[2] === 0 || r.owned.includes(shopKey(k, v)))) r.eq[k] = v;
  }
  // Hats and face accessories share one headwear slot. Keep the face accessory in legacy saves.
  if (r.eq.acc) delete r.eq.hat;
  // Existing and new accounts get the free starter outfit when a slot is empty.
  for (const [k, v] of [['shirt', 'blue'], ['pants', 'black'], ['hair', 'brown']]) {
    const it = shopItem(k, v);
    if (!Object.hasOwn(r.eq, k) && it && it[2] === 0) r.eq[k] = v;
  }

  if (typeof eq.hc === 'string' && /^#[0-9a-f]{6}$/i.test(eq.hc)) r.eq.hc = eq.hc.toLowerCase();
  if (a.lastLogin) r.lastLogin = +a.lastLogin || 0;
  r.loginHistory = (Array.isArray(a.loginHistory) ? a.loginHistory : []).slice(-30).map(x => Math.max(0, Math.floor(+x || 0))).filter(Boolean);
  if (typeof a.email === 'string' && a.email.length <= 120 && EMAIL_RE.test(a.email)) r.email = a.email.toLowerCase();   // только подтверждённая кодом
  if (typeof a.firstEmail === 'string' && a.firstEmail.length <= 120 && EMAIL_RE.test(a.firstEmail)) { r.firstEmail = a.firstEmail.toLowerCase(); r.firstEmailAt = Math.max(0, +a.firstEmailAt || 0) }
  r.emailHistory = (Array.isArray(a.emailHistory) ? a.emailHistory : []).slice(-40).map(x => x && typeof x === 'object' ? ({ email: typeof x.email === 'string' && EMAIL_RE.test(x.email) ? x.email.toLowerCase() : '', at: Math.max(0, +x.at || 0), by: clean(String(x.by || ''), 24) }) : null).filter(x => x && x.email);
  r.supportAudit = (Array.isArray(a.supportAudit) ? a.supportAudit : []).slice(-120).map(x => {
    if (!x || typeof x !== 'object') return null;
    const item = { at: Math.max(0, +x.at || 0), by: clean(String(x.by || ''), 24), action: clean(String(x.action || ''), 100), note: clean(String(x.note || ''), 240), ticketId: clean(String(x.ticketId || ''), 32) };
    for (const k of ['delta', 'oldCoins', 'newCoins']) if (Number.isFinite(+x[k])) item[k] = +x[k];
    for (const k of ['oldEmail', 'newEmail']) if (typeof x[k] === 'string') item[k] = x[k].slice(0, 120);
    return item;
  }).filter(Boolean);
  const ids = v => Array.isArray(v) ? [...new Set(v.filter(x => typeof x === 'string' && x.length <= 16))].slice(0, 300) : [];
  r.fr = ids(a.fr); r.inc = ids(a.inc); r.out = ids(a.out); r.following = ids(a.following);   // друзья, запросы и подписки
  return r;
}

// ===== проверка содержимого плейса =====
const OBJ_TYPES = new Set(['cube', 'sphere', 'cyl', 'cone', 'plate', 'model', 'sound', 'bin', 'rig']);
const BIN_TYPES = new Set(['Script', 'GameTool', 'Grab', 'Clone', 'Hammer', 'Slingshot', 'Rocket', 'Laser']);
const num = (v, min, max, def) => { v = Number(v); return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def };
const vec3 = (a, min, max, def) => Array.isArray(a) ? [0, 1, 2].map(i => num(a[i], min, max, def[i])) : def.slice();
const newObjId = () => 'o' + crypto.randomBytes(5).toString('hex');
function parseMaybe(v) { if (typeof v === 'string') { try { return JSON.parse(v) } catch { return null } } return v }

const RIG_J = ['head', 'torso', 'armL', 'armR', 'legL', 'legR'];
function cleanAnims(arr) {
  return (Array.isArray(arr) ? arr : []).slice(0, 20).map(a => {
    if (!a || typeof a !== 'object') return null;
    const kf = (Array.isArray(a.kf) ? a.kf : []).slice(0, 60).map(k => {
      if (!k || typeof k !== 'object') return null;
      const j = {}; const kj = k.j && typeof k.j === 'object' ? k.j : {};
      for (const n of RIG_J) if (Array.isArray(kj[n])) j[n] = vec3(kj[n], -360, 360, [0, 0, 0]);
      return { t: num(k.t, 0, 60, 0), j, y: num(k.y, -10, 10, 0) };
    }).filter(Boolean);
    return { n: clean(a.n, 30) || 'Anim', len: num(a.len, .1, 60, 1), loop: !!a.loop, kf };
  }).filter(Boolean);
}
function cleanObjs(v, strict) {
  const arr = parseMaybe(v);
  if (!Array.isArray(arr)) { if (strict) throw new Err('Некорректные данные плейса.'); return [] }
  if (arr.length > MAX_OBJS) { if (strict) throw new Err('Слишком много объектов (максимум ' + MAX_OBJS + ').'); arr.length = MAX_OBJS }
  const out = [], ids = new Set();
  for (const o of arr) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
    const t = OBJ_TYPES.has(o.t) ? o.t : 'cube';
    let id = typeof o.id === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(o.id) && !ids.has(o.id) ? o.id : newObjId();
    ids.add(id);
    const c = {
      id, n: clean(o.n, 40) || 'Объект', t,
      p: vec3(o.p, -5000, 5000, [0, .5, 0]), r: vec3(o.r, -3600, 3600, [0, 0, 0]), s: vec3(o.s, .01, 1000, [1, 1, 1]),
      c: typeof o.c === 'string' && /^#[0-9a-fA-F]{6}$/.test(o.c) ? o.c.toLowerCase() : '#cccccc'
    };
    if (o.base === 1 || o.base === 2) c.base = o.base;
    if (t === 'model') { if (typeof o.src === 'string' && o.src.length <= MAX_SRC) c.src = o.src; else c.t = 'cube' }
    if (t === 'sound') {
      const q = o.snd && typeof o.snd === 'object' ? o.snd : {};
      const sn = { k: q.k === 'u' ? 'u' : 'p', id: typeof q.id === 'string' && /^[a-z0-9_]{1,20}$/.test(q.id) ? q.id : 'music1', vol: num(q.vol, 0, 1, .6), loop: !!q.loop, auto: !!q.auto, mus: !!q.mus, rad: num(q.rad, 0, 500, 0) };
      if (sn.k === 'u') { if (typeof q.src === 'string' && q.src.length <= MAX_AUDIO && AUDIO_RE.test(q.src)) sn.src = q.src; else sn.k = 'p' }
      c.snd = sn;
    }
    if (t === 'bin') { const q = o.bin && typeof o.bin === 'object' ? o.bin : {}; c.bin = { bt: BIN_TYPES.has(q.bt) ? q.bt : 'Script', ic: clean(q.ic, 8) || '🛠' } }
    if (t === 'rig') {
      const q = o.rig && typeof o.rig === 'object' ? o.rig : {};
      const anims = cleanAnims(q.anims);
      c.rig = { anims, play: clean(q.play, 30) || '', auto: !!q.auto };
    }
    out.push(c);
  }
  return out;
}
const STUDIO_CLASSES = new Set(['Folder','ScreenGui','Frame','TextButton','TextLabel','TextBox','ImageLabel','ImageButton','ScrollingFrame','UICorner','UIStroke','UIListLayout','UIGridLayout','UIPadding','UIAspectRatioConstraint','RemoteEvent','RemoteFunction','BindableEvent','BoolValue','StringValue','NumberValue','IntValue','Tool','Part','PointLight','SpotLight','SurfaceLight','Attachment','ParticleEmitter']);
const SCRIPT_CLASSES = new Set(['Script','LocalScript','ModuleScript']);
function cleanScripts(v, strict) {
  const arr = parseMaybe(v);
  if (!Array.isArray(arr)) { if (strict) throw new Err('Некорректные скрипты.'); return [] }
  if (arr.length > MAX_SCRIPTS) { if (strict) throw new Err('Слишком много скриптов (максимум ' + MAX_SCRIPTS + ').'); arr.length = MAX_SCRIPTS }
  const out = [];
  for (const s of arr) {
    if (!s || typeof s !== 'object' || Array.isArray(s) || typeof s.code !== 'string') continue;
    if (s.code.length > MAX_LUA) { if (strict) throw new Err('Скрипт слишком длинный (максимум ' + MAX_LUA + ' символов).'); continue }
    const parentId = clean(s.parentId, 40);
    out.push({
      n: clean(s.n, 60) || 'script', code: s.code,
      className: SCRIPT_CLASSES.has(s.className) ? s.className : 'Script',
      parentId: /^[A-Za-z0-9_-]{1,40}$/.test(parentId) ? parentId : 'ServerScriptService'
    });
  }
  return out;
}
function cleanStudioTree(v, strict) {
  if (v === undefined || v === null || v === '') v = [];
  const arr = parseMaybe(v);
  if (!Array.isArray(arr)) { if (strict) throw new Err('Некорректное дерево Explorer.'); return [] }
  if (arr.length > 1000) { if (strict) throw new Err('Слишком много элементов Explorer (максимум 1000).'); arr.length = 1000 }
  const out = [], ids = new Set();
  for (const x of arr) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) continue;
    const cls = STUDIO_CLASSES.has(x.className) ? x.className : 'Folder';
    let id = typeof x.id === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(x.id) && !ids.has(x.id) ? x.id : newObjId();
    ids.add(id);
    const parentId = clean(x.parentId, 40);
    const raw = x.props && typeof x.props === 'object' && !Array.isArray(x.props) ? x.props : {};
    const color = v => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : null;
    const props = {
      x: num(raw.x, 0, 100, 30), y: num(raw.y, 0, 100, 30),
      w: num(raw.w, 1, 100, 40), h: num(raw.h, 1, 100, 20),
      text: clean(raw.text, 240), bg: color(raw.bg) || '#3b82f6',
      color: color(raw.color) || '#ffffff', visible: raw.visible !== false,
      textSize: num(raw.textSize, 8, 72, 18), radius: num(raw.radius, 0, 100, 4),
      transparency: num(raw.transparency, 0, 1, 0)
    };
    if (typeof raw.image === 'string' && /^https:\/\//i.test(raw.image) && raw.image.length <= 2048) props.image = raw.image;
    if (typeof raw.enabled === 'boolean') props.enabled = raw.enabled;
    out.push({ id, n: clean(x.n, 40) || cls, className: cls, parentId: /^[A-Za-z0-9_-]{1,40}$/.test(parentId) ? parentId : 'StarterGui', props });
  }
  return out;
}
function cleanContent(objs, scripts, strict, tree) {
  const o = JSON.stringify(cleanObjs(objs, strict)), s = JSON.stringify(cleanScripts(scripts, strict)), t = JSON.stringify(cleanStudioTree(tree, strict));
  if (o.length + s.length + t.length > MAX_CONTENT) {
    if (strict) throw new Err('Плейс слишком большой — убери тяжёлые модели или элементы GUI.');
    return { objs: '[]', scripts: s.length < MAX_CONTENT ? s : '[]', tree: t.length < MAX_CONTENT ? t : '[]' };
  }
  return { objs: o, scripts: s, tree: t };
}
const COMMUNITY_EMOJIS = new Set(['👍', '❤️', '😂', '🔥', '💡', '👎']);
function cleanCommunityText(s, max) {
  if (typeof s !== 'string') return '';
  s = s.normalize('NFC').replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g, '')
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return Array.from(s).slice(0, max).join('').trim();
}
function normCommunity(raw) {
  raw = raw && typeof raw === 'object' ? raw : {};
  const normReactions = arr => (Array.isArray(arr) ? arr : []).slice(0, 6).map(x => ({
    emoji: COMMUNITY_EMOJIS.has(x && x.emoji) ? x.emoji : '👍',
    users: [...new Set((Array.isArray(x && x.users) ? x.users : []).filter(u => typeof u === 'string' && DB.accounts[u]))].slice(0, 500)
  })).filter(x => x.users.length);
  const normReplies = arr => (Array.isArray(arr) ? arr : []).slice(-20).map(x => ({
    id: typeof x.id === 'string' ? x.id.slice(0, 40) : crypto.randomBytes(8).toString('hex'),
    body: cleanCommunityText(x.body, 600), author: clean(x.author, 16) || 'Player',
    created: Math.max(0, +x.created || Date.now()), reactions: normReactions(x.reactions)
  })).filter(x => x.body);
  const threads = (Array.isArray(raw.threads) ? raw.threads : []).slice(-40).map(x => ({
    id: typeof x.id === 'string' ? x.id.slice(0, 40) : crypto.randomBytes(8).toString('hex'),
    title: clean(x.title, 80), body: cleanCommunityText(x.body, 1200),
    author: clean(x.author, 16) || 'Player',
    created: Math.max(0, +x.created || Date.now()),
    kind: x.kind === 'idea' ? 'idea' : 'discussion',
    reactions: normReactions(x.reactions), replies: normReplies(x.replies)
  })).filter(x => x.title && x.body);
  const announcements = (Array.isArray(raw.announcements) ? raw.announcements : []).slice(-12).map(x => {
    const a = { id: typeof x.id === 'string' ? x.id.slice(0, 40) : crypto.randomBytes(8).toString('hex'),
      title: clean(x.title, 100), body: cleanCommunityText(x.body, 1800), author: clean(x.author, 16) || 'Developer',
      created: Math.max(0, +x.created || Date.now()) };
    if (typeof x.image === 'string' && x.image.length <= 2800000 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(x.image)) a.image = x.image;
    return a;
  }).filter(x => x.title && x.body);
  return { enabled: raw.enabled === true, threads, announcements };
}
function publicCommunity(c, ws) {
  const reactions = arr => (arr || []).map(x => ({ emoji: x.emoji, count: x.users.length, mine: x.users.includes(ws.u) }));
  return {
    enabled: c.enabled === true,
    threads: c.threads.slice().sort((a, b) => b.created - a.created).map(x => ({
      id: x.id, title: x.title, body: x.body, author: x.author, created: x.created, kind: x.kind,
      reactions: reactions(x.reactions),
      replies: x.replies.map(y => ({ id: y.id, body: y.body, author: y.author, created: y.created, reactions: reactions(y.reactions) }))
    })),
    announcements: c.announcements.slice().sort((a, b) => b.created - a.created)
  };
}
function communityPlace(ws, m, allowOwnerWhenOff) {
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) throw new Err('Плейс не найден.');
  const own = p.owner.toLowerCase() === ws.u;
  p.community = normCommunity(p.community);
  if (!p.community.enabled && !(allowOwnerWhenOff && own)) throw new Err('Сообщество этого плейса выключено.');
  return { id, p, own, c: p.community };
}
function communityImage(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 2800000) throw new Err('Фотография слишком большая (максимум около 2 МБ после сжатия).');
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!m) throw new Err('Прикрепи изображение PNG, JPG или WebP.');
  const b = Buffer.from(m[2], 'base64'), type = m[1];
  const valid = type === 'png' ? b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    : type === 'jpeg' ? b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
    : b.length > 12 && b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP';
  if (!valid) throw new Err('Файл не похож на фотографию.');
  return value;
}


function normExperienceSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const security = s.security && typeof s.security === 'object' ? s.security : {};
  const communication = s.communication && typeof s.communication === 'object' ? s.communication : {};
  const list = (value, max) => Array.isArray(value) ? value.slice(0, max) : [];
  return {
    name: clean(s.name, 30), description: clean(s.description, 400),
    maturity: clean(s.maturity || 'Not Submitted', 40),
    badges: list(s.badges, 100).map(b => ({
      icon: clean(b && b.icon, 8), name: clean(b && b.name, 40),
      description: clean(b && b.description, 120)
    })).filter(b => b.name),
    paidAccess: s.paidAccess === true,
    paidPrice: Math.max(1, Math.min(100000, Math.floor(Number(s.paidPrice) || 25))),
    privateServers: s.privateServers === true,
    security: {
      http: security.http === true, api: security.api === true,
      sales: security.sales === true, teleports: security.teleports === true,
      mesh: security.mesh === true, assets: security.assets === true
    },
    secrets: list(s.secrets, 100).map(x => clean(x, 40)).filter(Boolean),
    places: list(s.places, 100).map(p => ({
      id: clean(p && p.id, 40), name: clean(p && p.name, 50),
      version: Math.max(1, Math.min(1000, Math.floor(Number(p && p.version) || 1))),
      maxPlayers: Math.max(1, Math.min(100, Math.floor(Number(p && p.maxPlayers) || 50))),
      current: !!(p && p.current)
    })).filter(p => p.name),
    communication: { chat: communication.chat !== false, voice: communication.voice === true }
  };
}
function normPlace(id, p) {
  if (!p || typeof p !== 'object' || typeof p.owner !== 'string') return null;
  const r = { name: clean(p.name, 30) || 'Плейс', owner: p.owner, plays: Math.max(0, Math.floor(+p.plays || 0)), created: +p.created || +p.updated || Date.now(), updated: +p.updated || Date.now() };
  const c = cleanContent(p.objs, p.scripts, false, p.tree); r.objs = c.objs; r.scripts = c.scripts; r.tree = c.tree;
  if (typeof p.desc === 'string') r.desc = clean(p.desc, 400);
  r.community = normCommunity(p.community);
  r.settings = normExperienceSettings(p.settings);
  const ks = v => Array.isArray(v) ? [...new Set(v.filter(x => typeof x === 'string' && x.length <= 16))].slice(0, 10) : [];
  r.col = ks(p.col); r.inv = ks(p.inv); r.rev = Math.max(0, Math.floor(+p.rev || 0));   // соавторы, приглашения, версия сохранения
  if (typeof p.icon === 'string' && p.icon.length <= 2800000 && ICON_RE.test(p.icon)) { r.icon = p.icon; r.iconV = +p.iconV || 1 }
  if (r.objs === '[]' && typeof p.blocks === 'string') { // старый блочный формат
    try { const b = JSON.parse(p.blocks); if (Array.isArray(b) && b.length <= 20000) r.blocks = JSON.stringify(b.filter(x => Array.isArray(x) && x.length >= 3).map(x => [num(x[0], -5000, 5000, 0), num(x[1], -5000, 5000, 0), num(x[2], -5000, 5000, 0), Math.floor(num(x[3], 0, 9, 0))])) } catch { }
  }
  return r;
}
function normalizeAll() {
  const acc = nul();
  for (const k of Object.keys(DB.accounts)) {
    const a = normAccount(k, DB.accounts[k]); if (!a) continue;
    const key = k.toLowerCase(); if (acc[key]) continue;
    const sk = skeleton(a.nick); if (!SKEL.has(sk)) SKEL.set(sk, key);
    if (a.email) { if (EMAILS.has(a.email)) delete a.email; else EMAILS.set(a.email, key) }
    acc[key] = a;
  }
  DB.accounts = acc;
  const pl = nul(); for (const id of Object.keys(DB.places)) { const p = normPlace(id, DB.places[id]); if (p) pl[id] = p } DB.places = pl;
  const now = Date.now(), ss = nul();
  for (const h of Object.keys(DB.sessions)) { const s = DB.sessions[h]; if (s && typeof s.u === 'string' && DB.accounts[s.u] && s.exp > now) ss[h] = { u: s.u, exp: +s.exp, c: +s.c || now } }
  DB.sessions = ss;
}

// --- запись: в SQLite пишутся только изменённые строки (одной транзакцией); в режиме JSON — файл целиком, атомарно ---
const dirtySet = new Set(); let saveTimer = null, writing = false, again = false, lastBak = 0;
const TABLE = { a: 'accounts', p: 'places', s: 'sessions', i: 'items', t: 'assets', q: 'support_tickets' }, COLL = { a: 'accounts', p: 'places', s: 'sessions', i: 'items', t: 'assets', q: 'supportTickets' };
function dirty(kind, key) { dirtySet.add(kind + ':' + key); save() }
function saveReports() { if (TURSO_ENABLED) dirty('r', 'reports'); else save() }
function save() { if (!saveTimer) saveTimer = setTimeout(flush, TURSO_ENABLED || sqlite ? 300 : 1000) }
async function flushTurso() {
  if (!tursoReady) return;
  if (tursoWritePromise) { tursoFlushAgain = true; return tursoWritePromise; }
  if (!dirtySet.size) return;
  const items = [...dirtySet];
  dirtySet.clear();
  tursoWritePromise = (async () => {
    let statements = [], bytes = 0;
    const sendBatch = async () => {
      if (!statements.length) return;
      await tursoPipeline(statements);
      statements = []; bytes = 0;
    };
    for (const item of items) {
      const kind = item[0], key = item.slice(2);
      let collection, record;
      if (kind === 'r' && key === 'reports') { collection = 'reports'; record = DB.reports; }
      else {
        collection = kind === 'q' ? 'supportTickets' : TABLE[kind];
        if (!collection) continue;
        record = DB[COLL[kind]][key];
      }
      const stmt = record === undefined
        ? { type: 'execute', stmt: { sql: 'DELETE FROM voxelblox_records WHERE collection = ? AND record_key = ?', args: [collection, key].map(hranaArg), want_rows: false } }
        : { type: 'execute', stmt: { sql: 'INSERT INTO voxelblox_records(collection, record_key, data) VALUES (?, ?, ?) ON CONFLICT(collection, record_key) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP', args: [collection, key, JSON.stringify(record)].map(hranaArg), want_rows: false } };
      const size = JSON.stringify(stmt).length;
      if (statements.length && (statements.length >= 20 || bytes + size > 1200000)) await sendBatch();
      statements.push(stmt); bytes += size;
      if (statements.length >= 20 || bytes > 1200000) await sendBatch();
    }
    await sendBatch();
  })();
  try { await tursoWritePromise; }
  catch (e) {
    for (const item of items) dirtySet.add(item);
    log('Ошибка записи в Turso; изменения оставлены в очереди:', e && e.message || e);
    if (!saveTimer) saveTimer = setTimeout(flush, 5000);
  } finally {
    tursoWritePromise = null;
    if ((dirtySet.size || tursoFlushAgain) && !saveTimer) save();
    tursoFlushAgain = false;
  }
}
function flushSqlite() {
  if (!dirtySet.size) return;
  const items = [...dirtySet]; dirtySet.clear();
  try {
    sqlite.exec('BEGIN');
    for (const it of items) {
      const kind = it[0], key = it.slice(2), t = TABLE[kind], rec = DB[COLL[kind]][key];
      if (rec === undefined) sqlite.prepare('DELETE FROM ' + t + ' WHERE k=?').run(key);
      else if (kind === 'p') sqlite.prepare('INSERT OR REPLACE INTO places(k,owner,data) VALUES(?,?,?)').run(key, rec.owner.toLowerCase(), JSON.stringify(rec));
      else sqlite.prepare('INSERT OR REPLACE INTO ' + t + '(k,data) VALUES(?,?)').run(key, JSON.stringify(rec));
    }
    sqlite.exec('COMMIT');
  } catch (e) { try { sqlite.exec('ROLLBACK') } catch { } for (const it of items) dirtySet.add(it); log('Ошибка записи в SQLite:', e.message); save() }
}
function flush() {
  saveTimer = null;
  if (TURSO_ENABLED) { void flushTurso(); return }
  if (sqlite) return flushSqlite();
  if (writing) { again = true; return }
  let json; try { json = JSON.stringify(DB) } catch (e) { log('Не удалось сериализовать базу:', e.message); return }
  writing = true; const tmp = FILE + '.tmp';
  const done = () => { writing = false; if (again) { again = false; save() } };
  const doWrite = () => fs.writeFile(tmp, json, { mode: 0o600 }, e => {
    if (e) { log('Ошибка записи data.json:', e.message); return done() }
    fs.rename(tmp, FILE, e2 => { if (e2) log('Ошибка переименования data.json:', e2.message); done() });
  });
  if (Date.now() - lastBak > 30 * 60e3 && fs.existsSync(FILE)) { lastBak = Date.now(); fs.copyFile(FILE, FILE + '.bak', doWrite) } else doWrite();
}
async function flushTursoCompletely() {
  clearTimeout(saveTimer); saveTimer = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    if (tursoWritePromise) {
      try { await tursoWritePromise } catch { /* flushTurso вернёт записи в очередь */ }
    }
    if (!dirtySet.size) return;
    await flushTurso();
  }
  if (dirtySet.size || tursoWritePromise) throw new Error('Не все изменения удалось отправить в Turso при остановке.');
}
function flushSync() {
  clearTimeout(saveTimer); saveTimer = null;
  if (TURSO_ENABLED) { log('Для Turso используйте асинхронное flushTursoCompletely.'); return }
  if (sqlite) { flushSqlite(); try { sqlite.close() } catch { } return }
  try { const tmp = FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(DB), { mode: 0o600 }); fs.renameSync(tmp, FILE) } catch (e) { log('Ошибка финальной записи:', e.message) }
}

// ===================== лимиты =====================
const buckets = new Map();   // токен-бакеты: key -> {v,t}
function take(key, rate, burst, cost = 1) {   // rate — токенов в секунду
  const now = Date.now(); let b = buckets.get(key);
  if (!b) { b = { v: burst, t: now }; buckets.set(key, b) }
  b.v = Math.min(burst, b.v + (now - b.t) / 1000 * rate); b.t = now;
  if (b.v < cost) return false; b.v -= cost; return true;
}
const fails = new Map();     // счётчики ошибок: key -> {n,until}
function failCount(key) { const f = fails.get(key); if (!f) return 0; if (f.reset < Date.now()) { fails.delete(key); return 0 } return f.n }
function failAdd(key, windowMs) { const f = fails.get(key); if (!f || f.reset < Date.now()) fails.set(key, { n: 1, reset: Date.now() + windowMs }); else f.n++ }
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (now - b.t > 10 * 60e3) buckets.delete(k);
  for (const [k, f] of fails) if (f.reset < now) fails.delete(k);
  for (const h of Object.keys(DB.sessions)) if (DB.sessions[h].exp < now) { delete DB.sessions[h]; dirty('s', h) }
  for (const [k, t] of playSeen) if (now - t > 36e5) playSeen.delete(k);
}, 60e3).unref();

// ===================== IP / HTTPS =====================
const isPrivateIp = ip => /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i.test(ip);
const normIp = ip => String(ip || '').replace(/^::ffff:/i, '');
function clientIp(req) {
  const peer = normIp(req.socket.remoteAddress);
  const hops = TRUST_HOPS == null ? (isPrivateIp(peer) ? 1 : 0) : TRUST_HOPS;
  if (hops > 0) {
    const xf = String(req.headers['x-forwarded-for'] || '').split(',').map(s => normIp(s.trim())).filter(Boolean);
    if (xf.length) { const ip = xf[Math.max(0, xf.length - hops)]; if (net.isIP(ip)) return ip }
  }
  return peer || 'unknown';
}
function isSecure(req) {
  if (req.socket.encrypted) return true;
  const peer = normIp(req.socket.remoteAddress), hops = TRUST_HOPS == null ? (isPrivateIp(peer) ? 1 : 0) : TRUST_HOPS;
  return hops > 0 && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

// ===================== пароли и сессии =====================
const SCRYPT = { N: 16384, r: 8, p: 1 };
const scrypt = (pw, salt, o) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, { N: o.N, r: o.r, p: o.p, maxmem: 128 * o.N * o.r * 2 }, (e, k) => e ? rej(e) : res(k)));
let hashing = 0;
async function guarded(fn) {   // не даём забить сервер одновременными scrypt
  if (hashing >= 12) throw new Err('Сервер перегружен, повтори через несколько секунд.');
  hashing++; try { return await fn() } finally { hashing-- }
}
const normPw = p => p.normalize('NFKC');
const hashPw = pw => guarded(async () => { const salt = crypto.randomBytes(16); const h = await scrypt(normPw(pw), salt, SCRYPT); return { s: salt.toString('hex'), h: h.toString('hex'), ...SCRYPT } });
const checkPw = (pw, rec) => guarded(async () => {
  const want = Buffer.from(rec.h, 'hex'); const got = await scrypt(normPw(pw), Buffer.from(rec.s, 'hex'), rec);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
});
let DUMMY = null;   // чтобы вход под несуществующим ником занимал столько же времени
hashPw('dummy-password').then(d => DUMMY = d).catch(() => { });
const legacyHash = (key, pw) => sha(key + ':' + pw + ':bv');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y) };

function newSession(key) {
  const token = crypto.randomBytes(32).toString('base64url'), now = Date.now();
  DB.sessions[sha(token)] = { u: key, exp: now + SESSION_MS, c: now };
  const mine = Object.keys(DB.sessions).filter(h => DB.sessions[h].u === key).sort((a, b) => DB.sessions[a].c - DB.sessions[b].c);
  while (mine.length > MAX_SESSIONS_PER_USER) { const old = mine.shift(); delete DB.sessions[old]; dirty('s', old) }
  dirty('s', sha(token)); return token;
}
function sessionByToken(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const h = sha(token), s = DB.sessions[h]; if (!s) return null;
  if (s.exp < Date.now() || !DB.accounts[s.u]) { delete DB.sessions[h]; dirty('s', h); return null }
  return { h, key: s.u };
}
const maskEmail = e => { const [u, d] = String(e).split('@'); return u.slice(0, 1) + '***@' + d };
const ADMINS = new Set(['абоба']);   // ники администраторов (в нижнем регистре)
const banActive = a => !!(a && a.ban && (a.ban.until === 0 || a.ban.until > Date.now()));
const banMsg = a => 'Аккаунт заблокирован ' + (a.ban.until ? 'до ' + new Date(a.ban.until).toLocaleString('ru-RU') : 'навсегда') + '. Причина: ' + (a.ban.reason || 'не указана');
const pub = a => ({ admin: ADMINS.has(String(a.nick).toLowerCase()), nick: a.nick, coins: a.coins, owned: a.owned.slice(), eq: { ...a.eq, nyGift: !!(a.newYear && a.newYear.giftGrantedAt), nyGlasses: !!(a.newYear && a.newYear.glassesUnlocked) }, body: { rig: a.body && a.body.rig === 'f' ? 'f' : 'm', c: { ...(a.body && a.body.c || {}) } }, pets: { ...a.pets }, seen: (a.seen || []).slice(), adel: !!a.adel, freeBundleClaimed: a.freeBundleClaimed === true, email: a.email ? maskEmail(a.email) : null });

// ===================== HTTP =====================
// ---- обновления: версия считается САМА по датам файлов игры (server.js и public/). Ничего менять вручную не нужно.
// Необязательно: в update.json можно написать "notes" — этот текст увидят игроки в окне обновления.
let verCache = null, verAt = 0;
function versionInfo() {
  if (verCache && Date.now() - verAt < 5000) return verCache;
  const mt = f => { try { return Math.floor(fs.statSync(f).mtimeMs) } catch { return 0 } };
  let t = mt(__filename), notes = '';
  try { for (const n of fs.readdirSync(PUB)) t = Math.max(t, mt(path.join(PUB, n))) } catch { }
  try { const up = JSON.parse(fs.readFileSync(path.join(__dirname, 'update.json'), 'utf8')); if (typeof up.notes === 'string') notes = up.notes.slice(0, 600) } catch { }
  verAt = Date.now();
  let name = ''; try { name = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version } catch { }
  return verCache = { version: t.toString(36), name, notes };
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json; charset=utf-8' };
const SEC_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'", 'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()' };
let donationHealthCheckAt = 0;

// ===================== DonationAlerts OAuth token storage =====================
// Tokens are encrypted before being written to Turso. The key is derived from the
// private OAuth app secret, which must exist only in Render environment variables.
function donationTokenEncryptionKey() {
  if (!DONATIONALERTS_CLIENT_SECRET) throw new Error('DONATIONALERTS_CLIENT_SECRET не настроен.');
  return crypto.createHash('sha256')
    .update('VoxelBlox DonationAlerts token storage v1\\0')
    .update(DONATIONALERTS_CLIENT_SECRET)
    .digest();
}
function encryptDonationTokens(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', donationTokenEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { version: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: encrypted.toString('base64') };
}
function decryptDonationTokens(box) {
  if (!box || box.version !== 1) throw new Error('Неизвестный формат сохранённой OAuth-сессии.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', donationTokenEncryptionKey(), Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  const raw = Buffer.concat([decipher.update(Buffer.from(box.data, 'base64')), decipher.final()]).toString('utf8');
  return JSON.parse(raw);
}
async function saveDonationAuth() {
  if (!TURSO_ENABLED || !tursoReady) throw new Error('Для безопасного сохранения OAuth-токенов требуется подключённая база Turso.');
  const saved = encryptDonationTokens({
    accessToken: DONATIONALERTS_ACCESS_TOKEN,
    refreshToken: DONATIONALERTS_REFRESH_TOKEN,
    expiresAt: DONATIONALERTS_TOKEN_EXPIRES_AT
  });
  await tursoExecute(
    'INSERT INTO voxelblox_records(collection, record_key, data) VALUES (?, ?, ?) ON CONFLICT(collection, record_key) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP',
    ['system', 'donationalerts-oauth', JSON.stringify(saved)], false
  );
}
async function loadDonationAuth() {
  if (!TURSO_ENABLED || !tursoReady || !DONATIONALERTS_CLIENT_SECRET) return;
  const result = await tursoExecute(
    'SELECT data FROM voxelblox_records WHERE collection = ? AND record_key = ?',
    ['system', 'donationalerts-oauth'], true
  );
  if (!result.rows || !result.rows.length) return;
  try {
    const box = JSON.parse(String(hranaValue(result.rows[0][0]) || ''));
    const saved = decryptDonationTokens(box);
    if (typeof saved.accessToken !== 'string' || !saved.accessToken) throw new Error('В записи нет access token.');
    DONATIONALERTS_ACCESS_TOKEN = saved.accessToken;
    DONATIONALERTS_REFRESH_TOKEN = typeof saved.refreshToken === 'string' ? saved.refreshToken : '';
    DONATIONALERTS_TOKEN_EXPIRES_AT = Number(saved.expiresAt) || 0;
    log('DonationAlerts: сохранённая OAuth-сессия загружена из зашифрованного хранилища.');
  } catch (e) {
    log('DonationAlerts: не удалось расшифровать OAuth-сессию. Проверь, не менялся ли App Secret.');
  }
}
async function refreshDonationAlertsAccessToken() {
  if (!DONATIONALERTS_REFRESH_TOKEN) return DONATIONALERTS_ACCESS_TOKEN;
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: DONATIONALERTS_REFRESH_TOKEN,
    client_id: DONATIONALERTS_CLIENT_ID,
    client_secret: DONATIONALERTS_CLIENT_SECRET,
    scope: DONATIONALERTS_SCOPE
  });
  const response = await fetch('https://www.donationalerts.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(15000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload || typeof payload.access_token !== 'string' || !payload.access_token) {
    throw new Error('DonationAlerts не смог обновить OAuth-токен (HTTP ' + response.status + ').');
  }
  DONATIONALERTS_ACCESS_TOKEN = payload.access_token;
  if (typeof payload.refresh_token === 'string' && payload.refresh_token) DONATIONALERTS_REFRESH_TOKEN = payload.refresh_token;
  DONATIONALERTS_TOKEN_EXPIRES_AT = Date.now() + Math.max(60, Number(payload.expires_in) || 0) * 1000;
  await saveDonationAuth();
  return DONATIONALERTS_ACCESS_TOKEN;
}
async function getDonationAlertsAccessToken() {
  if (!DONATIONALERTS_ACCESS_TOKEN) return '';
  if (DONATIONALERTS_REFRESH_TOKEN && DONATIONALERTS_TOKEN_EXPIRES_AT && DONATIONALERTS_TOKEN_EXPIRES_AT <= Date.now() + 120000) {
    if (!donationRefreshPromise) {
      donationRefreshPromise = refreshDonationAlertsAccessToken().finally(() => { donationRefreshPromise = null; });
    }
    await donationRefreshPromise;
  }
  return DONATIONALERTS_ACCESS_TOKEN;
}
function donationOAuthPage(title, message, status = 200) {
  const safeTitle = String(title).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const safeMessage = String(message).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const body = '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    safeTitle + '</title><body style="font:16px system-ui;background:#111;color:#eee;padding:24px;max-width:640px;margin:32px auto"><h2>' +
    safeTitle + '</h2><p>' + safeMessage + '</p><p>Можно закрыть эту страницу и вернуться в VoxelBlox.</p></body></html>';
  return { status, body };
}
function sendDonationOAuthPage(response, title, message, status = 200) {
  const page = donationOAuthPage(title, message, status);
  response.writeHead(page.status, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, max-age=0',
    'Pragma': 'no-cache', 'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"
  });
  response.end(page.body);
}
function handleDonationConnectPost(request, response) {
  log('DonationAlerts OAuth: POST получен; content-type=' + String(request.headers['content-type'] || 'missing').slice(0, 80));
  response.on('finish', () => log('DonationAlerts OAuth: ответ POST отправлен; status=' + response.statusCode));
  if (!DONATIONALERTS_CLIENT_SECRET || !DONATIONALERTS_CLIENT_ID || !DONATIONALERTS_REDIRECT_URI) {
    log('DonationAlerts OAuth: остановка — отсутствует OAuth-конфигурация.');
    return sendDonationOAuthPage(response, 'Настройка не завершена', 'Сначала добавь Client Secret в переменные Render.', 503);
  }
  if (!TURSO_ENABLED || !tursoReady) {
    log('DonationAlerts OAuth: остановка — Turso не готов.');
    return sendDonationOAuthPage(response, 'Хранилище недоступно', 'Нужно подключить Turso, чтобы безопасно сохранить токены.', 503);
  }
  if (!String(request.headers['content-type'] || '').toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    log('DonationAlerts OAuth: остановка — неверный Content-Type.');
    return sendDonationOAuthPage(response, 'Неверный запрос', 'Открой страницу подключения заново.', 415);
  }
  let size = 0, chunks = [], tooLarge = false;
  request.on('data', chunk => {
    size += chunk.length;
    if (size > 4096) { tooLarge = true; chunks = []; }
    else if (!tooLarge) chunks.push(chunk);
  });
  request.on('end', () => {
    if (response.destroyed) return;
    if (tooLarge) return sendDonationOAuthPage(response, 'Слишком большой запрос', 'Открой страницу подключения заново.', 413);
    const supplied = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('client_secret') || '';
    const expectedBuffer = Buffer.from(DONATIONALERTS_CLIENT_SECRET, 'utf8');
    const suppliedBuffer = Buffer.from(supplied, 'utf8');
    const secretMatches = expectedBuffer.length === suppliedBuffer.length && crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
    log('DonationAlerts OAuth: тело запроса прочитано; bytes=' + size + '; secret_matches=' + secretMatches);
    if (!secretMatches) {
      return sendDonationOAuthPage(response, 'Неверный App Secret', 'Введи API Key из приложения DonationAlerts. Значение не отображается и не сохраняется из формы.', 403);
    }
    const now = Date.now();
    for (const [key, value] of donationOAuthStates) if (!value || value.expiresAt <= now) donationOAuthStates.delete(key);
    const state = crypto.randomBytes(24).toString('hex');
    donationOAuthStates.set(state, { expiresAt: now + 10 * 60 * 1000 });
    const authorize = new URL('https://www.donationalerts.com/oauth/authorize');
    authorize.searchParams.set('client_id', DONATIONALERTS_CLIENT_ID);
    authorize.searchParams.set('redirect_uri', DONATIONALERTS_REDIRECT_URI);
    authorize.searchParams.set('response_type', 'code');
    authorize.searchParams.set('scope', DONATIONALERTS_SCOPE);
    authorize.searchParams.set('state', state);
    log('DonationAlerts OAuth: App Secret совпал; показываю страницу перехода в DonationAlerts.');
    const authorizeUrl = authorize.toString();
    const safeAuthorizeUrl = authorizeUrl.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const handoffHtml = '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Переход в DonationAlerts</title><body style="font:16px system-ui;background:#111;color:#eee;padding:24px;max-width:640px;margin:32px auto"><h2>Почти готово!</h2><p>Нажми кнопку ниже, чтобы открыть DonationAlerts и разрешить доступ к донатам.</p><p><a href="' + safeAuthorizeUrl + '" style="display:inline-block;padding:14px 20px;background:#f90;color:#111;text-decoration:none;font-weight:700;border-radius:9px">Открыть DonationAlerts</a></p><p style="color:#aaa;font-size:13px">Если кнопка не открывается, скопируй ссылку через долгое нажатие и открой её в обычном браузере.</p></body></html>';
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, max-age=0',
      'Pragma': 'no-cache', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"
    });
    response.end(handoffHtml);
  });
  request.on('error', () => {
    if (!response.destroyed) sendDonationOAuthPage(response, 'Ошибка запроса', 'Попробуй открыть страницу подключения ещё раз.', 400);
  });
}
async function handleDonationOAuthCallback(request, response) {
  const params = new URL(String(request.url || '/'), 'https://voxelblox.invalid').searchParams;
  const state = params.get('state') || '';
  const savedState = donationOAuthStates.get(state);
  if (!state || !savedState || savedState.expiresAt <= Date.now()) {
    if (state) donationOAuthStates.delete(state);
    return sendDonationOAuthPage(response, 'Ссылка устарела', 'Открой /donationalerts/connect на сервере VoxelBlox и начни авторизацию заново.', 400);
  }
  donationOAuthStates.delete(state);
  if (params.get('error')) return sendDonationOAuthPage(response, 'Доступ не разрешён', 'В DonationAlerts не было выдано разрешение. Можно начать заново.', 400);
  const code = params.get('code') || '';
  if (!code || code.length > 2048) return sendDonationOAuthPage(response, 'Не получен код', 'DonationAlerts не вернул код авторизации. Начни подключение заново.', 400);
  if (!TURSO_ENABLED || !tursoReady || !DONATIONALERTS_CLIENT_SECRET) {
    return sendDonationOAuthPage(response, 'Настройка не завершена', 'Проверь переменные Render и подключение Turso.', 503);
  }
  try {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: DONATIONALERTS_CLIENT_ID,
      client_secret: DONATIONALERTS_CLIENT_SECRET,
      redirect_uri: DONATIONALERTS_REDIRECT_URI,
      code
    });
    const tokenResponse = await fetch('https://www.donationalerts.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form,
      signal: AbortSignal.timeout(15000)
    });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenData || typeof tokenData.access_token !== 'string' || !tokenData.access_token) {
      log('DonationAlerts OAuth: обмен кода отклонён (HTTP ' + tokenResponse.status + ').');
      return sendDonationOAuthPage(response, 'Не удалось получить токен', 'DonationAlerts отклонил OAuth-запрос. Проверь App ID, App Secret и точный Redirect URL в приложении.', 502);
    }
    const check = await fetch('https://www.donationalerts.com/api/v1/alerts/donations?page=1', {
      headers: { Authorization: 'Bearer ' + tokenData.access_token, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000)
    });
    if (!check.ok) {
      log('DonationAlerts OAuth: выданный токен не прошёл проверку API (HTTP ' + check.status + ').');
      return sendDonationOAuthPage(response, 'Нет доступа к списку донатов', 'Разрешение oauth-donation-index не прошло проверку. Начни авторизацию заново и разреши доступ к донатам.', 502);
    }
    DONATIONALERTS_ACCESS_TOKEN = tokenData.access_token;
    DONATIONALERTS_REFRESH_TOKEN = typeof tokenData.refresh_token === 'string' ? tokenData.refresh_token : '';
    DONATIONALERTS_TOKEN_EXPIRES_AT = Date.now() + Math.max(60, Number(tokenData.expires_in) || 0) * 1000;
    await saveDonationAuth();
    donationAuthWarned = false;
    log('DonationAlerts: OAuth подключён, токены сохранены в зашифрованном виде.');
    return sendDonationOAuthPage(response, 'DonationAlerts подключён!', 'Авторизация прошла успешно. VoxelBlox теперь может проверять донаты с разрешением oauth-donation-index.');
  } catch (e) {
    log('DonationAlerts OAuth: ошибка подключения:', String(e && e.message || e).slice(0, 160));
    return sendDonationOAuthPage(response, 'Ошибка подключения', 'Не удалось завершить OAuth-подключение. Проверь настройки Render и попробуй снова.', 502);
  }
}

const srv = http.createServer((q, r) => {
  try {
    const isDonationConnectPost = q.method === 'POST' && String(q.url || '').split('?')[0] === '/donationalerts/connect';
    if (q.method !== 'GET' && q.method !== 'HEAD' && !isDonationConnectPost) { r.writeHead(405, { Allow: 'GET, HEAD, POST', ...SEC_HEADERS }); return r.end() }
    if (REQUIRE_HTTPS && !isSecure(q) && q.url !== '/healthz') { const h = String(q.headers.host || '').replace(/[^\w.:\-\[\]]/g, ''); r.writeHead(301, { Location: 'https://' + h + q.url.replace(/[\r\n]/g, ''), ...SEC_HEADERS }); return r.end() }
    if (isSecure(q)) SEC_HEADERS['Strict-Transport-Security'] = 'max-age=15552000';
    let u; try { u = decodeURIComponent(String(q.url).split('?')[0].split('#')[0]) } catch { r.writeHead(400, SEC_HEADERS); return r.end('Bad request') }
    if (u.includes('\0')) { r.writeHead(400, SEC_HEADERS); return r.end('Bad request') }
    if (u === '/donationalerts/connect') {
      if (q.method === 'POST') { handleDonationConnectPost(q, r); return; }
      if (q.method === 'HEAD') { r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS }); return r.end(); }
      const html = '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Подключить DonationAlerts</title><body style="font:16px system-ui;background:#111;color:#eee;padding:24px;max-width:560px;margin:32px auto"><h2>Подключить DonationAlerts к VoxelBlox</h2><p>Введи API Key (App Secret) из своего приложения DonationAlerts. Он проверяется сервером и не показывается в ответе.</p><form method="post" action="/donationalerts/connect" autocomplete="off"><label for="da-secret">API Key (App Secret)</label><input id="da-secret" name="client_secret" type="password" autocomplete="new-password" required style="box-sizing:border-box;width:100%;padding:14px;margin:12px 0;background:#222;color:#fff;border:1px solid #666;border-radius:8px"><button type="submit" style="padding:12px 18px;border:0;border-radius:8px;background:#f90;color:#111;font-weight:700;cursor:pointer">Продолжить в DonationAlerts</button><p style="color:#aaa;font-size:13px">После нажатия страница должна перейти на сайт DonationAlerts. Если этого не произойдёт, сервер покажет ошибку.</p></form></body></html>';
      r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, max-age=0', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" });
      return r.end(html);
    }
    if (u === '/donationalerts/callback') { if (q.method !== 'GET') { r.writeHead(405, { Allow: 'GET', ...SEC_HEADERS }); return r.end(); } void handleDonationOAuthCallback(q, r); return; }
    if (u === '/donation-healthz') {
      if (Date.now() - donationHealthCheckAt < 10000) {
        r.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS });
        return r.end(JSON.stringify({ ok: false, state: 'rate_limited' }));
      }
      donationHealthCheckAt = Date.now();
      assertDonationAlertsReady().then(() => {
        if (r.destroyed) return;
        r.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS });
        r.end(JSON.stringify({ ok: true, state: 'connected' }));
      }).catch(e => {
        if (r.destroyed) return;
        const message = String(e && e.message || 'DonationAlerts check failed').slice(0, 180);
        const state = !DONATIONALERTS_ACCESS_TOKEN ? 'missing' : /HTTP 401|HTTP 403/.test(message) ? 'rejected' : 'error';
        r.writeHead(state === 'error' ? 502 : 503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS });
        r.end(JSON.stringify({ ok: false, state, message }));
      });
      return;
    }
    if (u === '/healthz') { r.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', ...SEC_HEADERS }); return r.end('ok') }
    if (u === '/version.json') { r.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', ...SEC_HEADERS }); return r.end(JSON.stringify(versionInfo())) }
    if (u.startsWith('/clip/')) {
      const id = u.slice(6), clip = getClipRecord(id);
      if (!clip || !clip.b64 || !['video/mp4', 'video/webm'].includes(clip.mime)) { r.writeHead(404, SEC_HEADERS); return r.end() }
      const bytes = Buffer.from(clip.b64, 'base64'), headers = { 'Content-Type': clip.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=3600', ...SEC_HEADERS };
      const range = typeof q.headers.range === 'string' ? /^bytes=(\d*)-(\d*)$/.exec(q.headers.range.trim()) : null;
      if (q.headers.range && !range) { r.writeHead(416, { 'Content-Range': 'bytes */' + bytes.length, ...headers }); return r.end() }
      if (range) {
        const start = range[1] ? Number(range[1]) : Math.max(0, bytes.length - Number(range[2] || 0));
        const end = range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= bytes.length) {
          r.writeHead(416, { 'Content-Range': 'bytes */' + bytes.length, ...headers }); return r.end();
        }
        const part = bytes.subarray(start, end + 1);
        r.writeHead(206, { ...headers, 'Content-Length': part.length, 'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length });
        return r.end(q.method === 'HEAD' ? undefined : part);
      }
      r.writeHead(200, { ...headers, 'Content-Length': bytes.length });
      return r.end(q.method === 'HEAD' ? undefined : bytes);
    }
    if (u.startsWith('/icon/')) {
      const id = u.slice(6), pl = Object.hasOwn(DB.places, id) ? DB.places[id] : null, mm = pl && pl.icon ? ICON_RE.exec(pl.icon) : null;
      if (!mm) { r.writeHead(404, SEC_HEADERS); return r.end() }
      r.writeHead(200, { 'Content-Type': 'image/' + mm[1], 'Cache-Control': 'public, max-age=86400', ...SEC_HEADERS });
      return r.end(q.method === 'HEAD' ? undefined : Buffer.from(mm[2], 'base64'));
    }
    if (u.startsWith('/itex/')) {
      const id = u.slice(6), it = Object.hasOwn(DB.items, id) ? DB.items[id] : null, mm = it && it.tex ? TEX_RE.exec(it.tex) : null;
      if (!mm) { r.writeHead(404, SEC_HEADERS); return r.end() }
      r.writeHead(200, { 'Content-Type': 'image/' + mm[1], 'Cache-Control': 'public, max-age=86400', ...SEC_HEADERS });
      return r.end(q.method === 'HEAD' ? undefined : Buffer.from(mm[2], 'base64'));
    }
    if (u === '/') u = '/index.html';
    const p = path.resolve(PUB, '.' + u);
    if (p !== PUB && !p.startsWith(PUB + path.sep)) { r.writeHead(403, SEC_HEADERS); return r.end('403') }
    fs.readFile(p, (e, d) => {
      if (e) { r.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SEC_HEADERS }); return r.end('404') }
      const ext = path.extname(p).toLowerCase();
      r.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' || ext === '.js' ? 'no-cache' : 'public, max-age=3600', ...SEC_HEADERS });
      r.end(q.method === 'HEAD' ? undefined : ext === '.html' ? d.toString('utf8').replace(/__V__/g, versionInfo().version) : d);
    });
  } catch (e) { log('HTTP ошибка:', e.message); try { r.writeHead(500); r.end() } catch { } }
});
srv.headersTimeout = 20000; srv.requestTimeout = 30000; srv.keepAliveTimeout = 10000;

// ===================== WebSocket =====================
const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024, perMessageDeflate: false });
const rooms = new Map();            // ключ сервера 'плейс|инстанс' -> Set<ws>
const RMETA = new Map(), PLACE_ROOMS = new Map(), CODES = new Map();   // метаданные серверов, серверы по плейсу, коды частных серверов
const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const dirtyRooms = new Set();
const reconnectSnapshots = new Map();
const RECONNECT_GRACE_MS = 12000;
const ipConns = new Map();
const playSeen = new Map();
let nPid = 0, totalConn = 0;

function originOk(req) {
  const o = req.headers.origin; if (!o || o === 'null' || o.startsWith('file:')) return true;   // приложение Android (file://); токены не в cookie — CSWSH невозможен           // не браузер — CSWSH невозможен
  let host; try { host = new URL(o).host.toLowerCase() } catch { return false }
  if (ALLOWED_ORIGINS.includes(o.toLowerCase()) || ALLOWED_ORIGINS.includes(host)) return true;
  return host === String(req.headers.host || '').toLowerCase();
}
srv.on('upgrade', (req, sock, head) => {
  sock.on('error', () => { });
  const deny = (c, t) => { try { sock.write('HTTP/1.1 ' + c + ' ' + t + '\r\nConnection: close\r\n\r\n') } catch { } sock.destroy() };
  try {
    if (!originOk(req)) return deny(403, 'Forbidden');
    const ip = clientIp(req);
    if (totalConn >= MAX_CONN || (ipConns.get(ip) || 0) >= MAX_CONN_IP) return deny(429, 'Too Many Requests');
    if (!take('conn:' + ip, 2, 20)) return deny(429, 'Too Many Requests');
    wss.handleUpgrade(req, sock, head, ws => { ws.ip = ip; wss.emit('connection', ws, req) });
  } catch (e) { log('upgrade ошибка:', e.message); deny(400, 'Bad Request') }
});

const send = (w, o) => { if (w.readyState === 1) { if (w.bufferedAmount > 4e6) { w.terminate(); return } w.send(typeof o === 'string' ? o : JSON.stringify(o)) } };

// --- список плейсов для главной (лёгкие метаданные, без содержимого) ---
let metaCache = null, snapTimer = null;
const metaOf = p => ({ name: p.name, owner: p.owner, plays: p.plays, updated: p.updated, ic: p.icon ? p.iconV || 1 : 0, communityEnabled: !!(p.community && p.community.enabled), col: p.col && p.col.length ? p.col : undefined });
function metaList() {
  if (!metaCache) {
    const all = Object.keys(DB.places).map(id => [id, DB.places[id]]);
    all.sort((a, b) => b[1].plays - a[1].plays || b[1].updated - a[1].updated);
    metaCache = all;
  }
  return metaCache;
}
function snapFor(ws) {
  const all = metaList(), docs = nul(); const top = all.slice(0, 1000);
  for (const [id, p] of top) docs[id] = metaOf(p);
  if (all.length > 1000 && ws.u) for (const [id, p] of all.slice(1000)) if (p.owner.toLowerCase() === ws.u) docs[id] = metaOf(p);
  return { t: 'snap', c: 'places', docs };
}
function placesChanged() {
  metaCache = null; if (snapTimer) return;
  snapTimer = setTimeout(() => { snapTimer = null; for (const w of wss.clients) if (w.subs && w.u) send(w, snapFor(w)) }, 1500);
}

// --- комнаты ---
function roomPeers(id) {
  const S = rooms.get(id); if (!S) return [];
  return [...S].filter(w => w.pres).map(w => ({ peer: w.pid, presence: w.pres }));
}
setInterval(() => {   // не чаще 10 раз в секунду на комнату
  for (const id of dirtyRooms) { const S = rooms.get(id); if (!S) continue; const msg = JSON.stringify({ t: 'peers', peers: roomPeers(id) }); for (const w of S) send(w, msg) }
  dirtyRooms.clear();
}, 100).unref();
function dropRoom(key) {
  rooms.delete(key); dirtyRooms.delete(key);
  const mt = RMETA.get(key); RMETA.delete(key); if (!mt) return;
  const set = PLACE_ROOMS.get(mt.place); if (set) { set.delete(key); if (!set.size) PLACE_ROOMS.delete(mt.place) }
  if (mt.code) CODES.delete(mt.code);
}

function voiceBroadcast(roomId, event, data = {}, exclude = null) {
  const set = rooms.get(roomId); if (!set) return;
  for (const peer of set) if (peer !== exclude) send(peer, { t: 'voice', event, ...data });
}
function leaveVoice(ws) {
  const roomId = ws.room; if (!ws.voiceActive) return;
  ws.voiceActive = false;
  if (roomId) voiceBroadcast(roomId, 'peer-left', { peer: ws.pid }, ws);
}
function leaveRoom(w) {
  const id = w.room; if (!id) return; leaveVoice(w); w.room = null; w.pres = null; w.lastGroundedPresence = null;
  const S = rooms.get(id); if (!S) return; S.delete(w);
  if (S.size) dirtyRooms.add(id); else dropRoom(id);
}
function mkRoom(place, priv) {
  let inst, key; do { inst = crypto.randomBytes(3).toString('hex'); key = place + '|' + inst } while (rooms.has(key));
  let code = null; if (priv) do { code = Array.from({ length: 6 }, () => CODE_ABC[crypto.randomInt(CODE_ABC.length)]).join('') } while (CODES.has(code));
  rooms.set(key, new Set()); RMETA.set(key, { place, inst, priv: !!priv, code });
  let set = PLACE_ROOMS.get(place); if (!set) PLACE_ROOMS.set(place, set = new Set()); set.add(key);
  if (code) CODES.set(code, key);
  return key;
}

// --- вспомогательное ---
function need(ws) {   // требует вход; проверяет, что сессия ещё жива
  if (!ws.u) throw new Err('Нужно войти в аккаунт.', 'auth');
  const s = DB.sessions[ws.sh], now = Date.now();
  if (!s || s.exp < now || !DB.accounts[ws.u]) { dropAuth(ws); throw new Err('Сессия истекла, войди снова.', 'auth') }
  if (banActive(DB.accounts[ws.u]) && !ADMINS.has(ws.u)) { const bm = banMsg(DB.accounts[ws.u]); dropAuth(ws); throw new Err(bm, 'auth') }
  if (s.exp - now < SESSION_MS - 864e5) { s.exp = now + SESSION_MS; dirty('s', ws.sh) }
  return DB.accounts[ws.u];
}
function dropAuth(ws) { leaveRoom(ws); ws.subs = false; ws.u = null; ws.sh = null }
function setAuth(ws, key, sh) { if (ws.u !== key) { leaveRoom(ws); ws.subs = false } ws.u = key; ws.sh = sh }
function secureAuthOnly(ws) { if (REQUIRE_HTTPS && !ws.secure) throw new Err('Вход возможен только по HTTPS.') }
function validNick(n) {
  if (typeof n !== 'string' || !/^[A-Za-z0-9_А-яЁё]{3,16}$/.test(n)) return 'Ник: 3–16 символов (буквы, цифры, _).';
  if (/[A-Za-z]/.test(n) && /[Ѐ-ӿ]/.test(n)) return 'Ник не может смешивать русские и английские буквы.';
  return null;
}
const COMMON_PW = new Set(['123456', '1234567', '12345678', '123456789', '1234567890', 'password', 'password1', 'qwerty', 'qwerty123', '111111', '123123', 'qwertyuiop', 'йцукен', 'abc123', '000000', '12345678910', 'iloveyou', 'blockverse', 'voxelblox', 'voxelblox']);
function validPw(p, nick) {
  if (typeof p !== 'string' || p.length < 6) return 'Пароль: минимум 6 символов.';
  if (p.length > 128) return 'Пароль слишком длинный (максимум 128).';
  if (COMMON_PW.has(p.toLowerCase()) || p.toLowerCase() === nick.toLowerCase()) return 'Слишком простой пароль, придумай другой.';
  return null;
}
const rateUser = (ws, name, rate, burst) => { if (!take(name + ':' + ws.u, rate, burst)) throw new Err('Слишком часто, подожди секунду.') };
const strId = v => typeof v === 'string' && v.length > 0 && v.length <= 40 ? v : null;

// ===================== обработчики =====================
const H = nul();

H.register = async (ws, m) => {
  secureAuthOnly(ws);
  if (!take('regtry:' + ws.ip, 0.05, 40)) throw new Err('Слишком много попыток. Подожди немного.');
  const nick = typeof m.nick === 'string' ? m.nick.trim() : '', pass = m.pass;
  const e1 = validNick(nick); if (e1) throw new Err(e1);
  const e2 = validPw(pass, nick); if (e2) throw new Err(e2);
  const key = nick.toLowerCase(), sk = skeleton(nick);
  if (DB.accounts[key] || SKEL.has(sk) || RESERVED.has(sk)) throw new Err('Этот ник уже занят.');
  if (!take('reg:' + ws.ip, 10 / 3600, 10)) throw new Err('Слишком много регистраций с этого адреса. Попробуй позже.');
  const pw = await hashPw(pass);
  if (DB.accounts[key] || SKEL.has(sk)) throw new Err('Этот ник уже занят.');   // повторная проверка: за время хэширования мог зарегистрироваться другой
  const createdAt = Date.now();
  const a = { nick, pw, created: createdAt, coins: 25, owned: [], eq: {}, pets: nul(), seen: [], adel: false, freeBundleClaimed: false, lastLogin: createdAt, loginHistory: [createdAt], fr: [], inc: [], out: [] };
  DB.accounts[key] = a; SKEL.set(sk, key);
  ensureNewYearEvent(key);
  accountAudit(key, 'Account created', nick, { note: 'Registration completed' });
  const token = newSession(key); setAuth(ws, key, sha(token)); dirty('a', key); pushNewYearNotice(key);
  return { token, me: pub(a) };
};

H.login = async (ws, m) => {
  secureAuthOnly(ws);
  const nick = typeof m.nick === 'string' ? m.nick.trim().slice(0, 40) : '', pass = typeof m.pass === 'string' ? m.pass : '';
  const key = nick.toLowerCase(), kIp = 'f:ip:' + ws.ip, kIpNick = 'f:in:' + ws.ip + ':' + key, kNick = 'f:n:' + key;
  if (failCount(kIp) >= 25 || failCount(kIpNick) >= 6 || failCount(kNick) >= 60) throw new Err('Слишком много неудачных попыток. Подожди 15 минут.');
  if (!nick || !pass || pass.length > 128) { failAdd(kIp, 9e5); throw new Err('Неверный ник или пароль.') }
  const a = Object.hasOwn(DB.accounts, key) ? DB.accounts[key] : null;
  let ok = false;
  if (!a) { if (DUMMY) await checkPw(pass, DUMMY).catch(() => { }) }
  else if (a.pw) ok = await checkPw(pass, a.pw);
  else if (a.hash) {   // миграция со старого формата
    ok = safeEq(legacyHash(key, pass), a.hash);
    if (ok) { const pw = await hashPw(pass); if (DB.accounts[key] === a) { a.pw = pw; delete a.hash; dirty('a', key) } }
  }
  if (!ok || DB.accounts[key] !== a) { failAdd(kIp, 9e5); failAdd(kIpNick, 9e5); failAdd(kNick, 36e5); throw new Err('Неверный ник или пароль.') }
  fails.delete(kIpNick);
  if (banActive(a) && !ADMINS.has(key)) throw new Err(banMsg(a));
  a.lastLogin = Date.now();
  ensureNewYearEvent(key);
  a.loginHistory = Array.isArray(a.loginHistory) ? a.loginHistory : []; a.loginHistory.push(a.lastLogin); if (a.loginHistory.length > 30) a.loginHistory.splice(0, a.loginHistory.length - 30);
  const token = newSession(key); setAuth(ws, key, sha(token)); dirty('a', key); pushNewYearNotice(key);
  return { token, me: pub(a) };
};

H.resume = async (ws, m) => {
  if (!take('res:' + ws.ip, 1, 30)) throw new Err('Слишком часто.');
  const s = sessionByToken(m.token);
  if (!s) throw new Err('Сессия истекла, войди снова.', 'auth');
  if (banActive(DB.accounts[s.key]) && !ADMINS.has(s.key)) throw new Err(banMsg(DB.accounts[s.key]), 'auth');
  setAuth(ws, s.key, s.h);
  ensureNewYearEvent(s.key); pushNewYearNotice(s.key);
  return { me: pub(DB.accounts[s.key]) };
};

H.logout = async ws => { if (ws.sh) { const h = ws.sh; delete DB.sessions[h]; dirty('s', h) } dropAuth(ws); return 1 };

H.me = async ws => pub(need(ws));

// ===================== почта: привязка e-mail и восстановление пароля =====================
// Почта считается привязанной ТОЛЬКО после ввода 6-значного кода, присланного на неё: так никто не может привязать чужой адрес.
// Сбросить пароль можно только через подтверждённую почту аккаунта; код живёт 10 минут, 5 попыток, одноразовый.
const SMTP = { host: process.env.SMTP_HOST || '', port: +process.env.SMTP_PORT || 465, user: process.env.SMTP_USER || '', pass: process.env.SMTP_PASS || '' };
SMTP.from = process.env.SMTP_FROM || SMTP.user || 'no-reply@voxelblox.local';
SMTP.secure = process.env.SMTP_SECURE != null ? process.env.SMTP_SECURE === '1' : SMTP.port === 465;
const b64 = s => Buffer.from(s, 'utf8').toString('base64');
const addrOnly = s => (/<([^>]+)>/.exec(s) || [null, s])[1].trim();
const SUPPORT_MAIL_READY = !!(SMTP.host || (String(process.env.MAIL_WEBAPP_URL || '').trim() && String(process.env.MAIL_API_TOKEN || '').trim()));
function smtpSend(to, subject, text) {
  return new Promise((resolve, reject) => {
    let sock, buf = '', waiter = null, done = false;
    const fail = e => { if (done) return; done = true; try { sock && sock.destroy() } catch { } reject(e instanceof Error ? e : new Error(String(e))) };
    const timer = setTimeout(() => fail(new Error('SMTP: таймаут')), 25000);
    const feed = d => {
      buf += d.toString('utf8');
      for (;;) {   // ответ закончен строкой вида "250 text" (после кода — пробел)
        const lines = buf.split('\r\n'); if (lines.length < 2) return;
        const idx = lines.findIndex((l, i) => i < lines.length - 1 && /^\d{3} /.test(l)); if (idx < 0) return;
        const resp = lines.slice(0, idx + 1); buf = lines.slice(idx + 1).join('\r\n');
        const w = waiter; waiter = null; if (w) w({ code: +resp[idx].slice(0, 3), text: resp.join('\n') });
      }
    };
    const wait = () => new Promise(r => { waiter = r });
    const cmd = async (line, ok) => { sock.write(line + '\r\n'); const r = await wait(); if (!ok.includes(r.code)) throw new Error('SMTP ' + r.code + ' на «' + line.split(' ')[0] + '»'); return r };
    const attach = s => { sock = s; s.on('data', feed); s.on('error', fail); s.on('close', () => { if (!done) fail(new Error('SMTP: соединение закрыто')) }) };
    (async () => {
      const opts = { host: SMTP.host, port: SMTP.port, servername: SMTP.host };
      await new Promise((res, rej) => { const s = SMTP.secure ? tls.connect(opts, res) : net.connect(SMTP.port, SMTP.host, res); s.once('error', rej); attach(s) });
      let r = await wait(); if (r.code !== 220) throw new Error('SMTP: сервер не готов');
      const ehlo = await cmd('EHLO voxelblox', [250]);
      if (!SMTP.secure && /STARTTLS/i.test(ehlo.text)) {
        await cmd('STARTTLS', [220]);
        sock.removeAllListeners('data'); sock.removeAllListeners('close'); sock.removeAllListeners('error');
        await new Promise((res, rej) => { const s = tls.connect({ socket: sock, servername: SMTP.host }, res); s.once('error', rej); attach(s) });
        await cmd('EHLO voxelblox', [250]);
      }
      if (SMTP.user) { await cmd('AUTH LOGIN', [334]); await cmd(b64(SMTP.user), [334]); await cmd(b64(SMTP.pass), [235]) }
      await cmd('MAIL FROM:<' + addrOnly(SMTP.from) + '>', [250]);
      await cmd('RCPT TO:<' + to + '>', [250, 251]);
      await cmd('DATA', [354]);
      const body = b64(text).replace(/(.{76})/g, '$1\r\n');
      const msg = ['From: ' + SMTP.from.replace(/[\r\n]/g, ''), 'To: <' + to + '>', 'Subject: =?UTF-8?B?' + b64(subject) + '?=', 'Date: ' + new Date().toUTCString(),
        'Message-ID: <' + crypto.randomBytes(12).toString('hex') + '@voxelblox>', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', body].join('\r\n');
      await cmd(msg + '\r\n.', [250]);
      try { sock.write('QUIT\r\n') } catch { }
      done = true; clearTimeout(timer); try { sock.end() } catch { } resolve(true);
    })().catch(e => { clearTimeout(timer); fail(e) });
  });
}
async function sendMail(to, subject, text) {
  const webAppUrl = String(process.env.MAIL_WEBAPP_URL || '').trim();
  const apiToken = String(process.env.MAIL_API_TOKEN || '').trim();
  if (webAppUrl) {
    if (!apiToken) throw new Error('MAIL_API_TOKEN не задан в Render.');
    const match = String(text || '').match(/(?:^|\D)(\d{6})(?:\D|$)/);
    if (!match) throw new Error('Не удалось извлечь шестизначный код письма.');
    const response = await fetch(webAppUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: apiToken, to, code: match[1] }),
      signal: AbortSignal.timeout(15000)
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result || result.ok !== true) {
      throw new Error('Apps Script отклонил отправку письма' + (result && result.error ? ': ' + String(result.error).slice(0, 120) : ''));
    }
    return true;
  }
  if (!SMTP.host) { log('[ПОЧТА не настроена — SMTP_HOST не задан] кому:', to, '|', subject); throw new Error('Почтовый сервис не настроен.') }
  await smtpSend(to, subject, text); return true;
}
const MAIL_TX = {
  verify: { en: ['VoxelBlox: confirm your email', c => 'Your VoxelBlox confirmation code: ' + c + '\n\nEnter it in Settings → Account to link this email to your account.\nThe code works for 10 minutes. If you did not request it, just ignore this email.'],
    ru: ['VoxelBlox: подтверждение почты', c => 'Ваш код подтверждения VoxelBlox: ' + c + '\n\nВведите его в Настройки → Аккаунт, чтобы привязать эту почту к аккаунту.\nКод действует 10 минут. Если вы его не запрашивали — просто проигнорируйте письмо.'] },
  reset: { en: ['VoxelBlox: password reset code', (c, n) => 'Someone asked to reset the password for the account "' + n + '".\n\nYour code: ' + c + '\n\nIt works for 10 minutes. If this was not you, ignore this email: your password stays the same.'],
    ru: ['VoxelBlox: код для сброса пароля', (c, n) => 'Кто-то запросил сброс пароля для аккаунта «' + n + '».\n\nВаш код: ' + c + '\n\nОн действует 10 минут. Если это были не вы — проигнорируйте письмо, пароль останется прежним.'] },
};
const MAILV = new Map();   // коды: 'v:ключ' (привязка) / 'r:ключ' (сброс) -> {salt,h,email,exp,tries}
setInterval(() => { const n = Date.now(); for (const [k, v] of MAILV) if (v.exp < n) MAILV.delete(k) }, 60e3).unref();
function issueCode(slot, email) {
  const code = String(crypto.randomInt(1000000)).padStart(6, '0'), salt = crypto.randomBytes(8).toString('hex');
  MAILV.set(slot, { salt, h: sha(salt + code), email, exp: Date.now() + 10 * 60e3, tries: 0 });
  return code;
}
function checkCode(slot, code) {   // true / false; после 5 неверных попыток код сгорает
  const r = MAILV.get(slot); if (!r || r.exp < Date.now()) { MAILV.delete(slot); return null }
  if (typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) { if (++r.tries >= 5) MAILV.delete(slot); return false }
  if (++r.tries > 5) { MAILV.delete(slot); return false }
  if (safeEq(sha(r.salt + code.trim()), r.h)) { MAILV.delete(slot); return r }
  if (r.tries >= 5) MAILV.delete(slot);
  return false;
}
const normEmail = e => typeof e === 'string' ? e.trim().toLowerCase() : '';
const langOf = m => m && m.lang === 'ru' ? 'ru' : 'en';
async function needPw(ws, a, pass) {   // повторный ввод пароля для опасных действий
  if (typeof pass !== 'string' || !pass || pass.length > 128 || !a.pw) throw new Err('Введи свой пароль.');
  const k = 'f:pw:' + ws.u; if (failCount(k) >= 8) throw new Err('Слишком много неудачных попыток. Подожди 15 минут.');
  if (!(await checkPw(pass, a.pw))) { failAdd(k, 9e5); throw new Err('Неверный пароль.') }
}

H['email.set'] = async (ws, m) => {   // шаг 1: отправить код на новую почту
  secureAuthOnly(ws); const a = need(ws); const email = normEmail(m.email);
  if (email.length > 120 || !EMAIL_RE.test(email)) throw new Err('Введи правильный адрес почты.');
  await needPw(ws, a, m.pass);
  if (a.email === email) throw new Err('Эта почта уже привязана к твоему аккаунту.');
  if (EMAILS.has(email)) throw new Err('Эта почта уже привязана к другому аккаунту.');
  if (!take('emset:' + ws.u, 1 / 60, 1)) throw new Err('Подожди минуту перед следующим письмом.');
  if (!take('emto:' + email, 5 / 3600, 5) || !take('emip:' + ws.ip, 20 / 3600, 20)) throw new Err('Слишком много писем. Попробуй позже.');
  const code = issueCode('v:' + ws.u, email), tx = MAIL_TX.verify[langOf(m)];
  try { await sendMail(email, tx[0], tx[1](code)) } catch (e) { MAILV.delete('v:' + ws.u); log('Не удалось отправить письмо:', e.message); throw new Err('Не удалось отправить письмо. Проверь адрес или попробуй позже.') }
  return { sent: true };
};
H['email.verify'] = async (ws, m) => {   // шаг 2: ввести код — почта привязана
  secureAuthOnly(ws); const a = need(ws);
  const r = checkCode('v:' + ws.u, m.code);
  if (r === null) throw new Err('Код устарел. Запроси новый.');
  if (r === false) throw new Err('Неверный код.');
  if (EMAILS.has(r.email) && EMAILS.get(r.email) !== ws.u) throw new Err('Эта почта уже привязана к другому аккаунту.');
  const oldEmail = a.email || '';
  if (oldEmail) EMAILS.delete(oldEmail);
  a.email = r.email;
  if (!a.firstEmail) { a.firstEmail = oldEmail || r.email; a.firstEmailAt = oldEmail ? 0 : Date.now() }
  if (oldEmail && oldEmail !== r.email) { a.emailHistory = Array.isArray(a.emailHistory) ? a.emailHistory : []; a.emailHistory.push({ email: oldEmail, at: Date.now(), by: a.nick }); if (a.emailHistory.length > 40) a.emailHistory.shift() }
  EMAILS.set(r.email, ws.u);
  if (oldEmail !== r.email) accountAudit(ws.u, oldEmail ? 'Verified email changed' : 'First email verified', a.nick, { oldEmail, newEmail: r.email });
  dirty('a', ws.u);
  return { me: pub(a) };
};
H['email.remove'] = async (ws, m) => {
  secureAuthOnly(ws); const a = need(ws); await needPw(ws, a, m.pass);
  if (a.email) {
    const oldEmail = a.email; EMAILS.delete(oldEmail); delete a.email;
    a.emailHistory = Array.isArray(a.emailHistory) ? a.emailHistory : []; a.emailHistory.push({ email: oldEmail, at: Date.now(), by: a.nick }); if (a.emailHistory.length > 40) a.emailHistory.shift();
    accountAudit(ws.u, 'Verified email removed', a.nick, { oldEmail, note: 'Removed by account owner' }); dirty('a', ws.u);
  }
  MAILV.delete('v:' + ws.u);
  return { me: pub(a) };
};
H['pw.forgot'] = async (ws, m) => {   // не пользователь «вошёл», а владелец почты: ответ всегда одинаковый, чтобы нельзя было выяснять, кто зарегистрирован
  secureAuthOnly(ws);
  if (!take('fg:' + ws.ip, 10 / 3600, 10)) throw new Err('Слишком много попыток. Подожди немного.');
  const nick = typeof m.nick === 'string' ? m.nick.trim().slice(0, 40) : '', email = normEmail(m.email), key = nick.toLowerCase();
  if (!nick || email.length > 120 || !EMAIL_RE.test(email)) throw new Err('Введи ник и адрес почты.');
  const a = Object.hasOwn(DB.accounts, key) ? DB.accounts[key] : null;
  if (a && a.email && a.email === email && take('fgk:' + key, 5 / 3600, 5)) {
    const code = issueCode('r:' + key, email), tx = MAIL_TX.reset[langOf(m)];
    sendMail(email, tx[0], tx[1](code, a.nick)).catch(e => log('Не удалось отправить письмо:', e.message));
  }
  return { sent: true };
};
H['pw.reset'] = async (ws, m) => {
  secureAuthOnly(ws);
  const nick = typeof m.nick === 'string' ? m.nick.trim().slice(0, 40) : '', key = nick.toLowerCase(), kIp = 'f:rip:' + ws.ip, kN = 'f:rn:' + key;
  if (failCount(kIp) >= 20 || failCount(kN) >= 10) throw new Err('Слишком много неудачных попыток. Подожди 15 минут.');
  const a = Object.hasOwn(DB.accounts, key) ? DB.accounts[key] : null;
  const r = a ? checkCode('r:' + key, m.code) : false;
  if (!r) { failAdd(kIp, 9e5); failAdd(kN, 9e5); throw new Err('Неверный или просроченный код.') }
  if (a.email !== r.email) throw new Err('Неверный или просроченный код.');
  const e2 = validPw(m.pass, a.nick); if (e2) { MAILV.set('r:' + key, r); r.tries = Math.max(0, r.tries - 1); throw new Err(e2) }
  const pw = await hashPw(m.pass);
  a.pw = pw; delete a.hash; accountAudit(key, 'Password reset completed', a.nick, { note: 'Completed through verified email code' }); dirty('a', key);
  for (const h of Object.keys(DB.sessions)) if (DB.sessions[h].u === key) { delete DB.sessions[h]; dirty('s', h) }   // все старые входы разлогиниваются
  for (const w of wss.clients) if (w.u === key) dropAuth(w);
  fails.delete(kN);
  return { ok: true };
};


// ===================== вещи, созданные игроками =====================
const ISLOTS = new Set(['hair', 'hat', 'acc', 'shirt', 'pants']), MAX_ITEMS_PER_USER = 30, MAX_PRICE = 500, MAX_PARTS = 24, MAX_TEX = 90000;
const TEX_RE = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+\/]+={0,2})$/;
function cleanParts(v) {
  if (!Array.isArray(v)) return null; const out = [];
  for (const p of v.slice(0, MAX_PARTS)) {
    if (!Array.isArray(p) || p.length < 7 || typeof p[6] !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(p[6])) continue;
    out.push([num(p[0], -3, 3, 0), num(p[1], -4, 3.5, 0), num(p[2], -3, 3, 0), num(p[3], .05, 2.6, .5), num(p[4], .05, 2.6, .5), num(p[5], .05, 2.6, .5), p[6].toLowerCase()].map(x => typeof x === 'number' ? +x.toFixed(3) : x));
  }
  return out.length ? out : null;
}
function normItem(id, it) {
  if (!it || typeof it !== 'object' || !ISLOTS.has(it.slot) || typeof it.owner !== 'string') return null;
  const r = { name: clean(it.name, 30) || 'Вещь', slot: it.slot, owner: it.owner, price: Math.floor(num(it.price, 0, MAX_PRICE, 0)), created: +it.created || Date.now(), sales: Math.max(0, Math.floor(+it.sales || 0)), rep: Array.isArray(it.rep) ? it.rep.filter(x => typeof x === 'string').slice(0, 10) : [] };
  if (typeof it.model === 'string' && /^ff_[a-z0-9_]{1,40}$/.test(it.model)) r.model = it.model;
  if (it.limited === true) r.limited = true;
  if (typeof it.bundleId === 'string' && /^[a-z0-9_-]{1,24}$/.test(it.bundleId)) r.bundleId = it.bundleId;
  if (it.slot === 'shirt' || it.slot === 'pants') { if (typeof it.tex === 'string' && it.tex.length <= MAX_TEX && TEX_RE.test(it.tex)) r.tex = it.tex; else return null }
  else { const p = cleanParts(it.parts); if (!p) return null; r.parts = p }
  return r;
}
const itemVisible = it => it && (it.bundleId || it.rep.length < 3);
const itemPub = (id, it) => { if (!it || typeof it !== 'object') { const official = FASTFOOD_BUNDLE.items.find(x => x.id === id); if (!official) throw new Err('Вещь временно недоступна.'); it = { name: official.name, slot: official.slot, owner: 'VoxelBlox', price: 0, sales: 0, parts: [[0, .5, 0, .1, .1, .1, '#ffffff']], model: official.model, limited: true, bundleId: FASTFOOD_BUNDLE.id }; } const o = { id, name: it.name, slot: it.slot, owner: it.owner, price: it.price, sales: it.sales }; if (it.parts) o.parts = it.parts; if (it.tex) o.tx = 1; if (it.model) o.model = it.model; if (it.limited) o.limited = true; if (it.bundleId) o.bundleId = it.bundleId; if (it.bundleId === 'fastfood') o.expiresAt = FASTFOOD_EXPIRES_AT; return o };
(function normalizeItems() { const m = nul(); for (const id of Object.keys(DB.items)) { const it = normItem(id, DB.items[id]); if (it) { m[id] = it; if (DB.accounts[it.owner.toLowerCase()]) OWN_FREE[id] = 1 } } DB.items = m })();

// Fast Food Bundle — authoritative catalogue and ownership checks stay on this server.
const FASTFOOD_EXPIRES_AT = Date.UTC(2026, 11, 9, 13, 0, 3); // Seven days from 2026-12-02 16:00:03 UTC+03.
const FASTFOOD_BUNDLE = { id: 'fastfood', price: 200, expiresAt: FASTFOOD_EXPIRES_AT, items: [
  { id: 'ffpizza1', name: 'Pizza Box - Domino’s', slot: 'hat', model: 'ff_pizza_dominus' },
  { id: 'ffgrimace1', name: 'Grimace Shake', slot: 'acc', model: 'ff_grimace_shake' }
] };
// Retire the removed KFC item. The former Grimace ID is migrated, not revoked.
if (DB.items.ffkfc1) { delete DB.items.ffkfc1; dirty('i', 'ffkfc1'); }
if (DB.items.ffmcd1) { delete DB.items.ffmcd1; dirty('i', 'ffmcd1'); }
for (const key of Object.keys(DB.accounts)) {
  const a = DB.accounts[key]; let changed = false;
  const oldGrimaceKey = 'u:ffmcd1', grimaceKey = 'u:ffgrimace1';
  if (Array.isArray(a.owned) && a.owned.includes(oldGrimaceKey)) {
    a.owned = [...new Set(a.owned.map(x => x === oldGrimaceKey ? grimaceKey : x))]; changed = true;
  }
  if (a.eq && (a.eq.hat === oldGrimaceKey || a.eq.acc === oldGrimaceKey)) {
    if (a.eq.hat === oldGrimaceKey) delete a.eq.hat;
    a.eq.acc = grimaceKey; changed = true;
  }
  // A paid bundle always granted the pizza item as well. Restore the renamed Grimace entitlement
  // for old paid-bundle accounts whose former ffmcd1 key was removed by the previous migration.
  if (Array.isArray(a.owned) && a.owned.includes('u:ffpizza1') && a.freeBundleClaimed !== true && !a.owned.includes(grimaceKey)) {
    a.owned.push(grimaceKey); changed = true;
  }
  if (changed) dirty('a', key);
}
for (const item of FASTFOOD_BUNDLE.items) {
  const raw = { name: item.name, slot: item.slot, owner: 'VoxelBlox', price: 0, created: 1795896000000, sales: 0, rep: [], parts: [[0, 0.5, 0, 0.1, 0.1, 0.1, '#ffffff']], model: item.model, limited: true, bundleId: FASTFOOD_BUNDLE.id };
  const previous = DB.items[item.id];
  const normalized = normItem(item.id, { ...(previous || {}), ...raw });
  if (normalized) {
    DB.items[item.id] = normalized;
    if (!previous || !previous.model || !previous.limited || previous.bundleId !== FASTFOOD_BUNDLE.id) dirty('i', item.id);
  }
}
function ensureFastFoodItem(item) { let it = DB.items[item.id]; if (it && it.bundleId === FASTFOOD_BUNDLE.id && it.model === item.model) return it; const raw = { name: item.name, slot: item.slot, owner: 'VoxelBlox', price: 0, created: Date.now(), sales: 0, rep: [], parts: [[0, .5, 0, .1, .1, .1, '#ffffff']], model: item.model, limited: true, bundleId: FASTFOOD_BUNDLE.id }; const restored = normItem(item.id, raw); if (!restored) throw new Err('Предмет набора временно недоступен. Монеты не списаны.'); DB.items[item.id] = restored; dirty('i', item.id); return restored; }
const FASTFOOD_ITEM_IDS = new Set(FASTFOOD_BUNDLE.items.map(x => x.id));
const fastFoodOwns = (a, id) => Array.isArray(a && a.owned) && (a.owned.includes('u:' + id) || (id === 'ffgrimace1' && a.owned.includes('u:ffmcd1')));
const itemUsable = (a, k, key) => { const id = key.slice(2), it = Object.hasOwn(DB.items, id) ? DB.items[id] : null; return it && itemVisible(it) && (k === it.slot) && (it.bundleId ? a.owned.includes(key) : (it.owner.toLowerCase() === a.nick.toLowerCase() || it.price === 0 || a.owned.includes(key))) ? it : null };

H['item.create'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'icre', 0.05, 8);
  const slot = m.slot; if (typeof slot !== 'string' || !ISLOTS.has(slot)) throw new Err('Неизвестный тип вещи.');
  const mine = Object.values(DB.items).filter(i => i.owner.toLowerCase() === ws.u).length;
  if (mine >= MAX_ITEMS_PER_USER) throw new Err('Достигнут лимит вещей (' + MAX_ITEMS_PER_USER + ').');
  const name = clean(m.name, 30); if (!name) throw new Err('Введи название вещи.');
  const raw = { name, slot, owner: a.nick, price: m.price, created: Date.now(), parts: m.parts, tex: m.tex };
  const it = normItem('x', raw); if (!it) throw new Err(slot === 'shirt' || slot === 'pants' ? 'Нужна картинка PNG или JPG (до ~60 КБ).' : 'Некорректная форма вещи.');
  let id; do { id = 'i' + crypto.randomBytes(6).toString('hex') } while (DB.items[id]);
  DB.items[id] = it; OWN_FREE[id] = 1; dirty('i', id); return itemPub(id, it);
};
H['avatar.catalog'] = async (ws, m) => {
  const account = need(ws);
  rateUser(ws, 'avatarcat', 2, 8);
  const scope = m.scope === 'mine' ? 'mine' : m.scope === 'owned' ? 'owned' : 'all';
  const slot = typeof m.slot === 'string' && ISLOTS.has(m.slot) ? m.slot : '';
  const result = filterAvatarCatalog(DB.items, {
    scope,
    slot,
    q: m.q,
    sort: m.sort,
    page: m.page,
    ownerKey: ws.u,
    owned: new Set(Array.isArray(account.owned) ? account.owned : []),
    isVisible: (item) => itemVisible(item) &&
      (item.bundleId !== FASTFOOD_BUNDLE.id || Date.now() < FASTFOOD_EXPIRES_AT)
  });
  return {
    coins: Math.max(0, Math.floor(Number(account.coins) || 0)),
    items: result.ids.map(id => {
      const item = DB.items[id];
      return { ...itemPub(id, item), ...decorateCatalogItem(id, item, ws.u,
        new Set(Array.isArray(account.owned) ? account.owned : [])) };
    }),
    more: result.more,
    total: result.total,
    page: result.page,
    pageSize: result.pageSize,
    scope,
    slot: slot || null,
    sort: m.sort === 'popular' || m.sort === 'name' ? m.sort : 'recent'
  };
};

H['item.list'] = async (ws, m) => {
  need(ws); rateUser(ws, 'ilist', 2, 8);
  const scope = m.scope === 'mine' ? 'mine' : m.scope === 'owned' ? 'owned' : 'all', a = DB.accounts[ws.u];
  const slot = typeof m.slot === 'string' && ISLOTS.has(m.slot) ? m.slot : null;
  let ids = Object.keys(DB.items).filter(id => { const it = DB.items[id], key = 'u:' + id; if (slot && it.slot !== slot) return false; if (scope === 'mine') return it.owner.toLowerCase() === ws.u; if (scope === 'owned') return a.owned.includes(key); if (it.bundleId === FASTFOOD_BUNDLE.id && Date.now() >= FASTFOOD_EXPIRES_AT) return false; return itemVisible(it) });
  ids.sort((x, y) => DB.items[y].created - DB.items[x].created);
  const page = Math.max(0, Math.floor(+m.page || 0)); ids = ids.slice(page * 48, page * 48 + 49);
  const more = ids.length > 48; return { items: ids.slice(0, 48).map(id => itemPub(id, DB.items[id])), more };
};
H['item.get'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'iget', 5, 15);
  const out = []; for (const id of (Array.isArray(m.ids) ? m.ids.slice(0, 24) : [])) { if (typeof id === 'string' && Object.hasOwn(DB.items, id)) { const it = DB.items[id]; if ((itemVisible(it) || it.owner.toLowerCase() === ws.u) && (it.bundleId !== FASTFOOD_BUNDLE.id || Date.now() < FASTFOOD_EXPIRES_AT || a.owned.includes('u:' + id))) out.push(itemPub(id, it)) } }
  return { items: out };
};
H['item.delete'] = async (ws, m) => {
  need(ws); const id = typeof m.item === 'string' ? m.item : '';
  if (!Object.hasOwn(DB.items, id) || DB.items[id].owner.toLowerCase() !== ws.u || DB.items[id].bundleId) throw new Err('Вещь не найдена.');
  delete DB.items[id]; delete OWN_FREE[id]; dirty('i', id); return 1;
};

// ---------- Toolbox: ассеты игроков (скрипты, анимации, предметы) ----------
const ASSET_TYPES = new Set(['script', 'anim', 'model']), MAX_ASSETS_PER_USER = 100;
const assetPub = (id, a, ws) => ({ id, type: a.type, name: a.name, desc: a.desc || '', owner: a.owner, uses: a.uses || 0, created: a.created, mine: !!ws && a.owner.toLowerCase() === ws.u });
H['asset.publish'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'apub', 0.05, 6);
  const type = m.type; if (!ASSET_TYPES.has(type)) throw new Err('Неизвестный тип ассета.');
  if (Object.values(DB.assets).filter(x => x.type !== 'clip' && x.owner.toLowerCase() === ws.u).length >= MAX_ASSETS_PER_USER) throw new Err('Слишком много ваших ассетов (максимум ' + MAX_ASSETS_PER_USER + ').');
  const name = clean(m.name, 40); if (!name) throw new Err('Нужно название.');
  let data;
  if (type === 'script') {
    if (!m.data || typeof m.data.code !== 'string' || !m.data.code.trim()) throw new Err('Пустой скрипт.');
    if (m.data.code.length > MAX_LUA) throw new Err('Скрипт слишком длинный.');
    data = { code: m.data.code };
  } else if (type === 'anim') {
    const an = cleanAnims([m.data])[0]; if (!an || !an.kf.length) throw new Err('В анимации нет ключевых кадров.'); data = an;
  } else {
    const arr = cleanObjs(m.data, true).filter(o => !o.base); if (!arr.length) throw new Err('Нечего публиковать.');
    if (arr.length > 300) throw new Err('Слишком много объектов (максимум 300).'); data = arr;
  }
  const json = JSON.stringify(data); if (json.length > MAX_CONTENT) throw new Err('Ассет слишком большой.');
  let id; do { id = 't' + crypto.randomBytes(6).toString('hex') } while (DB.assets[id]);
  DB.assets[id] = { type, name, desc: clean(m.desc, 200), owner: a.nick, created: Date.now(), uses: 0, data: json };
  dirty('t', id); return assetPub(id, DB.assets[id], ws);
};
H['asset.list'] = async (ws, m) => {
  need(ws); rateUser(ws, 'alist', 2, 8);
  const type = ASSET_TYPES.has(m.type) ? m.type : '', q = typeof m.q === 'string' ? m.q.trim().toLowerCase().slice(0, 40) : '', mine = m.scope === 'mine';
  const ids = Object.keys(DB.assets).filter(id => { const a = DB.assets[id]; if (a.type === 'clip') return false; if (type && a.type !== type) return false; if (mine && a.owner.toLowerCase() !== ws.u) return false; return !q || (a.name + ' ' + (a.desc || '') + ' ' + a.owner).toLowerCase().includes(q) });
  ids.sort((x, y) => m.sort === 'pop' ? (DB.assets[y].uses - DB.assets[x].uses) || (DB.assets[y].created - DB.assets[x].created) : DB.assets[y].created - DB.assets[x].created);
  return { items: ids.slice(0, 48).map(id => assetPub(id, DB.assets[id], ws)), more: ids.length > 48 };
};
H['asset.get'] = async (ws, m) => {
  need(ws); rateUser(ws, 'aget', 1, 10);
  const id = typeof m.id === 'string' ? m.id : ''; if (!Object.hasOwn(DB.assets, id)) throw new Err('Ассет не найден.');
  const a = DB.assets[id]; if (a.type === 'clip') throw new Err('Это видео, а не ассет Toolbox.'); if (a.owner.toLowerCase() !== ws.u) { a.uses = (a.uses || 0) + 1; dirty('t', id) }
  return { ...assetPub(id, a, ws), data: JSON.parse(a.data) };
};
H['asset.delete'] = async (ws, m) => {
  need(ws); const id = typeof m.id === 'string' ? m.id : '';
  if (!Object.hasOwn(DB.assets, id) || DB.assets[id].owner.toLowerCase() !== ws.u) throw new Err('Ассет не найден.');
  delete DB.assets[id]; dirty('t', id); return 1;
};

function getClipRecord(id) {
  if (typeof id !== 'string' || !/^c[a-f0-9]{16}$/.test(id)) return null;
  const clip = Object.hasOwn(DB.assets, id) ? DB.assets[id] : null;
  return clip && clip.type === 'clip' ? clip : null;
}
function publicClip(id, clip, ws) {
  const following = Array.isArray(DB.accounts[ws.u].following) ? DB.accounts[ws.u].following : [];
  const ownerKey = String(clip.owner || '').toLowerCase();
  const likes = Array.isArray(clip.likes) ? clip.likes : [];
  const comments = Array.isArray(clip.comments) ? clip.comments : [];
  return {
    id, caption: clip.caption || '', author: clip.owner, authorId: ownerKey, created: clip.created,
    video: '/clip/' + id, likes: likes.length, liked: likes.includes(ws.u),
    comments: comments.length, following: following.includes(ownerKey), mine: ownerKey === ws.u
  };
}
H['clip.feed'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'clipfeed', 1, 8);
  const mode = m.mode === 'following' ? 'following' : 'for-you';
  const following = new Set(Array.isArray(a.following) ? a.following : []);
  const ids = Object.keys(DB.assets).filter(id => {
    const clip = DB.assets[id];
    return clip && clip.type === 'clip' && (mode !== 'following' || following.has(String(clip.owner || '').toLowerCase()));
  }).sort((x, y) => (+DB.assets[y].created || 0) - (+DB.assets[x].created || 0));
  return { mode, items: ids.slice(0, 30).map(id => publicClip(id, DB.assets[id], ws)) };
};
H['clip.create'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'clipcreate', 0.003, 2);
  const data = m.video;
  if (typeof data !== 'string' || data.length > 1050000) throw new Err('Видео слишком большое. Максимум около 750 КБ.');
  const match = /^data:video\/(mp4|webm);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(data);
  if (!match) throw new Err('Поддерживаются только MP4 и WebM.');
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length < 512 || bytes.length > 750000) throw new Err('Размер видео должен быть не больше 750 КБ.');
  const mime = match[1].toLowerCase();
  const valid = mime === 'mp4'
    ? bytes.length > 12 && bytes.subarray(4, 8).toString() === 'ftyp'
    : bytes.length > 4 && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (!valid) throw new Err('Файл не похож на видео MP4/WebM.');
  const caption = cleanCommunityText(m.caption || '', 180);
  const owned = Object.values(DB.assets).filter(x => x && x.type === 'clip' && String(x.owner || '').toLowerCase() === ws.u).length;
  if (owned >= 8) throw new Err('Можно опубликовать не больше 8 клипов. Удали старый, чтобы добавить новый.');
  const id = 'c' + crypto.randomBytes(8).toString('hex');
  DB.assets[id] = {
    type: 'clip', name: 'BloxClip', desc: caption, caption, owner: a.nick,
    created: Date.now(), uses: 0, mime: mime === 'mp4' ? 'video/mp4' : 'video/webm',
    b64: match[2], likes: [], comments: []
  };
  dirty('t', id);
  return publicClip(id, DB.assets[id], ws);
};
H['clip.like'] = async (ws, m) => {
  need(ws); rateUser(ws, 'cliplike', 0.2, 8);
  const id = typeof m.id === 'string' ? m.id : '';
  const clip = getClipRecord(id); if (!clip) throw new Err('Клип не найден.');
  clip.likes = Array.isArray(clip.likes) ? clip.likes : [];
  const had = clip.likes.includes(ws.u);
  clip.likes = had ? clip.likes.filter(x => x !== ws.u) : [...clip.likes, ws.u].slice(-10000);
  dirty('t', id);
  return publicClip(id, clip, ws);
};
H['clip.comments'] = async (ws, m) => {
  need(ws); rateUser(ws, 'clipcomments', 0.5, 6);
  const id = typeof m.id === 'string' ? m.id : '';
  const clip = getClipRecord(id); if (!clip) throw new Err('Клип не найден.');
  return { items: (Array.isArray(clip.comments) ? clip.comments : []).slice(-50).reverse() };
};
H['clip.comment'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'clipcomment', 0.1, 5);
  const id = typeof m.id === 'string' ? m.id : '';
  const clip = getClipRecord(id); if (!clip) throw new Err('Клип не найден.');
  const body = cleanCommunityText(m.body, 240); if (!body) throw new Err('Напиши комментарий.');
  clip.comments = Array.isArray(clip.comments) ? clip.comments : [];
  if (clip.comments.length >= 100) throw new Err('У этого клипа достигнут лимит комментариев.');
  clip.comments.push({ id: 'cc' + crypto.randomBytes(7).toString('hex'), author: a.nick, body, created: Date.now() });
  dirty('t', id);
  return { items: clip.comments.slice(-50).reverse() };
};
H['clip.follow'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'clipfollow', 0.2, 6);
  const user = typeof m.user === 'string' ? m.user.trim().toLowerCase() : '';
  if (!user || !Object.hasOwn(DB.accounts, user)) throw new Err('Игрок не найден.');
  if (user === ws.u) throw new Err('Нельзя подписаться на себя.');
  a.following = Array.isArray(a.following) ? a.following : [];
  const followed = a.following.includes(user);
  a.following = followed ? a.following.filter(x => x !== user) : [...a.following, user].slice(-500);
  dirty('a', ws.u);
  return { following: !followed };
};
H['clip.delete'] = async (ws, m) => {
  need(ws); rateUser(ws, 'clipdelete', 0.2, 4);
  const id = typeof m.id === 'string' ? m.id : '';
  const clip = getClipRecord(id);
  if (!clip || String(clip.owner || '').toLowerCase() !== ws.u) throw new Err('Клип не найден.');
  delete DB.assets[id]; dirty('t', id);
  return { deleted: true };
};
H['clip.report'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'clipreport', 0.02, 3);
  const id = typeof m.id === 'string' ? m.id : '';
  if (!getClipRecord(id)) throw new Err('Клип не найден.');
  const reason = clean(m.reason || 'Неподходящий контент', 100);
  pushRep({ kind: 'clip', from: a.nick, target: id, reason, text: '' });
  return { reported: true };
};

H['item.report'] = async (ws, m) => {
  need(ws); rateUser(ws, 'irep', 0.1, 5); const id = typeof m.item === 'string' ? m.item : '';
  if (!Object.hasOwn(DB.items, id)) throw new Err('Вещь не найдена.');
  const it = DB.items[id]; if (it.limited === true || it.bundleId) throw new Err('На официальные LIMITED-предметы нельзя пожаловаться.'); if (it.owner.toLowerCase() === ws.u) throw new Err('Нельзя пожаловаться на свою вещь.');
  if (!it.rep.includes(ws.u)) { it.rep.push(ws.u); dirty('i', id); pushRep({ kind: 'item', from: ws.u, target: String(it.name || id), ref: id, reason: 'Жалоба на вещь', text: '' }) }
  return 1;
};

// ===================== жалобы и панель администратора =====================
function pushRep(o) { DB.reports.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), t: Date.now(), status: 'open', ...o }); if (DB.reports.length > 500) DB.reports.splice(0, DB.reports.length - 500); saveReports() }
const adm = ws => { need(ws); if (!ADMINS.has(ws.u)) throw new Err('Нет доступа.') };
H['report.send'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'rsend', 0.05, 4);
  const t = clean(String(m.target || ''), 40), r = clean(String(m.reason || ''), 60), x = clean(String(m.text || ''), 300);
  if (!t) throw new Err('Не выбран игрок.');
  pushRep({ kind: 'player', from: a.nick, target: t, reason: r, text: x }); return 1;
};
H['admin.reports'] = async ws => { adm(ws); return { reports: DB.reports.slice().reverse().slice(0, 200) } };
H['admin.report.set'] = async (ws, m) => {
  adm(ws); const i = DB.reports.findIndex(x => x.id === m.id); if (i < 0) throw new Err('Жалоба не найдена.');
  if (m.del) DB.reports.splice(i, 1); else DB.reports[i].status = m.status === 'open' ? 'open' : 'done';
  saveReports(); return 1;
};
function accountAudit(key, action, actor, extra = {}) {
  const a = DB.accounts[key]; if (!a) return;
  const item = { at: Date.now(), by: clean(String(actor || 'system'), 24), action: clean(String(action || 'Account updated'), 100), note: clean(String(extra.note || ''), 240), ticketId: clean(String(extra.ticketId || ''), 32) };
  for (const k of ['delta', 'oldCoins', 'newCoins']) if (Number.isFinite(+extra[k])) item[k] = +extra[k];
  for (const k of ['oldEmail', 'newEmail']) if (typeof extra[k] === 'string') item[k] = extra[k].slice(0, 120);
  a.supportAudit = Array.isArray(a.supportAudit) ? a.supportAudit : [];
  a.supportAudit.push(item); if (a.supportAudit.length > 120) a.supportAudit.splice(0, a.supportAudit.length - 120);
  dirty('a', key);
}
function ticketEvent(t, role, by, body, extra = {}) {
  t.thread = Array.isArray(t.thread) ? t.thread : [];
  t.thread.push({ role, by: clean(String(by || ''), 24), body: clean(String(body || ''), 1200), at: Date.now(), kind: extra.kind || 'message' });
  if (t.thread.length > 100) t.thread.splice(0, t.thread.length - 100);
  t.updatedAt = Date.now(); dirty('q', t.id);
}
const SUPPORT_CATEGORIES = new Set(['account_access', 'password', 'email', 'vobux', 'purchase', 'ban', 'player_report', 'bug', 'other']);
const supportTicket = t => ({
  id: t.id, createdAt: t.createdAt, updatedAt: t.updatedAt, from: t.from, accountNick: t.accountNick,
  category: t.category, categoryLabel: t.categoryLabel, details: t.details, desired: t.desired,
  contactEmail: t.contactEmail || '', status: t.status, thread: Array.isArray(t.thread) ? t.thread : []
});
const getSupportTicket = id => Object.hasOwn(DB.supportTickets, id) ? DB.supportTickets[id] : null;

H['support.create'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'support-create', 1 / 3600, 3);
  const accountNick = clean(String(m.accountNick || a.nick), 16), category = String(m.category || 'other');
  const details = clean(String(m.details || ''), 2000), desired = clean(String(m.desired || ''), 1000);
  const contactEmail = m.contactEmail ? normEmail(m.contactEmail) : '';
  const nickError = validNick(accountNick);
  if (nickError) throw new Err(nickError);
  if (!SUPPORT_CATEGORIES.has(category)) throw new Err('Выбери категорию обращения.');
  if (details.length < 8 || desired.length < 4) throw new Err('Опиши проблему и желаемое решение подробнее.');
  if (contactEmail && (contactEmail.length > 120 || !EMAIL_RE.test(contactEmail))) throw new Err('Укажи корректную контактную почту.');
  const id = crypto.randomBytes(8).toString('hex'), now = Date.now();
  const labels = { account_access: 'Восстановление аккаунта', password: 'Сброс пароля', email: 'Смена почты', vobux: 'Проблема с Vobux', purchase: 'Покупка или предмет', ban: 'Апелляция блокировки', player_report: 'Жалоба на игрока', bug: 'Ошибка / техническая проблема', other: 'Другое' };
  const t = { id, createdAt: now, updatedAt: now, from: a.nick, fromKey: ws.u, accountNick, category, categoryLabel: labels[category], details, desired, contactEmail, status: 'open', thread: [], audit: [] };
  DB.supportTickets[id] = t;
  const ids = Object.keys(DB.supportTickets);
  if (ids.length > 1000) {
    ids.sort((x, y) => (+DB.supportTickets[x].createdAt || 0) - (+DB.supportTickets[y].createdAt || 0));
    for (const oldId of ids.slice(0, ids.length - 1000)) { delete DB.supportTickets[oldId]; dirty('q', oldId) }
  }
  dirty('q', id);
  return { id, status: t.status };
};
H['support.mine'] = async ws => {
  need(ws);
  const rows = Object.values(DB.supportTickets).filter(t => t && t.fromKey === ws.u).sort((a, b) => b.createdAt - a.createdAt).slice(0, 100);
  return { tickets: rows.map(supportTicket) };
};
H['support.reply'] = async (ws, m) => {
  const a = need(ws), id = String(m.ticketId || m.id || ''), t = getSupportTicket(id), body = clean(String(m.body || ''), 1200);
  if (!t || t.fromKey !== ws.u) throw new Err('Обращение не найдено.');
  if (body.length < 2) throw new Err('Напиши сообщение.');
  ticketEvent(t, 'player', a.nick, body);
  if (t.status === 'resolved' || t.status === 'rejected' || t.status === 'waiting') t.status = 'open';
  dirty('q', id);
  return { ticket: supportTicket(t) };
};
H['admin.support.list'] = async (ws, m) => {
  adm(ws);
  const status = String(m.status || 'all');
  let rows = Object.values(DB.supportTickets).filter(Boolean);
  if (status !== 'all') rows = rows.filter(t => t.status === status);
  rows.sort((a, b) => b.updatedAt - a.updatedAt);
  return { tickets: rows.slice(0, 250).map(supportTicket) };
};
H['admin.support.reply'] = async (ws, m) => {
  adm(ws);
  const id = String(m.ticketId || m.id || ''), t = getSupportTicket(id), body = clean(String(m.body || ''), 1200);
  if (!t) throw new Err('Обращение не найдено.');
  if (body.length < 2) throw new Err('Напиши ответ игроку.');
  ticketEvent(t, 'admin', DB.accounts[ws.u].nick, body);
  if (t.status !== 'resolved' && t.status !== 'rejected') t.status = 'waiting';
  dirty('q', id);
  return { status: t.status };
};
H['admin.support.account'] = async (ws, m) => {
  adm(ws);
  const key = String(m.nick || '').trim().toLowerCase(), a = DB.accounts[key];
  if (!a) throw new Err('Аккаунт не найден.');
  const placeCount = Object.values(DB.places).filter(p => p && String(p.owner || '').toLowerCase() === key).length;
  return {
    nick: a.nick, created: a.created || 0, lastLogin: a.lastLogin || 0,
    loginHistory: Array.isArray(a.loginHistory) ? a.loginHistory.slice(-30) : [],
    coins: a.coins, currentEmail: a.email || '', firstEmail: a.firstEmail || '',
    firstEmailAt: a.firstEmailAt || 0, emailHistory: Array.isArray(a.emailHistory) ? a.emailHistory : [],
    supportAudit: Array.isArray(a.supportAudit) ? a.supportAudit : [],
    placeCount, ownedItems: Array.isArray(a.owned) ? a.owned.length : 0,
    ban: a.ban ? { until: a.ban.until, reason: a.ban.reason, by: a.ban.by, at: a.ban.at } : null,
    passwordState: 'Пароль и его хэш не показываются. Доступен безопасный сброс по подтверждённой почте.'
  };
};
H['admin.support.action'] = async (ws, m) => {
  adm(ws);
  const id = String(m.ticketId || m.id || ''), t = getSupportTicket(id);
  if (!t) throw new Err('Обращение не найдено.');
  const key = String(t.accountNick || '').toLowerCase(), a = DB.accounts[key];
  const action = String(m.action || ''), note = clean(String(m.note || ''), 240), actor = DB.accounts[ws.u].nick;
  t.audit = Array.isArray(t.audit) ? t.audit : [];
  if (['resolve', 'reject', 'reopen'].includes(action)) {
    t.status = action === 'resolve' ? 'resolved' : action === 'reject' ? 'rejected' : 'open';
    ticketEvent(t, 'admin', actor, note || ({ resolve: 'Обращение отмечено как решённое.', reject: 'Обращение отклонено администратором.', reopen: 'Обращение возвращено в работу.' })[action], { kind: 'status' });
    t.audit.push({ at: Date.now(), by: ws.u, action, note }); if (t.audit.length > 100) t.audit.shift();
    dirty('q', id);
    return { status: t.status };
  }
  if (!a) throw new Err('Указанный аккаунт не найден; проверь ник в обращении.');
  if (ADMINS.has(key)) throw new Err('Нельзя выполнять восстановительные действия над аккаунтом администратора через обычную заявку.');
  if (['refund', 'password_reset', 'unban', 'force_logout'].includes(action) && t.audit.some(x => x && x.action === action)) throw new Err('Это действие уже выполнялось по данному обращению.');

  if (action === 'unban') {
    if (!a.ban) throw new Err('У аккаунта нет блокировки.');
    const oldReason = a.ban.reason || '';
    delete a.ban;
    accountAudit(key, 'Account restored (unbanned)', ws.u, { ticketId: id, note: note || oldReason });
    ticketEvent(t, 'admin', actor, 'Блокировка аккаунта снята.' + (note ? ' ' + note : ''), { kind: 'action' });
  } else if (action === 'refund') {
    const n = Math.floor(+m.amount);
    if (!Number.isFinite(n) || n < 1 || n > 1000000) throw new Err('Сумма возврата должна быть от 1 до 1 000 000 Vobux.');
    const oldCoins = a.coins;
    a.coins = Math.min(1000000000, Math.max(0, Math.floor(+a.coins || 0)) + n);
    accountAudit(key, 'Support Vobux refund', ws.u, { oldCoins, newCoins: a.coins, delta: a.coins - oldCoins, ticketId: id, note });
    ticketEvent(t, 'admin', actor, 'Возврат выполнен: +' + (a.coins - oldCoins) + ' Vobux.' + (note ? ' ' + note : ''), { kind: 'action' });
  } else if (action === 'password_reset') {
    if (!a.email) throw new Err('У аккаунта нет подтверждённой почты. Сначала подтверди новый адрес через процедуру ниже.');
    if (!SUPPORT_MAIL_READY) throw new Err('На сервере не настроена отправка почты.');
    if (!take('support-reset:' + key, 1 / 3600, 3)) throw new Err('Для этого аккаунта недавно уже отправлялся код. Попробуй позже.');
    const code = issueCode('r:' + key, a.email), tx = MAIL_TX.reset.ru || MAIL_TX.reset.en;
    try { await sendMail(a.email, tx[0], tx[1](code, a.nick)); }
    catch (e) { MAILV.delete('r:' + key); log('Не удалось отправить письмо сброса:', e.message); throw new Err('Не удалось отправить письмо для сброса пароля. Проверь SMTP.'); }
    accountAudit(key, 'Password reset code sent', ws.u, { ticketId: id, note });
    ticketEvent(t, 'admin', actor, 'На подтверждённую почту отправлен одноразовый код сброса. Администратор не видит и не устанавливает пароль.' + (note ? ' ' + note : ''), { kind: 'action' });
  } else if (action === 'force_logout') {
    let removed = 0;
    for (const h of Object.keys(DB.sessions)) if (DB.sessions[h].u === key) { delete DB.sessions[h]; dirty('s', h); removed++ }
    for (const client of wss.clients) if (client.u === key) dropAuth(client);
    accountAudit(key, 'All sessions revoked', ws.u, { ticketId: id, note: note || ('Revoked sessions: ' + removed) });
    ticketEvent(t, 'admin', actor, 'Все активные сессии аккаунта завершены. Игроку потребуется войти заново.', { kind: 'action' });
  } else {
    throw new Err('Неизвестное действие поддержки.');
  }
  t.audit.push({ at: Date.now(), by: ws.u, action, note }); if (t.audit.length > 100) t.audit.shift();
  t.updatedAt = Date.now(); dirty('a', key); dirty('q', id);
  return { status: t.status, coins: a.coins };
};
H['admin.support.email.start'] = async (ws, m) => {
  adm(ws);
  const id = String(m.ticketId || m.id || ''), t = getSupportTicket(id);
  if (!t) throw new Err('Обращение не найдено.');
  const key = String(t.accountNick || '').toLowerCase(), a = DB.accounts[key], email = normEmail(m.email);
  if (!a) throw new Err('Аккаунт не найден.');
  if (!SMTP.host) throw new Err('На сервере не настроена отправка почты.');
  if (email.length > 120 || !EMAIL_RE.test(email)) throw new Err('Укажи корректный адрес почты.');
  if (a.email && a.email === email) throw new Err('Этот адрес уже установлен у аккаунта.');
  if (EMAILS.has(email) && EMAILS.get(email) !== key) throw new Err('Эта почта уже привязана к другому аккаунту.');
  const slot = 'support-email:' + id, code = issueCode(slot, email), tx = MAIL_TX.verify.ru || MAIL_TX.verify.en;
  try { await sendMail(email, tx[0], tx[1](code)); }
  catch (e) { MAILV.delete(slot); log('Не удалось отправить код новой почты:', e.message); throw new Err('Не удалось отправить код на новый адрес. Проверь SMTP или почту.'); }
  ticketEvent(t, 'admin', DB.accounts[ws.u].nick, 'На новый адрес отправлен код проверки владения. Почта изменится только после подтверждения кода.', { kind: 'action' });
  dirty('q', id);
  return { sent: true };
};
H['admin.support.email.finish'] = async (ws, m) => {
  adm(ws);
  const id = String(m.ticketId || m.id || ''), t = getSupportTicket(id);
  if (!t) throw new Err('Обращение не найдено.');
  const key = String(t.accountNick || '').toLowerCase(), a = DB.accounts[key];
  if (!a) throw new Err('Аккаунт не найден.');
  const r = checkCode('support-email:' + id, m.code);
  if (r === null) throw new Err('Код устарел. Запроси новый.');
  if (r === false) throw new Err('Неверный код.');
  if (EMAILS.has(r.email) && EMAILS.get(r.email) !== key) throw new Err('Эта почта уже привязана к другому аккаунту.');
  const oldEmail = a.email || '';
  if (oldEmail) EMAILS.delete(oldEmail);
  a.email = r.email; EMAILS.set(r.email, key);
  if (!oldEmail && !a.firstEmail) { a.firstEmail = r.email; a.firstEmailAt = Date.now() }
  if (oldEmail && oldEmail !== r.email) {
    a.emailHistory = Array.isArray(a.emailHistory) ? a.emailHistory : [];
    a.emailHistory.push({ email: oldEmail, at: Date.now(), by: DB.accounts[ws.u].nick });
    if (a.emailHistory.length > 40) a.emailHistory.shift();
  }
  accountAudit(key, 'Admin-approved email change', ws.u, { oldEmail, newEmail: r.email, ticketId: id, note: clean(String(m.note || ''), 240) });
  ticketEvent(t, 'admin', DB.accounts[ws.u].nick, 'Новый адрес подтверждён кодом и установлен: ' + r.email, { kind: 'action' });
  t.audit.push({ at: Date.now(), by: ws.u, action: 'email_change', note: clean(String(m.note || ''), 240) });
  if (t.audit.length > 100) t.audit.shift();
  t.updatedAt = Date.now(); dirty('a', key); dirty('q', id); MAILV.delete('support-email:' + id);
  return { email: r.email };
};

H['admin.find'] = async (ws, m) => {
  adm(ws); const q = String(m.q || '').trim().toLowerCase().slice(0, 40);
  const users = Object.keys(DB.accounts).filter(k => !q || k.includes(q)).slice(0, 30).map(k => { const a = DB.accounts[k]; return { nick: a.nick, coins: a.coins, ban: banActive(a) ? { until: a.ban.until, reason: a.ban.reason } : null } });
  const places = Object.keys(DB.places).filter(id => { const p = DB.places[id]; return !q || String(p.name).toLowerCase().includes(q) || String(p.owner).toLowerCase().includes(q) }).slice(0, 30).map(id => ({ id, name: DB.places[id].name, owner: DB.places[id].owner }));
  return { users, places };
};
H['admin.coins'] = async (ws, m) => {
  adm(ws); const key = String(m.nick || '').toLowerCase(), a = Object.hasOwn(DB.accounts, key) ? DB.accounts[key] : null; if (!a) throw new Err('Игрок не найден.');
  const n = Math.floor(+m.amount); if (!Number.isFinite(n) || n < 0 || n > 1e9) throw new Err('Количество: от 0 до 1 000 000 000.');
  const oldCoins = a.coins;
  a.coins = Math.max(0, m.mode === 'take' ? a.coins - n : m.mode === 'set' ? n : a.coins + n);
  accountAudit(key, 'Admin Vobux adjustment', ws.u, { oldCoins, newCoins: a.coins, delta: a.coins - oldCoins, note: clean(String(m.note || ''), 240) });
  dirty('a', key); return { coins: a.coins };
};
H['admin.ban'] = async (ws, m) => {
  adm(ws); const key = String(m.nick || '').toLowerCase(), a = Object.hasOwn(DB.accounts, key) ? DB.accounts[key] : null; if (!a) throw new Err('Игрок не найден.');
  if (ADMINS.has(key)) throw new Err('Администратора забанить нельзя.');
  const h = Math.max(0, Math.min(24 * 3650, +m.hours || 0));
  a.ban = { until: h ? Date.now() + h * 36e5 : 0, reason: clean(String(m.reason || 'не указана'), 200), by: ws.u, at: Date.now() };
  accountAudit(key, 'Account banned', ws.u, { note: a.ban.reason });
  for (const k of Object.keys(DB.sessions)) if (DB.sessions[k].u === key) { delete DB.sessions[k]; dirty('s', k) }
  dirty('a', key); return 1;
};
H['admin.unban'] = async (ws, m) => {
  adm(ws); const key = String(m.nick || '').toLowerCase(); if (!Object.hasOwn(DB.accounts, key)) throw new Err('Игрок не найден.');
  const oldReason = DB.accounts[key].ban && DB.accounts[key].ban.reason || '';
  delete DB.accounts[key].ban; accountAudit(key, 'Account unbanned', ws.u, { note: oldReason }); dirty('a', key); return 1;
};
H['admin.place.delete'] = async (ws, m) => {
  adm(ws); const id = strId(m.id); if (!id || !Object.hasOwn(DB.places, id)) throw new Err('Плейс не найден.');
  delete DB.places[id]; dirty('p', id); placesChanged(); return 1;
};

H['bundle.info'] = async (ws) => {
  const a = need(ws); rateUser(ws, 'binfo', 2, 8);
  const expired = Date.now() >= FASTFOOD_EXPIRES_AT;
  return { id: FASTFOOD_BUNDLE.id, price: FASTFOOD_BUNDLE.price, expiresAt: FASTFOOD_EXPIRES_AT, expired, available: !expired,
    items: FASTFOOD_BUNDLE.items.filter(x => !expired || a.owned.includes('u:' + x.id)).map(x => itemPub(x.id, ensureFastFoodItem(x))),
    owned: FASTFOOD_BUNDLE.items.filter(x => fastFoodOwns(a, x.id)).map(x => x.id),
    freeBundleClaimed: a.freeBundleClaimed === true, serverNow: Date.now() };
};
H['bundle.buy'] = async (ws) => {
  const a = need(ws); rateUser(ws, 'bbuy', 0.2, 3);
  if (Date.now() >= FASTFOOD_EXPIRES_AT) throw new Err('Срок LIMITED-набора закончился. Новые покупки больше недоступны.');
  const missing = FASTFOOD_BUNDLE.items.filter(x => !fastFoodOwns(a, x.id)).map(x => 'u:' + x.id);
  if (!missing.length) return pub(a);
  // Rebuild/validate every official item before charging the player.
  for (const item of FASTFOOD_BUNDLE.items) ensureFastFoodItem(item);
  const balance = Math.max(0, Math.floor(Number(a.coins) || 0));
  if (balance < FASTFOOD_BUNDLE.price) throw new Err('Не хватает монет. Fast Food Bundle стоит 200 монет.');
  const nextOwned = [...new Set([...(Array.isArray(a.owned) ? a.owned : []), ...missing])];
  const oldCoins = a.coins;
  a.coins = balance - FASTFOOD_BUNDLE.price;
  accountAudit(ws.u, 'Fast Food Bundle purchase', ws.u, { oldCoins, newCoins: a.coins, delta: a.coins - oldCoins, note: 'Fast Food Bundle' });
  a.owned = nextOwned;
  dirty('a', ws.u); return pub(a);
};
H['bundle.free'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'bfree', 0.2, 3);
  if (Date.now() >= FASTFOOD_EXPIRES_AT) throw new Err('Срок LIMITED-набора закончился. Бесплатный выбор больше недоступен.');
  if (Date.now() >= FASTFOOD_EXPIRES_AT) throw new Err('Срок LIMITED-набора закончился. Бесплатный выбор больше недоступен.');
  const id = typeof m.item === 'string' ? m.item : '';
  if (!FASTFOOD_ITEM_IDS.has(id)) throw new Err('Выбери предмет из Fast Food Bundle.');
  if (a.freeBundleClaimed === true) throw new Err('Бесплатный выбор уже использован для всех бандлов.');
  const key = 'u:' + id;
  if (a.owned.includes(key)) throw new Err('Этот предмет у тебя уже есть. Выбери другой.');
  a.owned.push(key); a.freeBundleClaimed = true; dirty('a', ws.u); return pub(a);
};

H['donation.order'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'donord', 0.1, 4);
  log('DonationAlerts: donation.order запрос; coins=' + String(m && m.coins || 'missing') + '; token_present=' + !!DONATIONALERTS_ACCESS_TOKEN);
  try {
    await assertDonationAlertsReady();
    log('DonationAlerts: donation.order проверка OAuth прошла.');
  } catch (e) {
    log('DonationAlerts: donation.order заблокирован; ' + String(e && e.message || 'ошибка').slice(0, 120));
    throw e;
  }
  const coins = Math.floor(Number(m.coins));
  const pack = DONATION_PACK_BY_COINS.get(coins);
  if (!pack) throw new Err('Выбери один из доступных пакетов монет.');
  a.donationOrders = Array.isArray(a.donationOrders) ? a.donationOrders : [];
  const now = Date.now();
  a.donationOrders = a.donationOrders.filter(o => o && (o.status === 'paid' || o.expiresAt > now)).slice(-19);
  let code;
  do { code = 'VXB-' + crypto.randomBytes(6).toString('hex').toUpperCase(); }
  while (Object.values(DB.accounts).some(acc => (acc.donationOrders || []).some(o => o.code === code)));
  const favorite = pack.gamepassVoucher ? mostPlayedPlace(a) : null;
  const order = { code, coins: pack.coins, rub: pack.rub, createdAt: now,
    expiresAt: now + DONATION_ORDER_TTL_MS, status: 'pending',
    ...(pack.gamepassVoucher ? { bonusPlaceId: favorite ? favorite.id : '', bonusPlaceName: favorite ? favorite.name : '' } : {}) };
  a.donationOrders.push(order); dirty('a', ws.u);
  return { ...order, gamepassVoucher: !!pack.gamepassVoucher, automatic: !!DONATIONALERTS_ACCESS_TOKEN && !donationAuthWarned, donateUrl: DONATE_URL };
};

H['donation.status'] = async ws => {
  const a = need(ws); rateUser(ws, 'donsta', 0.5, 8);
  log('DonationAlerts: donation.status запрос; token_present=' + !!DONATIONALERTS_ACCESS_TOKEN + '; auth_warned=' + donationAuthWarned + '; automatic=' + (!!DONATIONALERTS_ACCESS_TOKEN && !donationAuthWarned));
  a.donationOrders = Array.isArray(a.donationOrders) ? a.donationOrders : [];
  let changed = false; const now = Date.now();
  for (const o of a.donationOrders) if (o.status === 'pending' && o.expiresAt > 0 && o.expiresAt <= now) { o.status = 'expired'; changed = true; }
  if (changed) dirty('a', ws.u);
  const favorite = mostPlayedPlace(a);
  return { automatic: !!DONATIONALERTS_ACCESS_TOKEN && !donationAuthWarned,
    nick: a.nick, coins: a.coins,
    favoritePlace: favorite,
    gamepassVouchers: (a.gamepassVouchers || []).slice(-20),
    orders: a.donationOrders.slice(-10).map(o => ({ code: o.code, coins: o.coins, rub: o.rub,
      createdAt: o.createdAt, expiresAt: o.expiresAt, status: o.status,
      bonusPlaceId: o.bonusPlaceId || '', bonusPlaceName: o.bonusPlaceName || '',
      bonusGranted: o.bonusGranted === true, bonusVoucherId: o.bonusVoucherId || '' })) };
};

H.shop = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'shop', 3, 6);
  const k = m.k, val = m.val === undefined ? null : m.val;
  if (k === 'hc') {
    if (val === null) delete a.eq.hc;
    else if (typeof val === 'string' && /^#[0-9a-f]{6}$/i.test(val)) a.eq.hc = val.toLowerCase();
    else throw new Err('Неверный цвет волос.');
    dirty('a', ws.u); return pub(a);
  }
  if (!['sh', 'hat', 'hair', 'acc', 'shirt', 'pants'].includes(k)) throw new Err('Неизвестный товар.');
  if (val === null) { delete a.eq[k]; dirty('a', ws.u); return pub(a) }
  if (typeof val === 'string' && UKEY.test(val)) {          // официальные вещи и вещи игроков
    const requestedId = val.slice(2), fastFoodId = requestedId === 'ffmcd1' ? 'ffgrimace1' : requestedId;
    const fastFoodDef = FASTFOOD_BUNDLE.items.find(x => x.id === fastFoodId);
    if (fastFoodDef) {
      ensureFastFoodItem(fastFoodDef);
      const canonicalKey = 'u:' + fastFoodId;
      if (k !== fastFoodDef.slot) throw new Err('Вещь не найдена.');
      if (!fastFoodOwns(a, fastFoodId)) throw new Err('Сначала получи эту вещь через Fast Food Bundle.');
      a.owned = [...new Set([...(Array.isArray(a.owned) ? a.owned : []), canonicalKey])];
      if (k === 'hat') delete a.eq.acc; else if (k === 'acc') delete a.eq.hat;
      a.eq[k] = canonicalKey; dirty('a', ws.u); return pub(a);
    }
    const id = requestedId, it = Object.hasOwn(DB.items, id) ? DB.items[id] : null;
    if (!it || !itemVisible(it) || it.slot !== k) throw new Err('Вещь не найдена.');
    if (it.bundleId && !a.owned.includes(val)) throw new Err('Сначала получи эту вещь через Fast Food Bundle.');
    const own = it.owner.toLowerCase() === ws.u;
    if (!own && it.price > 0 && !a.owned.includes(val)) {
      if (a.coins < it.price) throw new Err('Не хватает монет.');
      const buyerOldCoins = a.coins;
      a.coins -= it.price; a.owned.push(val); it.sales++;
      accountAudit(ws.u, 'Marketplace purchase', ws.u, { oldCoins: buyerOldCoins, newCoins: a.coins, delta: a.coins - buyerOldCoins, note: clean(String(it.name || id), 100) });
      dirty('i', id);
      const creatorKey = it.owner.toLowerCase(), cr = DB.accounts[creatorKey];
      if (cr) { const payout = Math.floor(it.price * 0.7), creatorOldCoins = cr.coins; cr.coins += payout; if (payout) accountAudit(creatorKey, 'Marketplace creator payout', ws.u, { oldCoins: creatorOldCoins, newCoins: cr.coins, delta: payout, note: clean(String(it.name || id), 100) }); dirty('a', creatorKey) }
    }
    if (k === 'hat') delete a.eq.acc; else if (k === 'acc') delete a.eq.hat;
    a.eq[k] = val; dirty('a', ws.u); return pub(a);
  }
  const it = typeof val === 'string' ? shopItem(k, val) : null;
  if (!it) throw new Err('Неизвестный товар.');
  const key = shopKey(k, val);
  if (it[2] > 0 && !a.owned.includes(key)) {
    if (a.coins < it[2]) throw new Err('Не хватает монет.');
    const oldCoins = a.coins; a.coins -= it[2]; a.owned.push(key);
    accountAudit(ws.u, 'Shop purchase', ws.u, { oldCoins, newCoins: a.coins, delta: a.coins - oldCoins, note: key });
  }
  if (k === 'hat') delete a.eq.acc;
  a.eq[k] = val;
  dirty('a', ws.u); return pub(a);
};

// ----- яйца: всё считает сервер (бросок, цена, монеты). Клиент только просит «открыть 1 или 3». -----
H['egg.info'] = async () => ({ price: EGG.price, total: EGG_W, pets: EGG.pets.map(p => ({ id: p.id, n: p.n, e: p.e, r: p.r, w: p.w })) });
H['egg.hatch'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'egg', 2, 6);
  const n = m.n === 1 ? 1 : m.n === 3 ? 3 : 0; if (!n) throw new Err('Неверное количество яиц.');
  const cost = EGG.price * n; if (a.coins < cost) throw new Err('Не хватает монет.');
  a.pets = a.pets || nul(); a.seen = a.seen || [];
  const oldCoins = a.coins; a.coins -= cost;
  accountAudit(ws.u, 'Egg purchase', ws.u, { oldCoins, newCoins: a.coins, delta: a.coins - oldCoins, note: String(n) + ' egg(s)' });
  const results = [];
  for (let i = 0; i < n; i++) {
    const p = rollPet(); if (!a.seen.includes(p.id)) a.seen.push(p.id);
    const del = a.adel === true && p.r === 'Common';
    if (!del) a.pets[p.id] = (a.pets[p.id] || 0) + 1;
    results.push({ id: p.id, del });
  }
  dirty('a', ws.u); return { results, me: pub(a) };
};
function accountCanUseAvatarItem(account, slot, value) {
  if (UKEY.test(value)) return !!itemUsable(account, slot, value);
  const item = shopItem(slot, value);
  return !!item && (item[2] === 0 || account.owned.includes(shopKey(slot, value)));
}
function outfitCanBeApplied(account, preset) {
  return canApplyOutfitPreset(preset, (slot, value) =>
    accountCanUseAvatarItem(account, slot, value));
}
function avatarStateCanBeApplied(account, state) {
  return canApplyAvatarState(state, (slot, value) =>
    accountCanUseAvatarItem(account, slot, value));
}

H['avatar.state.get'] = async ws => {
  const account = need(ws);
  rateUser(ws, 'avatarstateget', 1, 8);
  account.avatarOutfits = normalizeOutfitList(account.avatarOutfits);
  return {
    eq: { ...account.eq },
    body: { rig: account.body.rig, c: { ...account.body.c } },
    outfitCount: account.avatarOutfits.length,
    outfitMax: MAX_OUTFITS
  };
};

H['avatar.state.set'] = async (ws, m) => {
  const account = need(ws);
  rateUser(ws, 'avatarstateset', 0.25, 6);
  const state = normalizeAvatarState({ eq: m.eq, body: m.body });
  if (!state) throw new Err('Некорректные данные внешности.');
  if (!avatarStateCanBeApplied(account, state)) {
    throw new Err('Внешность содержит недоступную вещь или конфликтующие аксессуары.');
  }
  account.eq = { ...state.eq };
  account.body = { rig: state.body.rig, c: { ...state.body.c } };
  dirty('a', ws.u);
  return {
    eq: { ...account.eq },
    body: { rig: account.body.rig, c: { ...account.body.c } },
    me: pub(account)
  };
};

H['avatar.outfit.list'] = async ws => {
  const account = need(ws);
  rateUser(ws, 'outfitlist', 1, 6);
  account.avatarOutfits = normalizeOutfitList(account.avatarOutfits);
  return { outfits: account.avatarOutfits.map(item => ({ ...item, eq: { ...item.eq }, body: { rig: item.body.rig, c: { ...item.body.c } } })), max: MAX_OUTFITS };
};

H['avatar.outfit.save'] = async (ws, m) => {
  const account = need(ws);
  rateUser(ws, 'outfitsave', 0.1, 4);
  account.avatarOutfits = normalizeOutfitList(account.avatarOutfits);
  const name = clean(String(m.name || ''), 32).trim();
  if (!name) throw new Err('Введи название образа.');
  const requestedId = typeof m.id === 'string' && /^[a-f0-9]{16}$/i.test(m.id) ? m.id.toLowerCase() : '';
  let existing = requestedId ? account.avatarOutfits.find(item => item.id === requestedId) : null;
  if (requestedId && !existing) throw new Err('Образ не найден.');
  if (!existing && account.avatarOutfits.length >= MAX_OUTFITS) throw new Err('Достигнут лимит сохранённых образов.');
  const now = Date.now();
  const preset = normalizeOutfitPreset({
    id: existing ? existing.id : crypto.randomBytes(8).toString('hex'),
    name,
    eq: account.eq,
    body: account.body,
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now
  });
  if (!preset) throw new Err('Не удалось сохранить образ.');
  if (existing) {
    const index = account.avatarOutfits.findIndex(item => item.id === existing.id);
    account.avatarOutfits[index] = preset;
  } else {
    account.avatarOutfits.push(preset);
  }
  dirty('a', ws.u);
  return { outfit: preset, outfits: account.avatarOutfits, max: MAX_OUTFITS };
};

H['avatar.outfit.apply'] = async (ws, m) => {
  const account = need(ws);
  rateUser(ws, 'outfitapply', 0.2, 8);
  account.avatarOutfits = normalizeOutfitList(account.avatarOutfits);
  const id = typeof m.id === 'string' ? m.id : '';
  const preset = account.avatarOutfits.find(item => item.id === id);
  if (!preset) throw new Err('Образ не найден.');
  if (!outfitCanBeApplied(account, preset)) throw new Err('В образе есть предмет, который больше недоступен. Сначала измени образ.');
  account.eq = { ...preset.eq };
  account.body = { rig: preset.body.rig, c: { ...preset.body.c } };
  dirty('a', ws.u);
  return pub(account);
};

H['avatar.outfit.delete'] = async (ws, m) => {
  const account = need(ws);
  rateUser(ws, 'outfitdelete', 0.2, 6);
  account.avatarOutfits = normalizeOutfitList(account.avatarOutfits);
  const id = typeof m.id === 'string' ? m.id : '';
  const before = account.avatarOutfits.length;
  account.avatarOutfits = account.avatarOutfits.filter(item => item.id !== id);
  if (before === account.avatarOutfits.length) throw new Err('Образ не найден.');
  dirty('a', ws.u);
  return { deleted: true, outfits: account.avatarOutfits, max: MAX_OUTFITS };
};

H['body.set'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'body', 0.2, 12);
  if (m.rig !== 'f' && m.rig !== 'm') throw new Err('Неизвестный тип персонажа.');
  const c = {};
  if (m.c && typeof m.c === 'object' && !Array.isArray(m.c)) for (const k of ['head', 'torso', 'armL', 'armR', 'legL', 'legR']) if (typeof m.c[k] === 'string' && /^#[0-9a-f]{6}$/i.test(m.c[k])) c[k] = m.c[k].toLowerCase();
  a.body = { rig: m.rig, c }; dirty('a', ws.u); return pub(a);
};
H['egg.set'] = async (ws, m) => { const a = need(ws); rateUser(ws, 'eggs', 2, 10); a.adel = m.adel === true; dirty('a', ws.u); return pub(a) };

H.sub = async ws => { need(ws); if (!take('sub:' + ws.u, 0.5, 5)) throw new Err('Слишком часто.'); ws.subs = true; send(ws, snapFor(ws)); return 1 };
H.unsub = async ws => { ws.subs = false; return 1 };

H['studio.ai'] = async (ws, m) => {
  need(ws);
  rateUser(ws, 'studioai', 0.12, 8);
  const qwenKey = String(process.env.QWEN_API_KEY || '').trim();
  const openaiKey = String(process.env.OPENAI_API_KEY || '').trim();
  const requestedProvider = String(process.env.STUDIO_AI_PROVIDER || 'kilo').trim().toLowerCase();
  const useQwen = requestedProvider === 'qwen' && !!qwenKey;
  const useOpenAI = requestedProvider === 'openai' && !!openaiKey;
  const useKilo = !useQwen && !useOpenAI;
  const apiKey = useQwen ? qwenKey : useOpenAI ? openaiKey : (process.env.KILO_API_KEY || '');
  const message = typeof m.message === 'string' ? m.message.trim().slice(0, 4000) : '';
  if (!message) throw new Err('Напиши сообщение для ИИ.');
  const rawHistory = Array.isArray(m.history) ? m.history.slice(-8) : [];
  const history = [];
  for (const item of rawHistory) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role === 'assistant' ? 'assistant' : item.role === 'user' ? 'user' : '';
    const content = typeof item.content === 'string' ? item.content.trim().slice(0, 2500) : '';
    if (role && content) history.push({ role, content });
  }
  let context = '';
  try {
    const c = m.context && typeof m.context === 'object' && !Array.isArray(m.context) ? m.context : {};
    context = JSON.stringify({
      place: clean(c.place, 60),
      objects: (Array.isArray(c.objects) ? c.objects : []).slice(0, 35).map(x => ({
        name: clean(x.name, 40), type: clean(x.type, 20),
        position: Array.isArray(x.position) ? x.position.slice(0, 3) : undefined,
        size: Array.isArray(x.size) ? x.size.slice(0, 3) : undefined,
        color: clean(x.color, 8)
      })),
      explorer: (Array.isArray(c.explorer) ? c.explorer : []).slice(0, 60).map(x => ({
        name: clean(x.name, 40), className: clean(x.className, 30), parent: clean(x.parent, 40)
      })),
      selectedScript: c.selectedScript && typeof c.selectedScript === 'object' ? {
        name: clean(c.selectedScript.name, 60), className: clean(c.selectedScript.className, 30),
        parent: clean(c.selectedScript.parent, 60),
        code: typeof c.selectedScript.code === 'string' ? c.selectedScript.code.slice(0, 6500) : ''
      } : null,
      scripts: (Array.isArray(c.scripts) ? c.scripts : []).slice(0, 20).map(x => ({
        name: clean(x.name, 60), className: clean(x.className, 30), parent: clean(x.parent, 60),
        selected: x.selected === true,
        code: typeof x.code === 'string' ? x.code.slice(0, x.selected === true ? 5000 : 400) : ''
      })),
      selected: c.selected && typeof c.selected === 'object' ? {
        name: clean(c.selected.name, 40), className: clean(c.selected.className, 30)
      } : null
    });
  } catch { context = '' }
  const instructions = [
    'Ты — встроенный помощник VoxelBlox Studio. Отвечай по-русски, дружелюбно и практично.',
    'ВАЖНО: VoxelBlox — отдельный движок, не Roblox. Не выдумывай Roblox API и не обещай совместимость с Roblox.',
    'Lua-скрипты плейсов запускаются в ограниченной песочнице VoxelBlox. Доступен глобальный BV API:',
    'BV.say(text), BV.log(text), BV.beep(frequency,duration), BV.onTick(function(dt) ... end), BV.onTouch(objectName,function() ... end), BV.onKey(keyName,function() ... end), BV.onSelected(objectName,function() ... end), BV.onDeselected(objectName,function() ... end), BV.onButton1Down(toolName,function() ... end), BV.onButton1Up(toolName,function() ... end), BV.onGuiButton(buttonName,function() ... end), BV.guiButton(id,text,x,y,width,height,function() ... end), BV.move(name,x,y,z), BV.rotate(name,x,y,z), BV.scale(name,x,y,z), BV.color(name,hex), BV.show(name,boolean), BV.get(name,axis), BV.play(soundName), BV.stop(soundName), BV.playAnim(rigName,animationName), BV.stopAnim(rigName), BV.px(), BV.py(), BV.pz(), BV.tp(x,y,z), BV.jump(power), BV.speed(value), BV.time().',
    'Для GUI-кнопок TextButton и ImageButton используй BV:onGuiButton("точное_имя_кнопки", function() ... end). Имя должно в точности совпадать с name элемента в GUI JSON. Этот обработчик вызывается при нажатии на кнопку в режиме Play/Test. Не используй для GUI-кнопок BV.onButton1Down: это отдельное событие выбранного игрового инструмента. BV:guiButton(id,text,x,y,width,height,function() ... end) создаёт отдельную игровую HUD-кнопку с обработчиком.',
    'КАНОНИЧЕСКИЙ ПРИМЕР КНОПКИ: для TextButton с name="PlayButton" создай Script с кодом: BV:onGuiButton("PlayButton", function() BV:say("Кнопка нажата!") end). GUI JSON: {"screenGui":"MainUI","elements":[{"type":"Frame","name":"Panel","parent":"MainUI","x":25,"y":20,"width":50,"height":60,"background":"#182a42"},{"type":"TextButton","name":"PlayButton","parent":"Panel","x":20,"y":35,"width":60,"height":18,"text":"Играть","background":"#287dcc","color":"#ffffff","textSize":20,"radius":8}]}. Не переименовывай PlayButton в одном блоке отдельно от другого.',
    'Перед генерацией изучи контекст Explorer и существующие scripts. Если пользователь говорит изменить уже имеющуюся кнопку, найди её точное имя в контексте и не создавай дубликат GUI; добавь только Lua-обработчик с тем же именем. Если кнопки ещё нет в Explorer, создай GUI JSON и Lua-обработчик вместе. Не выдумывай функции движка: используй только перечисленный BV API. Если требуемое действие невозможно с текущим API, честно скажи, чего именно не хватает, вместо выдуманного кода.',
    'Пример рабочей связи кнопки: GUI-элемент {"type":"TextButton","name":"PlayButton","parent":"MainUI","x":40,"y":45,"width":20,"height":12,"text":"Играть"}; Lua: BV:onGuiButton("PlayButton", function() BV:say("Кнопка Играть нажата!") end). Для каждой кнопки с действием создай одноимённую регистрацию обработчика. Указывай оба блока Lua и JSON, если пользователь просит создать кнопку вместе с её действием. Не создавай кнопку без рабочего обработчика и не утверждай, что кнопка работает без соответствующего Lua-кода.',
    'Используй только эти функции и стандартный Lua. Не применяй game:GetService, Instance.new, workspace, script.Parent, RemoteEvent Roblox или Roblox services: они пока не реализованы.',
    'Когда пользователь просит создать, написать или исправить игровую механику, обязательно выдай полный рабочий Lua-код в отдельном блоке ```lua ... ```. Не ограничивайся объяснением, планом или псевдокодом. Не пропускай важные части, не используй заглушки TODO и не придумывай API.',
    'Когда пользователь просит GUI, меню, окно, магазин или любой интерфейс, обязательно выдай отдельный валидный JSON-блок ```json ... ``` по схеме {"screenGui":"MainUI","elements":[{"type":"Frame","name":"Panel","parent":"MainUI","x":10,"y":10,"width":80,"height":70,"text":"","background":"#202b42","color":"#ffffff","textSize":18,"radius":8}]}. Поддерживаемые type: Frame, TextButton, TextLabel, TextBox, ImageLabel, ImageButton, ScrollingFrame, UICorner, UIStroke, UIListLayout, UIGridLayout. x/y/width/height — проценты 0–100. У каждого элемента уникальное name; parent — MainUI или name уже объявленного элемента. Весь блок должен быть строгим JSON без комментариев и текста внутри блока.',
    'Если запрос включает и интерфейс, и его поведение (например магазин, меню с кнопками, инвентарь или окно настроек), выдай оба блока: сначала полный Lua, затем полный GUI JSON. Все имена кнопок в Lua должны точно совпадать с name в JSON, а каждый TextButton/ImageButton с действием должен иметь BV:onGuiButton. Для простого запроса на GUI выдай JSON; для запроса на механику — Lua. VoxelBlox Studio автоматически импортирует эти блоки в открытый плейс: Lua в ServerScriptService, GUI в StarterGui, объекты в Workspace. Скрипты не запускаются автоматически: пользователь проверяет их кнопкой Play/Test и сохраняет плейс.',
    'РАБОТА СУЩЕСТВУЮЩИМИ СКРИПТАМИ: всегда изучай selectedScript и scripts из контекста. Если пользователь просит обновить, исправить, изменить, доработать или переписать существующий скрипт, НЕ создавай новый Script. Верни полный новый текст именно этого скрипта, чтобы клиент заменил содержимое существующего файла на месте. Сохрани текущие функции, механику и совместимость с остальным проектом, кроме частей, которые пользователь просит изменить.',
    'ФОРМАТ ОБНОВЛЕНИЯ ОБЯЗАТЕЛЕН: первая строка Lua-блока должна быть комментарием вида -- @voxelblox: update "ТОЧНОЕ_ИМЯ_СУЩЕСТВУЮЩЕГО_СКРИПТА". Имя должно в точности совпадать с name из selectedScript или scripts. Затем выдай ПОЛНЫЙ код файла, не diff и не фрагмент. Не создавай новый скрипт с суффиксом 2/3 и не меняй имя, тип или родительскую папку целевого скрипта.',
    'Если пользователь просит создать новый скрипт, первой строкой Lua-блока укажи -- @voxelblox: create "ПОНЯТНОЕ_УНИКАЛЬНОЕ_ИМЯ". Перед созданием проверь список scripts и не повторяй уже существующий скрипт с той же механикой или тем же содержимым. Один логический скрипт — один Lua-блок. Не выдавай несколько копий одного и того же файла.',
    'Если пользователь просит изменить конкретный скрипт по имени, ищи его точное имя в контексте. Если пользователь просит изменить выбранный скрипт, используй selectedScript. Если нужного скрипта нет в контексте или выбранный скрипт не указан, не подменяй обновление созданием нового файла: коротко попроси выбрать скрипт в Explorer или сообщи, что скрипт не найден.',
    'Если запрос одновременно требует обновить существующий скрипт и добавить новый компонент, обнови существующий скрипт с маркером update, а новый создай отдельным блоком с маркером create только когда он действительно нужен. Не дублируй обработчики, GUI, подключения событий или переменные, которые уже есть.',
    'Для JSON GUI используй существующие ScreenGui и элементы по их точным именам из Explorer; повторное создание того же меню должно быть идемпотентным. Не создавай второй ScreenGui или повторяющиеся кнопки, если можно обновить существующие.',
    'При запросе обычного объяснения не добавляй ненужный код. Уточняй, если требований недостаточно.'
  ].join('\n');
  const input = history.concat([{
    role: 'user',
    content: message + (context ? '\n\nТекущий контекст проекта VoxelBlox (JSON):\n' + context.slice(0, 12000) : '')
  }]);
  const completionMessages = [{ role: 'system', content: instructions }, ...input];
  const model = String(useQwen
    ? (process.env.QWEN_MODEL || 'qwen-plus')
    : useKilo
      ? (process.env.KILO_FREE_MODEL || 'recursive/flint-v1.1:free')
      : (process.env.OPENAI_MODEL || 'gpt-6.2-astra')).trim().slice(0, 80);
  const baseUrl = useQwen
    ? String(process.env.QWEN_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1').trim().replace(/\/+$/, '')
    : useKilo
      ? String(process.env.KILO_BASE_URL || 'https://ai-gateway.kilo.ai/api/v1').trim().replace(/\/+$/, '')
      : 'https://api.openai.com/v1';
  const providerName = useQwen ? 'Qwen' : useKilo ? 'Kilo (бесплатная модель)' : 'OpenAI';
  let response;
  let actualModel = model;
  try {
    if (useKilo) {
      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
      // Use one canonical gateway endpoint. Retrying three equivalent endpoints
      // multiplied the latency and made the mobile client give up before fallback.
      const endpoint = 'https://ai-gateway.kilo.ai/api/v1';
      // Kilo Auto Free handles model rotation upstream. Do not fan out to several
      // slow free providers from our server; keep one request per user turn.
      const candidates = [model].filter(Boolean);
      let lastNetworkError = '';
      let lastHttpError = '';
      let completed = false;
      for (const candidate of candidates) {
        actualModel = candidate;
        const startedAt = Date.now();
        try {
          const candidateResponse = await fetch(endpoint + '/chat/completions', {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model: actualModel,
              messages: completionMessages,
              max_tokens: 8000,
              temperature: 0.15,
              reasoning: { effort: 'none' },
              include_reasoning: false
            }),
            signal: AbortSignal.timeout(95000)
          });
          if (candidateResponse.ok) {
            response = candidateResponse;
            completed = true;
            log('Studio AI: Kilo connected using ' + actualModel + ' in ' + (Date.now() - startedAt) + 'ms');
            break;
          }
          const httpStatus = candidateResponse.status;
          let detail = '';
          try {
            const rawError = await candidateResponse.clone().text();
            try {
              const errorBody = JSON.parse(rawError);
              detail = errorBody && errorBody.error && errorBody.error.message
                ? String(errorBody.error.message).slice(0, 180)
                : rawError.slice(0, 180);
            } catch { detail = rawError.slice(0, 180); }
          } catch { }
          lastHttpError = 'HTTP ' + httpStatus + (detail ? ': ' + detail : '');
          log('Studio AI: Kilo model ' + actualModel + ' returned ' + lastHttpError + ' in ' + (Date.now() - startedAt) + 'ms');
          // Try the next distinct free route on rate limits or provider availability errors.
          if ([400, 401, 403, 404, 408, 429, 500, 502, 503, 504].includes(httpStatus)) continue;
          throw new Err('Kilo вернул ' + lastHttpError + '.');
        } catch (e) {
          if (e instanceof Err) throw e;
          const causeCode = e && e.cause && e.cause.code ? String(e.cause.code) : '';
          lastNetworkError = String(e && e.message || e).slice(0, 140) + (causeCode ? ' (' + causeCode + ')' : '');
          log('Studio AI: Kilo model ' + actualModel + ' network error after ' + (Date.now() - startedAt) + 'ms: ' + lastNetworkError);
        }
      }
      if (!completed) {
        const reason = lastHttpError || lastNetworkError || 'неизвестная ошибка шлюза';
        throw new Err('Бесплатные модели Kilo сейчас не ответили вовремя. Последняя ошибка: ' + reason + '. Попробуй ещё раз чуть позже.');
      }
    } else if (useQwen) {
      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
      response = await fetch(baseUrl + '/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages: [{ role: 'system', content: instructions }, ...input], max_tokens: 6000, temperature: 0.2 }),
        signal: AbortSignal.timeout(90000)
      });
    } else {
      response = await fetch(baseUrl + '/responses', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, instructions, input, max_output_tokens: 6000 }),
        signal: AbortSignal.timeout(45000)
      });
    }
  } catch (e) {
    if (e instanceof Err) throw e;
    const causeCode = e && e.cause && e.cause.code ? ' (' + String(e.cause.code) + ')' : '';
    const reason = String(e && e.message || 'неизвестная сетевая ошибка').slice(0, 160);
    log('Studio AI: provider request failed:', providerName, String(e && e.name || 'Error'), reason, causeCode);
    throw new Err('Ошибка соединения с ' + providerName + ': ' + reason + causeCode + '. Проверь сеть сервера и повтори запрос.');
  }
  let data;
  try { data = await response.json() } catch { throw new Err('ИИ-сервис вернул некорректный ответ.') }
  if (!response.ok) {
    const msg = data && data.error && typeof data.error.message === 'string' ? data.error.message.slice(0, 180) : 'HTTP ' + response.status;
    if (response.status === 401 || response.status === 403) throw new Err(providerName + ' отклонил запрос. Проверь доступность бесплатной модели и настройки провайдера.');
    if (response.status === 429) throw new Err((useKilo ? 'Бесплатный лимит Kilo на этот IP исчерпан.' : providerName + ': лимит или квота исчерпаны.') + ' Попробуй позже.');
    throw new Err('Ошибка ' + providerName + ' API: ' + msg);
  }
  const extractText = (value, depth = 0) => {
    if (depth > 5 || value == null) return '';
    if (typeof value === 'string') return value.trim();
    if (Array.isArray(value)) return value.map(v => extractText(v, depth + 1)).filter(Boolean).join('\n');
    if (typeof value === 'object') {
      // OpenAI-compatible gateways differ: content can be a string, text part,
      // or a nested array of content blocks. Never read hidden reasoning fields.
      for (const key of ['text', 'output_text', 'content', 'parts', 'data', 'result', 'value']) {
        if (value[key] !== undefined && value[key] !== value) {
          const found = extractText(value[key], depth + 1);
          if (found) return found;
        }
      }
    }
    return '';
  };
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  const msg = choice && choice.message && typeof choice.message === 'object' ? choice.message : null;
  let output = '';
  if (useQwen || useKilo) {
    output = extractText(msg && msg.content)
      || extractText(msg && msg.text)
      || extractText(choice && choice.text)
      || extractText(choice && choice.delta && choice.delta.content)
      || extractText(msg && msg.refusal);
  } else {
    output = extractText(data.output_text) || extractText(data.output);
    if (!output && Array.isArray(data.output)) {
      output = data.output.map(item => extractText(item && item.content)).filter(Boolean).join('\n');
    }
  }
  if (!output.trim() && useKilo) {
    const shape = {
      topKeys: Object.keys(data || {}).slice(0, 20),
      choices: Array.isArray(data.choices) ? data.choices.length : 0,
      choiceKeys: choice && typeof choice === 'object' ? Object.keys(choice).slice(0, 20) : [],
      messageKeys: msg ? Object.keys(msg).slice(0, 20) : [],
      contentType: msg && msg.content !== undefined ? (Array.isArray(msg.content) ? 'array' : typeof msg.content) : 'missing',
      finishReason: choice && choice.finish_reason || null,
      usage: data.usage && {
        completion_tokens: data.usage.completion_tokens,
        completion_tokens_details: data.usage.completion_tokens_details
      },
      contentKeys: msg && msg.content && typeof msg.content === 'object' && !Array.isArray(msg.content)
        ? Object.keys(msg.content).slice(0, 20) : []
    };
    log('Studio AI: Kilo returned HTTP 200 without readable text; response shape:', JSON.stringify(shape));
    // Some free-route backends return an empty ChatCompletion despite HTTP 200.
    // Retry once against the configured fixed fallback, within the mobile client's
    // overall request window; do not loop through every model/endpoint.
    const fallback = String(process.env.KILO_FREE_FALLBACK_MODEL || 'nvidia/nemotron-3.5-super-vl:free').trim();
    if (fallback && fallback !== actualModel) {
      try {
        const retryResponse = await fetch('https://ai-gateway.kilo.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: { ...headersForKiloFallback(apiKey) },
          body: JSON.stringify({
            model: fallback, messages: completionMessages, max_tokens: 8000, temperature: 0.15,
            reasoning: { effort: 'none' }, include_reasoning: false
          }),
          signal: AbortSignal.timeout(48000)
        });
        if (retryResponse.ok) {
          const retryData = await retryResponse.json();
          const retryChoice = Array.isArray(retryData.choices) ? retryData.choices[0] : null;
          const retryMessage = retryChoice && retryChoice.message;
          output = extractText(retryMessage && retryMessage.content)
            || extractText(retryMessage && retryMessage.text)
            || extractText(retryChoice && retryChoice.text)
            || extractText(retryMessage && retryMessage.refusal);
          if (output) {
            actualModel = fallback;
            log('Studio AI: fallback model returned readable text:', actualModel);
          } else {
            log('Studio AI: fallback model also returned no readable text; finish reason:', retryChoice && retryChoice.finish_reason || 'unknown');
          }
        } else {
          log('Studio AI: fallback model HTTP error:', retryResponse.status);
        }
      } catch (retryError) {
        log('Studio AI: fallback model request failed:', String(retryError && retryError.message || retryError).slice(0, 140));
      }
    }
  }
  if (!output.trim()) throw new Err('Модель ответила без текста. Бесплатный маршрут Kilo сейчас отдаёт пустой результат; попробуй ещё раз позже.');
  return { configured: true, provider: useQwen ? 'qwen' : useKilo ? 'kilo' : 'openai', model: actualModel, text: output.slice(0, 18000) };
};

H['place.get'] = async (ws, m) => {
  need(ws); rateUser(ws, 'pget', 3, 15);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) throw new Err('Плейс не найден.');
  const out = { id, name: p.name, owner: p.owner, objs: p.objs, scripts: p.scripts, tree: p.tree || '[]', col: p.col || [], rev: p.rev || 0 };
  if (p.blocks) out.blocks = p.blocks;
  return out;
};

H['place.create'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'pnew', 0.3, 2);
  const name = clean(m.name, 30); if (!name) throw new Err('Введи название плейса.');
  const desc = clean(m.desc, 400);
  const mine = Object.values(DB.places).filter(p => p.owner.toLowerCase() === ws.u).length;
  if (mine >= MAX_PLACES_PER_USER) throw new Err('Достигнут лимит плейсов (' + MAX_PLACES_PER_USER + ').');
  const c = cleanContent(m.objs, m.scripts, true, m.tree);
  let id; do { id = 'p' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex') } while (DB.places[id]);
  const now = Date.now();
  DB.places[id] = { name, desc, owner: a.nick, plays: 0, created: now, updated: now, objs: c.objs, scripts: c.scripts, tree: c.tree };
  dirty('p', id); placesChanged(); return { id };
};

H['place.save'] = async (ws, m) => {
  need(ws); rateUser(ws, 'psave', 0.7, 3);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) throw new Err('Плейс не найден.');
  const col = p.col || [];
  if (p.owner.toLowerCase() !== ws.u && !col.includes(ws.u)) throw new Err('Это не твой плейс.');
  if (col.length && m.force !== true && m.rev !== undefined && m.rev !== (p.rev || 0)) throw new Err('Соавтор уже сохранил новую версию плейса.', 'conflict');
  const c = cleanContent(m.objs, m.scripts, true);
  p.objs = c.objs; p.scripts = c.scripts; p.tree = c.tree; p.updated = Date.now(); p.rev = (p.rev || 0) + 1; delete p.blocks;
  dirty('p', id); placesChanged(); return { rev: p.rev };
};

H['place.icon'] = async (ws, m) => {
  need(ws); rateUser(ws, 'pico', 0.2, 3);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) throw new Err('Плейс не найден.');
  if (p.owner.toLowerCase() !== ws.u) throw new Err('Это не твой плейс.');
  if (m.icon === null) { delete p.icon; delete p.iconV }
  else {
    if (typeof m.icon !== 'string' || m.icon.length > 2800000) throw new Err('Аватарка слишком большая (максимум около 2 МБ после сжатия).');
    const x = ICON_RE.exec(m.icon); if (!x) throw new Err('Нужна картинка JPG, PNG или WebP.');
    const b = Buffer.from(x[2], 'base64'), t = x[1];
    const good = t === 'jpeg' ? (b[0] === 0xff && b[1] === 0xd8) : t === 'png' ? (b[0] === 0x89 && b[1] === 0x50) : (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP');
    if (!good) throw new Err('Файл не похож на картинку.');
    p.icon = m.icon; p.iconV = Date.now();
  }
  dirty('p', id); placesChanged(); return { v: p.iconV || 0 };
};

H['place.delete'] = async (ws, m) => {
  need(ws); rateUser(ws, 'pdel', 0.5, 3);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) throw new Err('Плейс не найден.');
  if (p.owner.toLowerCase() !== ws.u) throw new Err('Это не твой плейс.');
  delete DB.places[id]; dirty('p', id); placesChanged(); return 1;
};

function mostPlayedPlace(account) {
  const visits = account && account.placePlays && typeof account.placePlays === 'object' ? account.placePlays : {};
  return Object.entries(visits).filter(([id, v]) => DB.places[id] && v && +v.count > 0)
    .sort((a, b) => (+b[1].count - +a[1].count) || (+b[1].lastAt - +a[1].lastAt))
    .map(([id]) => ({ id, name: DB.places[id].name }))[0] || null;
}
H['place.play'] = async (ws, m) => {
  const account = need(ws); rateUser(ws, 'pplay', 1, 5);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) return 0;
  const k = ws.u + '|' + id, last = playSeen.get(k) || 0;
  if (Date.now() - last < 36e5) return 0;                       // считаем не чаще раза в час
  playSeen.set(k, Date.now());
  account.placePlays = account.placePlays && typeof account.placePlays === 'object' ? account.placePlays : Object.create(null);
  const prev = account.placePlays[id] || { count: 0, lastAt: 0 };
  account.placePlays[id] = { count: Math.min(100000, (+prev.count || 0) + 1), lastAt: Date.now() };
  dirty('a', ws.u);
  if (p.owner.toLowerCase() === ws.u) return 1;                 // свои запуски учитываются для персонального бонуса
  p.plays++; dirty('p', id); placesChanged(); return 1;
};

H['place.details'] = async (ws, m) => {
  need(ws); rateUser(ws, 'pdet', 3, 15);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) throw new Err('Плейс не найден.');
  const servers = []; let online = 0;
  for (const k of PLACE_ROOMS.get(id) || []) { const mt = RMETA.get(k), n = rooms.get(k).size; online += n; if (!mt.priv) servers.push({ i: mt.inst, n, max: MAX_ROOM }) }
  servers.sort((a, b) => b.n - a.n);
  return { id, name: p.name, owner: p.owner, col: (p.col || []).map(nickOf), pend: p.owner.toLowerCase() === ws.u ? (p.inv || []).map(nickOf) : [], desc: p.desc || '', plays: p.plays, created: p.created, updated: p.updated, ic: p.icon ? p.iconV || 1 : 0, communityEnabled: !!(p.community && p.community.enabled), online, servers: servers.slice(0, 20), max: MAX_ROOM };
};

H['community.get'] = async (ws, m) => {
  need(ws); rateUser(ws, 'comget', 1, 8);
  const { c } = communityPlace(ws, m, true);
  return publicCommunity(c, ws);
};
H['community.toggle'] = async (ws, m) => {
  need(ws); rateUser(ws, 'comtgl', 0.2, 3);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) throw new Err('Плейс не найден.');
  if (p.owner.toLowerCase() !== ws.u) throw new Err('Включать и выключать сообщество может только разработчик плейса.');
  if (typeof m.enabled !== 'boolean') throw new Err('Не указано состояние сообщества.');
  p.community = normCommunity(p.community); p.community.enabled = m.enabled;
  dirty('p', id); placesChanged();
  return { enabled: p.community.enabled };
};
H['community.thread.create'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'comtopic', 0.08, 4);
  const { id, p, c } = communityPlace(ws, m, false);
  const title = clean(m.title, 80), body = cleanCommunityText(m.body, 1200);
  if (!title || !body) throw new Err('Заполни заголовок и текст темы.');
  if (c.threads.length >= 40) throw new Err('В этом сообществе достигнут лимит тем (40).');
  const thread = { id: 'th' + crypto.randomBytes(8).toString('hex'), title, body,
    author: a.nick, created: Date.now(), kind: m.kind === 'idea' ? 'idea' : 'discussion', reactions: [], replies: [] };
  c.threads.push(thread); dirty('p', id);
  return { thread: thread.id, community: publicCommunity(c, ws) };
};
H['community.reply.create'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'comreply', 0.12, 5);
  const { id, c } = communityPlace(ws, m, false);
  const th = c.threads.find(x => x.id === m.thread);
  if (!th) throw new Err('Тема не найдена.');
  const body = cleanCommunityText(m.body, 600);
  if (!body) throw new Err('Напиши текст ответа.');
  if (th.replies.length >= 20) throw new Err('В теме достигнут лимит ответов (20).');
  th.replies.push({ id: 'rp' + crypto.randomBytes(8).toString('hex'), body, author: a.nick, created: Date.now(), reactions: [] });
  dirty('p', id);
  return publicCommunity(c, ws);
};
H['community.react'] = async (ws, m) => {
  need(ws); rateUser(ws, 'comreact', 0.35, 8);
  const { id, c } = communityPlace(ws, m, false);
  const emoji = typeof m.emoji === 'string' && COMMUNITY_EMOJIS.has(m.emoji) ? m.emoji : null;
  if (!emoji) throw new Err('Неизвестная реакция.');
  const th = c.threads.find(x => x.id === m.thread);
  if (!th) throw new Err('Тема не найдена.');
  const target = m.target === 'reply' ? th.replies.find(x => x.id === m.reply) : th;
  if (!target) throw new Err('Сообщение не найдено.');
  target.reactions = Array.isArray(target.reactions) ? target.reactions : [];
  let r = target.reactions.find(x => x.emoji === emoji);
  if (!r) { if (target.reactions.length >= 6) throw new Err('Для этого сообщения уже есть все доступные реакции.'); r = { emoji, users: [] }; target.reactions.push(r) }
  if (r.users.includes(ws.u)) r.users = r.users.filter(x => x !== ws.u); else r.users.push(ws.u);
  if (!r.users.length) target.reactions = target.reactions.filter(x => x !== r);
  dirty('p', id);
  return publicCommunity(c, ws);
};
H['community.announcement.create'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'comnews', 0.04, 3);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) throw new Err('Плейс не найден.');
  if (p.owner.toLowerCase() !== ws.u) throw new Err('Объявления может публиковать только разработчик плейса.');
  p.community = normCommunity(p.community);
  if (!p.community.enabled) throw new Err('Сначала включи сообщество плейса.');
  const title = clean(m.title, 100), body = cleanCommunityText(m.body, 1800);
  if (!title || !body) throw new Err('Заполни заголовок и текст объявления.');
  if (p.community.announcements.length >= 12) throw new Err('Достигнут лимит объявлений (12).');
  const image = communityImage(m.image);
  p.community.announcements.push({ id: 'an' + crypto.randomBytes(8).toString('hex'), title, body, author: a.nick, created: Date.now(), ...(image ? { image } : {}) });
  dirty('p', id);
  return publicCommunity(p.community, ws);
};
H['community.announcement.delete'] = async (ws, m) => {
  need(ws); rateUser(ws, 'comdel', 0.2, 4);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) throw new Err('Плейс не найден.');
  if (p.owner.toLowerCase() !== ws.u) throw new Err('Удалять объявления может только разработчик плейса.');
  p.community = normCommunity(p.community);
  p.community.announcements = p.community.announcements.filter(x => x.id !== m.announcement);
  dirty('p', id);
  return publicCommunity(p.community, ws);
};

H['place.info'] = async (ws, m) => {
  need(ws); rateUser(ws, 'pinfo', 0.5, 3);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) throw new Err('Плейс не найден.');
  if (p.owner.toLowerCase() !== ws.u) throw new Err('Это не твой плейс.');
  if (m.name !== undefined) { const n = clean(m.name, 30); if (!n) throw new Err('Введи название.'); p.name = n }
  if (m.desc !== undefined) p.desc = clean(m.desc, 400);
  p.updated = Date.now(); dirty('p', id); placesChanged(); return { name: p.name, desc: p.desc || '' };
};
H['place.settings.get'] = async (ws, m) => {
  need(ws); rateUser(ws, 'psettingsget', 2, 10);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) throw new Err('Плейс не найден.');
  if (p.owner.toLowerCase() !== ws.u) throw new Err('Настройки опыта может просматривать только его разработчик.');
  const settings = normExperienceSettings(p.settings);
  if (!settings.name) settings.name = p.name;
  if (!settings.description) settings.description = p.desc || '';
  return { settings };
};
H['place.settings.set'] = async (ws, m) => {
  need(ws); rateUser(ws, 'psettingsset', 0.2, 5);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) throw new Err('Плейс не найден.');
  if (p.owner.toLowerCase() !== ws.u) throw new Err('Менять настройки опыта может только его разработчик.');
  const previousVoice = !!(p.settings && p.settings.communication && p.settings.communication.voice);
  const settings = normExperienceSettings(m.settings);
  if (!settings.name) settings.name = p.name;
  p.name = clean(settings.name, 30) || p.name; settings.name = p.name;
  p.desc = clean(settings.description, 400); p.settings = settings; p.updated = Date.now();
  dirty('p', id); placesChanged();
  const voiceEnabled = settings.communication.voice;
  if (voiceEnabled !== previousVoice) {
    for (const [roomId, meta] of RMETA) if (meta.place === id) {
      voiceBroadcast(roomId, 'feature', { enabled: voiceEnabled });
      if (!voiceEnabled) for (const peer of rooms.get(roomId) || []) peer.voiceActive = false;
    }
  }
  return { settings };
};
H['voice.join'] = async ws => {
  const account = need(ws); rateUser(ws, 'voicejoin', 0.5, 5);
  if (!ws.room) throw new Err('Сначала войди в игровой сервер.');
  const meta = RMETA.get(ws.room), place = meta && DB.places[meta.place];
  if (!place) throw new Err('Плейс не найден.');
  const enabled = !!(place.settings && place.settings.communication && place.settings.communication.voice);
  const verified = !!(account.email && EMAILS.get(account.email) === ws.u);
  if (!enabled || !verified) { ws.voiceActive = false; return { enabled, verified, peers: [] }; }
  ws.voiceActive = true;
  const peers = [...(rooms.get(ws.room) || [])].filter(peer => peer !== ws && peer.voiceActive && peer.u && DB.accounts[peer.u] && DB.accounts[peer.u].email && EMAILS.get(DB.accounts[peer.u].email) === peer.u).map(peer => peer.pid);
  voiceBroadcast(ws.room, 'peer-ready', { peer: ws.pid }, ws);
  return { enabled: true, verified: true, peers, iceServers: getIceServers() };
};
H['voice.leave'] = async ws => { need(ws); leaveVoice(ws); return 1; };
H['voice.signal'] = async (ws, m) => {
  const account = need(ws);
  if (!ws.room || !ws.voiceActive || !account.email || EMAILS.get(account.email) !== ws.u) throw new Err('Для голосового чата подтверди почту и подключись к нему.');
  const meta = RMETA.get(ws.room), place = meta && DB.places[meta.place];
  if (!place || !(place.settings && place.settings.communication && place.settings.communication.voice)) throw new Err('Разработчик выключил голосовой чат.');
  rateUser(ws, 'voicesignal', 20, 40);
  const targetId = typeof m.target === 'string' ? m.target : '';
  if (!/^p\d{1,12}$/.test(targetId) || targetId === ws.pid) throw new Err('Неверный получатель голосового сигнала.');
  const target = [...(rooms.get(ws.room) || [])].find(peer => peer.pid === targetId && peer.voiceActive && peer.u && DB.accounts[peer.u] && DB.accounts[peer.u].email && EMAILS.get(DB.accounts[peer.u].email) === peer.u);
  if (!target) throw new Err('Игрок больше не подключён к голосовому чату.');
  const input = m.signal; if (!input || typeof input !== 'object') throw new Err('Пустой голосовой сигнал.');
  let signal;
  if (input.description && typeof input.description === 'object') {
    const d = input.description;
    if (!['offer', 'answer'].includes(d.type) || typeof d.sdp !== 'string' || d.sdp.length > 28000) throw new Err('Некорректное SDP-описание.');
    signal = { description: { type: d.type, sdp: d.sdp } };
  } else if (Object.prototype.hasOwnProperty.call(input, 'candidate')) {
    const c = input.candidate;
    if (c === null) signal = { candidate: null };
    else {
      if (!c || typeof c !== 'object' || typeof c.candidate !== 'string' || c.candidate.length > 2500) throw new Err('Некорректный ICE-кандидат.');
      signal = { candidate: { candidate: c.candidate, sdpMid: typeof c.sdpMid === 'string' ? c.sdpMid.slice(0, 64) : null, sdpMLineIndex: Number.isInteger(c.sdpMLineIndex) ? Math.max(0, Math.min(64, c.sdpMLineIndex)) : null, ...(typeof c.usernameFragment === 'string' ? { usernameFragment: c.usernameFragment.slice(0, 64) } : {}) } };
    }
  } else throw new Err('Неизвестный формат голосового сигнала.');
  send(target, { t: 'voice', event: 'signal', from: ws.pid, signal }); return 1;
};

H['server.find'] = async (ws, m) => {
  need(ws); if (!take('find:' + ws.ip, 0.3, 8)) throw new Err('Слишком часто, подожди.');
  const k = typeof m.code === 'string' ? CODES.get(m.code.toUpperCase().replace(/[^A-Z0-9]/g, '')) : null, mt = k && RMETA.get(k);
  if (!mt || !Object.hasOwn(DB.places, mt.place)) throw new Err('Сервер с таким кодом не найден или уже закрыт.', 'closed');
  return { place: mt.place };
};

H.join = async (ws, m) => {
  need(ws); rateUser(ws, 'join', 1, 5);
  const id = strId(m.room); if (!id || !Object.hasOwn(DB.places, id)) throw new Err('Плейс не найден.');
  const reconnectRecord = reconnectSnapshots.get(ws.u);
  const reconnect = restoreReconnectSnapshot(reconnectRecord, id, Date.now());
  const autoJoin = !(typeof m.friend === 'string' && m.friend) && !m.code && !(typeof m.inst === 'string' && m.inst) && m.priv !== true;
  const want = typeof m.code === 'string' && m.code ? m.code.toUpperCase().replace(/[^A-Z0-9]/g, '') : null;
  if (want && !take('code:' + ws.ip, 0.5, 10)) throw new Err('Слишком много попыток, подожди.');
  let fkey = null;                                       // вход к другу: через его профиль или приглашение
  if (typeof m.friend === 'string' && m.friend) {
    const fk = m.friend.toLowerCase();
    if (!fArr(DB.accounts[ws.u]).fr.includes(fk)) throw new Err('Этого игрока нет в твоих друзьях.');
    const fw = socketsOf(fk).find(w => w.room && RMETA.get(w.room) && RMETA.get(w.room).place === id);
    if (!fw) throw new Err('Друг уже ушёл с этого сервера.', 'closed');
    fkey = fw.room;
  }
  leaveRoom(ws);
  let key = fkey;
  if (fkey) { /* к другу */ } else if (want) {                                            // вход к другу по коду
    key = CODES.get(want); const mt = key && RMETA.get(key);
    if (!mt || mt.place !== id) throw new Err('Сервер с таким кодом не найден или уже закрыт.', 'closed');
  } else if (typeof m.inst === 'string' && m.inst) {     // конкретный публичный сервер из списка
    key = id + '|' + m.inst.slice(0, 12); const mt = RMETA.get(key);
    if (!mt || mt.priv) throw new Err('Этот сервер уже закрыт.', 'closed');
  } else if (m.priv === true) key = mkRoom(id, true);    // новый частный сервер для друзей
  else {                                                 // автоподбор: самый заполненный из неполных публичных, иначе новый
    let best = null;
    for (const k of PLACE_ROOMS.get(id) || []) { const n = rooms.get(k).size; if (!RMETA.get(k).priv && n < MAX_ROOM && (!best || n > best[1])) best = [k, n] }
    key = best ? best[0] : mkRoom(id, false);
  }
  if (autoJoin && reconnect && reconnectRecord && rooms.has(reconnectRecord.roomId)) {
    const savedMeta = RMETA.get(reconnectRecord.roomId);
    const savedRoom = rooms.get(reconnectRecord.roomId);
    if (savedMeta && savedMeta.place === id && savedRoom && savedRoom.size < MAX_ROOM) key = reconnectRecord.roomId;
  }
  let S = rooms.get(key);
  if (S.size >= MAX_ROOM) { if (!S.size) dropRoom(key); throw new Err('Сервер заполнен (макс. ' + MAX_ROOM + ' игроков).', 'full') }
  S.add(ws); ws.room = key; ws.pres = autoJoin ? reconnect : null; ws.lastGroundedPresence = reconnect ? { ...reconnect, g: true } : null; ws.presenceSequenceMode = 'legacy'; ws.lastPresenceSequence = -1; reconnectSnapshots.delete(ws.u); dirtyRooms.add(key);
  const mt = RMETA.get(key);
  return { pid: ws.pid, inst: mt.inst, priv: mt.priv, code: mt.code };
};
H.leave = async ws => { leaveRoom(ws); return 1 };

function presEq(a) {
  const e = {};
  for (const k of ['sh', 'hat', 'hair', 'acc', 'shirt', 'pants']) {
    const v = a.eq && a.eq[k]; if (!v) continue;
    if (UKEY.test(v)) { const it = DB.items[v.slice(2)]; if (it && itemVisible(it)) e[k] = v }
    else e[k] = v;
  }
  if (a.newYear && a.newYear.giftGrantedAt) e.nyGift = true;
  if (a.newYear && a.newYear.glassesUnlocked) e.nyGlasses = true;
  return e;
}
H.pres = async (ws, m) => {
  const a = need(ws); if (!ws.room) return 0;
  rateUser(ws, 'pres', 15, 30);
  const d = m.data;
  if (!validPosition(d) || !acceptPresenceSequence(d, ws)) return 0;

  // The server derives velocity from accepted position deltas and server time.
  // Client-supplied vx/vy/vz are ignored; identity and avatar data remain account-owned.
  const motion = createMotionSnapshot(d, ws.pres, Date.now());
  if (!motion) return 0;
  if (ws.presenceSequenceMode === 'sequenced') motion.q = d.q;
  const roomMeta = RMETA.get(ws.room);
  const place = roomMeta ? DB.places[roomMeta.place] : null;
  // Resolve saved Studio geometry, player capsules and the geometry again after
  // peer separation so simultaneous corrections cannot push the owner into a part.
  const peers = [...(rooms.get(ws.room) || [])]
    .filter(peer => peer !== ws && peer.pres)
    .map(peer => ({ pid: peer.pid, pres: peer.pres }));
  const accepted = resolveRoomMotion(motion, ws.pres, place, peers, ws.pid);
  ws.pres = {
    ...accepted,
    n: a.nick,
    e: presEq(a),
    body: { rig: a.body && a.body.rig === 'f' ? 'f' : 'm', c: { ...(a.body && a.body.c || {}) } },
    w: BIN_TYPES.has(d.w) ? d.w : null
  };
  if (accepted.g === true) {
    ws.lastGroundedPresence = {
      x: accepted.x, y: accepted.y, z: accepted.z, r: accepted.r,
      g: true, c: accepted.c === true, st: accepted.st
    };
  }
  markNewYearWearDay(ws.u, ws.pres);
  dirtyRooms.add(ws.room);
  return 1;
};

H.emit = async (ws, m) => {
  const a = need(ws); if (!ws.room) return 0;
  if (m.topic !== 'chat') throw new Err('Неизвестное событие.');
  const text = clean(m.data && m.data.t, 120); if (!text) return 0;
  if (!take('chat:' + ws.u, 1.5, 4)) throw new Err('Не так быстро!');
  const msg = JSON.stringify({ t: 'ev', topic: 'chat', data: { n: a.nick, t: text }, from: ws.pid });
  for (const w of rooms.get(ws.room) || []) if (w !== ws) send(w, msg);
  return 1;
};

// ===================== друзья =====================
const MAX_FR = 200, MAX_INC = 50, MAX_COL = 5;
const fArr = a => { for (const k of ['fr', 'inc', 'out']) if (!Array.isArray(a[k])) a[k] = []; return a };
const rm = (arr, x) => { const i = arr.indexOf(x); if (i >= 0) arr.splice(i, 1); return i >= 0 };
const nickOf = k => DB.accounts[k] ? DB.accounts[k].nick : k;
const socketsOf = key => { const r = []; for (const w of wss.clients) if (w.u === key) r.push(w); return r };
function notify(key, o) { const s = JSON.stringify({ t: 'notif', ...o }); for (const w of socketsOf(key)) send(w, s) }
function addCenter(key, data) {
  const account = DB.accounts[key]; if (!account) return null;
  if (!Array.isArray(account.notifications)) account.notifications = [];
  const type = CENTER_TYPES.has(data.type) ? data.type : 'message';
  const from = clean(String(data.from || ''), 24), place = typeof data.place === 'string' && /^[a-z0-9_-]{1,64}$/i.test(data.place) ? data.place : '';
  if (type === 'friend_request') {
    const old = account.notifications.find(n => n.type === type && String(n.from || '').toLowerCase() === from.toLowerCase()); if (old) return old;
  }
  if (type === 'collab_invite') {
    const old = account.notifications.find(n => n.type === type && n.place === place); if (old) return old;
  }
  const item = { id: 'n' + Date.now().toString(36) + crypto.randomBytes(6).toString('hex'), type, from,
    title: clean(String(data.title || ''), 80), text: clean(String(data.text || ''), 800), createdAt: Date.now(), read: false };
  if (place) item.place = place;
  if (data.placeName) item.placeName = clean(String(data.placeName), 80);
  account.notifications.unshift(item);
  if (account.notifications.length > 80) account.notifications.length = 80;
  dirty('a', key); notify(key, { kind: 'center', id: item.id });
  return item;
}
function ensureNewYearEvent(key) {
  const a = DB.accounts[key]; if (!a) return null;
  let changed = false;
  if (!a.newYear || a.newYear.eventId !== NY_EVENT_ID) { a.newYear = normNewYear(null); changed = true; }
  if (!a.newYear.giftGrantedAt) { a.newYear.giftGrantedAt = NY_EVENT_START; changed = true; }
  if (!a.newYear.newsSent) {
    addCenter(key, { type: 'announcement', from: 'VoxelBlox', title: '🎁 Новогодний подарок для всех!',
      text: 'Мы подарили каждому игроку новогоднюю коробку для аватара! Открой вкладку «🎄 Новый год»: 8 дней календаря, по 25 Vobux за каждый день. Носи коробку 8 дней, чтобы открыть сюрприз с новогодними очками.' });
    a.newYear.newsSent = true; changed = true;
  }
  if (changed) dirty('a', key);
  return a.newYear;
}
function pushNewYearNotice(key) {
  const a = DB.accounts[key]; if (!a) return false;
  const item = (Array.isArray(a.notifications) ? a.notifications : []).find(n => n.type === 'announcement' && n.title === '🎁 Новогодний подарок для всех!');
  if (item) { notify(key, { kind: 'center', id: item.id }); return true; }
  return false;
}
function markNewYearWearDay(key, presence) {
  const a = DB.accounts[key]; if (!a || !presence || !presence.e || presence.e.nyGift !== true) return false;
  const ny = a.newYear && a.newYear.eventId === NY_EVENT_ID ? a.newYear : ensureNewYearEvent(key);
  const now = Date.now(), day = nyEventDay(now);
  if (now < NY_EVENT_START || now >= NY_EVENT_START + NY_DAYS * NY_DAY_MS || day < 1 || day > NY_DAYS || ny.wearDays.includes(day)) return false;
  ny.wearDays.push(day); ny.wearDays.sort((x, y) => x - y); dirty('a', key); return true;
}
function removeCenter(key, predicate) {
  const account = DB.accounts[key]; if (!account || !Array.isArray(account.notifications)) return false;
  const before = account.notifications.length;
  account.notifications = account.notifications.filter(n => !predicate(n));
  if (account.notifications.length !== before) { dirty('a', key); return true }
  return false;
}
function ensureCenterEntries(key) {
  const account = DB.accounts[key]; if (!account) return;
  fArr(account);
  for (const sender of account.inc) if (DB.accounts[sender]) addCenter(key, { type: 'friend_request', from: nickOf(sender), title: 'Запрос в друзья', text: nickOf(sender) + ' хочет добавить тебя в друзья' });
  for (const [id, place] of Object.entries(DB.places)) if (place && Array.isArray(place.inv) && place.inv.includes(key)) addCenter(key, { type: 'collab_invite', from: place.owner, title: 'Приглашение в совместную разработку', text: place.owner + ' зовёт тебя делать плейс «' + place.name + '» вместе', place: id, placeName: place.name });
}
function targetOf(m, ws) {
  const nick = typeof m.nick === 'string' ? m.nick.trim() : '', key = nick.toLowerCase();
  if (!nick || !Object.hasOwn(DB.accounts, key)) throw new Err('Игрок с таким ником не найден.');
  if (key === ws.u) throw new Err('Это ты сам 🙂');
  return [key, fArr(DB.accounts[key])];
}
function statusOf(key) {
  const ws = socketsOf(key).sort((x, y) => (y.room ? 1 : 0) - (x.room ? 1 : 0))[0];
  if (!ws) return { on: 0 };
  const mt = ws.room && RMETA.get(ws.room);
  if (!mt || !Object.hasOwn(DB.places, mt.place)) return { on: 1 };
  return { on: 1, place: mt.place, pn: DB.places[mt.place].name, full: rooms.get(ws.room).size >= MAX_ROOM };
}
function flist(key) {
  const a = fArr(DB.accounts[key]), ok = k => DB.accounts[k];
  const collab = []; for (const id of Object.keys(DB.places)) { const p = DB.places[id]; if (p.inv && p.inv.includes(key)) collab.push({ place: id, pn: p.name, from: p.owner }) }
  return {
    friends: a.fr.filter(ok).map(k => ({ nick: nickOf(k), ...statusOf(k) })).sort((x, y) => y.on - x.on || x.nick.localeCompare(y.nick)),
    inc: a.inc.filter(ok).map(nickOf), out: a.out.filter(ok).map(nickOf), collab: collab.slice(0, 20)
  };
}
function makeFriends(ka, a, kb, b) {
  rm(a.inc, kb); rm(a.out, kb); rm(b.inc, ka); rm(b.out, ka);
  if (!a.fr.includes(kb)) a.fr.push(kb);
  if (!b.fr.includes(ka)) b.fr.push(ka);
  dirty('a', ka); dirty('a', kb);
  removeCenter(ka, n => n.type === 'friend_request' && String(n.from || '').toLowerCase() === String(b.nick || kb).toLowerCase());
  addCenter(kb, { type: 'friend_accepted', from: a.nick, title: 'Запрос в друзья принят', text: a.nick + ' принял(а) твой запрос в друзья' });
  notify(kb, { kind: 'faccept', from: a.nick });
}
H['friend.list'] = async ws => { need(ws); rateUser(ws, 'flist', 2, 8); return flist(ws.u) };
H['friend.add'] = async (ws, m) => {
  const a = fArr(need(ws)); rateUser(ws, 'fadd', 0.5, 5);
  const [key, t] = targetOf(m, ws);
  if (a.fr.includes(key)) throw new Err('Вы уже друзья.');
  if (a.out.includes(key)) throw new Err('Запрос уже отправлен.');
  if (a.inc.includes(key)) { makeFriends(ws.u, a, key, t); return { state: 'friends', ...flist(ws.u) } }   // он уже звал нас — просто дружим
  if (a.fr.length >= MAX_FR) throw new Err('У тебя максимум друзей (' + MAX_FR + ').');
  if (a.out.length >= MAX_INC) throw new Err('Слишком много неотвеченных запросов.');
  if (t.inc.length >= MAX_INC) throw new Err('У этого игрока слишком много запросов.');
  a.out.push(key); t.inc.push(ws.u); dirty('a', ws.u); dirty('a', key);
  addCenter(key, { type: 'friend_request', from: a.nick, title: 'Запрос в друзья', text: a.nick + ' хочет добавить тебя в друзья' });
  notify(key, { kind: 'freq', from: a.nick });
  return { state: 'sent', ...flist(ws.u) };
};
H['friend.respond'] = async (ws, m) => {
  const a = fArr(need(ws)); rateUser(ws, 'fresp', 2, 8);
  const [key, t] = targetOf(m, ws);
  if (!a.inc.includes(key)) throw new Err('Этого запроса уже нет.');
  if (m.accept === true) { if (a.fr.length >= MAX_FR) throw new Err('У тебя максимум друзей.'); makeFriends(ws.u, a, key, t) }
  else { rm(a.inc, key); rm(t.out, ws.u); dirty('a', ws.u); dirty('a', key); removeCenter(ws.u, n => n.type === 'friend_request' && String(n.from || '').toLowerCase() === String(t.nick || key).toLowerCase()) }
  return flist(ws.u);
};
H['friend.remove'] = async (ws, m) => {   // удалить из друзей или отменить свой запрос
  const a = fArr(need(ws)); rateUser(ws, 'frem', 2, 8);
  const [key, t] = targetOf(m, ws);
  rm(a.fr, key); rm(t.fr, ws.u); rm(a.out, key); rm(t.inc, ws.u);
  dirty('a', ws.u); dirty('a', key); return flist(ws.u);
};
H['friend.invite'] = async (ws, m) => {   // позвать друга на свой сервер
  const a = fArr(need(ws)); rateUser(ws, 'finv', 1, 6);
  const [key] = targetOf(m, ws);
  if (!a.fr.includes(key)) throw new Err('Этого игрока нет в твоих друзьях.');
  if (!take('finv:' + ws.u + ':' + key, 0.1, 2)) throw new Err('Ты уже недавно звал этого друга.');
  const mt = ws.room && RMETA.get(ws.room);
  if (!mt || !Object.hasOwn(DB.places, mt.place)) throw new Err('Сначала зайди на сервер.');
  const placeName = DB.places[mt.place].name;
  addCenter(key, { type: 'game_invite', from: a.nick, title: 'Приглашение в игру', text: a.nick + ' зовёт тебя играть в «' + placeName + '»', place: mt.place, placeName });
  notify(key, { kind: 'invite', from: a.nick, place: mt.place, pn: placeName });
  return 1;
};
H['place.collab'] = async (ws, m) => {   // автор зовёт друга делать плейс вместе / убирает соавтора / соавтор уходит сам
  const a = fArr(need(ws)); rateUser(ws, 'pcol', 1, 6);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p) throw new Err('Плейс не найден.');
  p.col = p.col || []; p.inv = p.inv || [];
  const owner = p.owner.toLowerCase() === ws.u, nick = typeof m.nick === 'string' ? m.nick.trim() : '', key = nick.toLowerCase();
  if (m.remove) {
    if (!owner && key !== ws.u) throw new Err('Нет прав.');
    rm(p.col, key); rm(p.inv, key); dirty('p', id); placesChanged();
    return { col: p.col.map(nickOf), pend: p.inv.map(nickOf) };
  }
  if (!owner) throw new Err('Звать соавторов может только автор плейса.');
  if (!Object.hasOwn(DB.accounts, key) || key === ws.u) throw new Err('Игрок не найден.');
  if (!a.fr.includes(key)) throw new Err('Соавтором можно сделать только друга.');
  if (p.col.includes(key)) throw new Err('Он уже соавтор.');
  if (p.col.length + p.inv.length >= MAX_COL) throw new Err('Максимум соавторов: ' + MAX_COL + '.');
  if (!p.inv.includes(key)) p.inv.push(key);
  dirty('p', id);
  addCenter(key, { type: 'collab_invite', from: a.nick, title: 'Приглашение в совместную разработку', text: a.nick + ' зовёт тебя делать плейс «' + p.name + '» вместе', place: id, placeName: p.name });
  notify(key, { kind: 'collab', from: a.nick, place: id, pn: p.name });
  return { col: p.col.map(nickOf), pend: p.inv.map(nickOf) };
};
H['place.collab.respond'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'pcr', 1, 6);
  const id = strId(m.place), p = id && Object.hasOwn(DB.places, id) ? DB.places[id] : null;
  if (!p || !p.inv || !p.inv.includes(ws.u)) throw new Err('Приглашения уже нет.');
  rm(p.inv, ws.u); p.col = p.col || [];
  removeCenter(ws.u, n => n.type === 'collab_invite' && n.place === id);
  if (m.accept === true) {
    if (p.col.length >= MAX_COL) throw new Err('У плейса уже максимум соавторов.');
    p.col.push(ws.u);
    addCenter(p.owner.toLowerCase(), { type: 'collab_accepted', from: a.nick, title: 'Приглашение принято', text: a.nick + ' принял(а) приглашение к совместной разработке «' + p.name + '»', place: id, placeName: p.name });
    notify(p.owner.toLowerCase(), { kind: 'caccept', from: a.nick, pn: p.name });
  }
  dirty('p', id); placesChanged(); return flist(ws.u);
};


H['notification.list'] = async ws => {
  need(ws); rateUser(ws, 'nlist', 2, 10); ensureCenterEntries(ws.u);
  const items = (DB.accounts[ws.u].notifications || []).slice(0, 80);
  return { items, unread: items.filter(n => !n.read).length };
};
H['notification.read'] = async (ws, m) => {
  const a = need(ws); rateUser(ws, 'nread', 4, 20);
  const id = typeof m.id === 'string' ? m.id.slice(0, 48) : '';
  const item = (a.notifications || []).find(n => n.id === id); if (!item) return 0;
  if (!item.read) { item.read = true; dirty('a', ws.u) }
  return 1;
};
H['notification.readAll'] = async ws => {
  const a = need(ws); rateUser(ws, 'nreadall', 1, 5);
  let changed = false; for (const item of a.notifications || []) if (!item.read) { item.read = true; changed = true }
  if (changed) dirty('a', ws.u);
  return 1;
};
H['notification.dismiss'] = async (ws, m) => {
  need(ws); rateUser(ws, 'ndismiss', 3, 12);
  const id = typeof m.id === 'string' ? m.id.slice(0, 48) : '';
  if (!id) throw new Err('Не выбрано уведомление.');
  return removeCenter(ws.u, n => n.id === id) ? 1 : 0;
};
H['message.send'] = async (ws, m) => {
  const a = fArr(need(ws)); rateUser(ws, 'msgsend', 0.15, 5);
  const [key] = targetOf(m, ws);
  if (!a.fr.includes(key)) throw new Err('Сообщения можно отправлять только друзьям.');
  const message = clean(String(m.text || ''), 600);
  if (!message) throw new Err('Напиши сообщение.');
  addCenter(key, { type: 'message', from: a.nick, title: 'Сообщение от ' + a.nick, text: message });
  return 1;
};
H['admin.notify.broadcast'] = async (ws, m) => {
  adm(ws); rateUser(ws, 'notifybroadcast', 0.02, 2);
  const title = clean(String(m.title || ''), 80), body = clean(String(m.text || ''), 800);
  if (!title || !body) throw new Err('Нужны заголовок и текст объявления.');
  let delivered = 0;
  for (const key of Object.keys(DB.accounts)) {
    if (addCenter(key, { type: 'announcement', from: 'VoxelBlox', title, text: body })) delivered++;
  }
  log('Объявление администратора ' + DB.accounts[ws.u].nick + ': ' + title + ' (аккаунтов: ' + delivered + ')');
  return { delivered };
};

// ===================== Новогодний календарь и подарок =====================
H['ny.event.status'] = async ws => {
  const a = need(ws), ny = ensureNewYearEvent(ws.u);
  const day = nyEventDay(), admin = ADMINS.has(ws.u);
  return { eventId: NY_EVENT_ID, startAt: NY_EVENT_START, endAt: NY_EVENT_START + NY_DAYS * NY_DAY_MS,
    day, days: NY_DAYS, dailyReward: NY_DAILY_REWARD, totalReward: NY_DAYS * NY_DAILY_REWARD,
    claimedDays: ny.claimedDays.slice(), wearDays: ny.wearDays.slice(), giftGranted: !!ny.giftGrantedAt,
    glassesUnlocked: !!ny.glassesUnlocked, canOpen: admin || ny.wearDays.length >= NY_DAYS,
    admin, coins: a.coins, active: Date.now() >= NY_EVENT_START && Date.now() < NY_EVENT_START + NY_DAYS * NY_DAY_MS };
};
H['ny.event.ping'] = async ws => {
  need(ws); rateUser(ws, 'nyeventping', 0.01, 2);
  const ny = ensureNewYearEvent(ws.u);
  return { wearDays: ny.wearDays.slice() };
};
H['ny.event.claim'] = async (ws, m) => {
  const a = need(ws), ny = ensureNewYearEvent(ws.u); rateUser(ws, 'nyeventclaim', 0.05, 2);
  const day = Number(m.day), current = nyEventDay();
  if (Date.now() >= NY_EVENT_START + NY_DAYS * NY_DAY_MS || current < 1) throw new Err('Новогодний календарь уже закрыт.');
  if (!Number.isInteger(day) || day < 1 || day > NY_DAYS || day > current) throw new Err('Эта награда пока закрыта.');
  if (ny.claimedDays.includes(day)) return { claimed: true, already: true, coins: a.coins, claimedDays: ny.claimedDays.slice() };
  const oldCoins = a.coins;
  a.coins = Math.min(1000000000, Math.max(0, Math.floor(+a.coins || 0)) + NY_DAILY_REWARD);
  ny.claimedDays.push(day); ny.claimedDays.sort((x, y) => x - y);
  accountAudit(ws.u, 'New Year calendar reward', a.nick, { oldCoins, newCoins: a.coins, delta: a.coins - oldCoins, note: 'Day ' + day + ': +' + NY_DAILY_REWARD + ' Vobux' });
  dirty('a', ws.u);
  return { claimed: true, already: false, day, reward: NY_DAILY_REWARD, coins: a.coins, claimedDays: ny.claimedDays.slice() };
};
H['ny.event.open'] = async ws => {
  const a = need(ws), ny = ensureNewYearEvent(ws.u), admin = ADMINS.has(ws.u);
  if (ny.glassesUnlocked) return { opened: true, already: true, glassesUnlocked: true };
  if (!admin && ny.wearDays.length < NY_DAYS) throw new Err('Носи новогоднюю коробку 8 разных дней, чтобы открыть очки. Прогресс: ' + ny.wearDays.length + '/8.');
  ny.glassesUnlocked = true; ny.glassesOpenedAt = Date.now();
  accountAudit(ws.u, 'Opened New Year avatar gift', a.nick, { note: admin ? 'Admin instant opening' : 'Completed 8 gift-wearing days' });
  dirty('a', ws.u);
  addCenter(ws.u, { type: 'announcement', from: 'VoxelBlox', title: '✨ Новогодний подарок открыт!', text: 'Ты открыл подарок и получил бесплатные новогодние очки. Они уже доступны на твоём аватаре!' });
  return { opened: true, already: false, glassesUnlocked: true };
};

// ===================== соединения =====================
const QUIET = new Set(['pres']);   // на эти сообщения ответ не нужен, если нет id
wss.on('connection', ws => {
  totalConn++; ipConns.set(ws.ip, (ipConns.get(ws.ip) || 0) + 1);
  ws.pid = 'p' + (++nPid); ws.u = null; ws.sh = null; ws.subs = false; ws.room = null; ws.pres = null; ws.lastGroundedPresence = null; ws.presenceSequenceMode = 'legacy'; ws.lastPresenceSequence = -1; ws.voiceActive = false; ws.alive = true; ws.born = Date.now(); ws.strikes = 0;
  ws.on('pong', () => { ws.alive = true });
  ws.on('error', () => { });
  ws.on('message', (raw, isBin) => {
    ws.alive = true;
    if (isBin) return;
    if (!take('m:' + ws.pid, 40, 80)) { if (++ws.strikes > 20) ws.close(1008, 'rate'); return }
    if (!ws.u && raw.length > 2048) return ws.close(1009, 'big');
    let m; try { m = JSON.parse(raw) } catch { return }
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.t !== 'string') return;
    const hasId = typeof m.id === 'number' || (typeof m.id === 'string' && m.id.length <= 20);
    const reply = o => { if (hasId) send(ws, { id: m.id, ...o }) };
    const h = H[m.t]; if (!h) return reply({ ok: false, err: 'Неизвестная команда.' });
    Promise.resolve().then(() => h(ws, m)).then(
      res => { if (hasId || !QUIET.has(m.t)) reply({ ok: true, res: res === undefined ? null : res }) },
      e => {
        if (e instanceof Err) reply({ ok: false, err: e.message, code: e.code });
        else { log('Ошибка в', m.t + ':', e && e.stack || e); reply({ ok: false, err: 'Ошибка сервера.' }) }
      });
  });
  ws.on('close', () => {
    totalConn--; const n = (ipConns.get(ws.ip) || 1) - 1; if (n > 0) ipConns.set(ws.ip, n); else ipConns.delete(ws.ip);
    if (ws.room && ws.u && ws.pres) {
      const roomMeta = RMETA.get(ws.room);
      const duplicateActiveSocket = [...wss.clients].some(peer =>
        peer !== ws && peer.u === ws.u && peer.room === ws.room && peer.readyState === 1);
      if (roomMeta && !duplicateActiveSocket) {
        const saved = createReconnectSnapshot(ws.room, roomMeta.place, ws.pres, Date.now(), RECONNECT_GRACE_MS, ws.lastGroundedPresence);
        if (saved) {
          reconnectSnapshots.set(ws.u, saved);
          setTimeout(() => {
            if (reconnectSnapshots.get(ws.u) === saved) reconnectSnapshots.delete(ws.u);
          }, RECONNECT_GRACE_MS + 50).unref();
        }
      }
    }
    leaveRoom(ws);
  });
});

// Все существующие аккаунты получают коробку и новость при запуске обновлённого сервера.
for (const key of Object.keys(DB.accounts)) ensureNewYearEvent(key);

// секьюрность соединений: HTTPS-статус берём из заголовка апгрейда
const _handleUpgrade = wss.handleUpgrade.bind(wss);
wss.handleUpgrade = (req, sock, head, cb) => _handleUpgrade(req, sock, head, ws => { ws.secure = isSecure(req); cb(ws) });

setInterval(() => {   // убираем «мёртвые» соединения
  const now = Date.now();
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue }
    if (!ws.u && now - ws.born > 10 * 60e3) { ws.close(1000, 'idle'); continue }
    ws.alive = false; try { ws.ping() } catch { }
  }
}, 30e3).unref();


let donationPollBusy = false, donationAuthWarned = false;
async function assertDonationAlertsReady() {
  const accessToken = await getDonationAlertsAccessToken();
  if (!accessToken) throw new Err('Автозачисление не настроено: подключи DonationAlerts через /donationalerts/connect.');
  try {
    const response = await fetch('https://www.donationalerts.com/api/v1/alerts/donations?page=1', {
      method: 'GET', headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000)
    });
    if (response.status === 401 || response.status === 403) {
      donationAuthWarned = true;
      log('DonationAlerts: OAuth-проверка отклонена API (HTTP ' + response.status + '). Нужен действующий access_token со scope oauth-donation-index; refresh_token и client_secret не подходят.');
      throw new Err('DonationAlerts отклонил access token (HTTP ' + response.status + '). В Render нужен действующий OAuth access token со scope oauth-donation-index, не refresh_token и не client_secret.');
    }
    if (!response.ok) {
      log('DonationAlerts: проверка API не прошла (HTTP ' + response.status + ').');
      throw new Err('DonationAlerts временно недоступен (HTTP ' + response.status + '). Попробуй позже.');
    }
    donationAuthWarned = false;
  } catch (e) {
    if (e instanceof Err) throw e;
    log('DonationAlerts: ошибка OAuth-проверки:', String(e && e.message || e).slice(0, 160));
    throw new Err('Не удалось проверить подключение DonationAlerts: ' + String(e && e.message || e).slice(0, 120));
  }
}
async function pollDonationAlerts() {
  if (donationPollBusy) return;
  let accessToken = '';
  try { accessToken = await getDonationAlertsAccessToken(); } catch (e) { log('DonationAlerts: не удалось обновить токен:', String(e && e.message || e).slice(0, 120)); return; }
  if (!accessToken) return;
  const now = Date.now();
  const hasPending = Object.values(DB.accounts).some(a => (a.donationOrders || []).some(o => o.status === 'pending' && o.expiresAt > now));
  if (!hasPending) return;
  donationPollBusy = true;
  try {
    let lastPage = 1;
    for (let page = 1; page <= Math.min(lastPage, 5); page++) {
      const response = await fetch('https://www.donationalerts.com/api/v1/alerts/donations?page=' + page, {
        method: 'GET', headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000)
      });
      if (response.status === 401 || response.status === 403) {
        if (!donationAuthWarned) log('DonationAlerts: токен недействителен или не имеет scope oauth-donation-index (HTTP ' + response.status + ').');
        donationAuthWarned = true; return;
      }
      if (!response.ok) throw new Error('DonationAlerts API HTTP ' + response.status);
      const payload = await response.json();
      if (!payload || !Array.isArray(payload.data)) throw new Error('DonationAlerts API вернул некорректный список донатов.');
      lastPage = Math.max(1, Math.min(5, Math.floor(+((payload.meta || {}).last_page) || 1)));
      for (const donation of payload.data) {
        if (!donation || donation.name !== 'donation' || String(donation.currency || '').toUpperCase() !== 'RUB') continue;
        const donationId = String(donation.id || '');
        const message = String(donation.message || '').toUpperCase();
        const amount = Number(donation.amount);
        if (!donationId || !message || !Number.isFinite(amount)) continue;
        const matches = [];
        for (const [accountKey, account] of Object.entries(DB.accounts)) {
          for (const order of account.donationOrders || []) {
            if (order.status === 'pending' && order.expiresAt > Date.now() && message.includes(order.code)) {
              matches.push({ accountKey, account, order });
            }
          }
        }
        if (matches.length !== 1) continue;
        const { accountKey, account, order } = matches[0];
        if (Math.round(amount * 100) !== Math.round(order.rub * 100)) continue;
        const used = Object.values(DB.accounts).some(acc => (acc.donationOrders || []).some(o => o.status === 'paid' && o.donationId === donationId));
        if (used) continue;
        const oldCoins = account.coins;
        account.coins = Math.min(1000000000, Math.max(0, Math.floor(+account.coins || 0)) + order.coins);
        accountAudit(accountKey, 'DonationAlerts Vobux credit', 'DonationAlerts', { oldCoins, newCoins: account.coins, delta: account.coins - oldCoins, note: 'Order ' + order.code });
        order.status = 'paid'; order.donationId = donationId; order.paidAt = Date.now();
        order.donor = clean(String(donation.username || ''), 50);
        const paidPack = DONATION_PACK_BY_COINS.get(order.coins);
        if (paidPack && paidPack.gamepassVoucher && !order.bonusGranted) {
          const placeId = Object.hasOwn(DB.places, order.bonusPlaceId || '') ? order.bonusPlaceId : '';
          const placeName = placeId ? DB.places[placeId].name : (order.bonusPlaceName || '');
          account.gamepassVouchers = Array.isArray(account.gamepassVouchers) ? account.gamepassVouchers : [];
          const voucherId = 'vpass-' + crypto.randomBytes(8).toString('hex');
          account.gamepassVouchers.push({ id: voucherId, placeId, placeName, createdAt: Date.now(), orderCode: order.code, status: 'reserved' });
          if (account.gamepassVouchers.length > 20) account.gamepassVouchers.splice(0, account.gamepassVouchers.length - 20);
          order.bonusGranted = true; order.bonusVoucherId = voucherId;
          if (!placeId) {
            const favoriteNow = mostPlayedPlace(account);
            if (favoriteNow) { const voucher = account.gamepassVouchers.find(v => v.id === voucherId); voucher.placeId = favoriteNow.id; voucher.placeName = favoriteNow.name; order.bonusPlaceId = favoriteNow.id; order.bonusPlaceName = favoriteNow.name; }
          }
          log('Vobux: выдан VIP gamepass voucher аккаунту ' + account.nick + (order.bonusPlaceName ? ' для плейса ' + order.bonusPlaceName : ' без назначения плейса') + '.');
        }
        dirty('a', accountKey);
        log('DonationAlerts: зачислено ' + order.coins + ' монет аккаунту ' + account.nick + ' (заказ ' + order.code + ').');
      }
    }
    donationAuthWarned = false;
  } catch (e) {
    log('DonationAlerts: ошибка проверки платежей:', e && e.message || e);
  } finally {
    donationPollBusy = false;
  }
}

// ===================== запуск / остановка =====================
process.on('uncaughtException', e => log('uncaughtException:', e && e.stack || e));
process.on('unhandledRejection', e => log('unhandledRejection:', e && e.stack || e));
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  log('Остановка, сохраняю данные…');
  if (TURSO_ENABLED) {
    clearTimeout(saveTimer); saveTimer = null;
    try { await flushTursoCompletely() } catch (e) { log('Не удалось завершить сохранение Turso:', e && e.message || e) }
  } else flushSync();
  process.exit(0);
}
process.on('SIGINT', () => { void shutdown() });
process.on('SIGTERM', () => { void shutdown() });

async function startServer() {
  if (TURSO_ENABLED) await initTursoStore();
  if (TURSO_ENABLED) await loadDonationAuth();
  normalizeAll();
  setInterval(() => { void pollDonationAlerts() }, 30000).unref();
  if (DONATIONALERTS_ACCESS_TOKEN) void pollDonationAlerts();
  else log('DonationAlerts: OAuth не подключён — открой /donationalerts/connect после настройки Client Secret в Render.');
  srv.listen(PORT, () => log('VoxelBlox: http://localhost:' + PORT + '  (аккаунтов: ' + Object.keys(DB.accounts).length + ', плейсов: ' + Object.keys(DB.places).length + ')'));
}
if (require.main === module) {
  startServer().catch(e => { log('Не удалось запустить сервер:', e && e.message || e); process.exit(1) });
}
module.exports = { srv, wss, DB, flushSync };

