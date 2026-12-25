'use strict';

const PAGE_SIZE = 48;
const SLOT_KEYS = Object.freeze(['hair', 'hat', 'acc', 'shirt', 'pants']);

function filterAvatarCatalog(items, options = {}) {
  const scope = options.scope === 'mine' || options.scope === 'owned' ? options.scope : 'all';
  const slot = SLOT_KEYS.includes(options.slot) ? options.slot : '';
  const query = typeof options.q === 'string'
    ? options.q.trim().toLocaleLowerCase().slice(0, 40) : '';
  const sort = options.sort === 'popular' || options.sort === 'name' ? options.sort : 'recent';
  const ownerKey = typeof options.ownerKey === 'string' ? options.ownerKey.toLowerCase() : '';
  const owned = options.owned instanceof Set ? options.owned : new Set();
  const isVisible = typeof options.isVisible === 'function' ? options.isVisible : () => true;
  let page = Number.isFinite(Number(options.page)) ? Math.floor(Number(options.page)) : 0;
  page = Math.max(0, Math.min(100000, page));

  let entries = Object.entries(items && typeof items === 'object' ? items : {});
  entries = entries.filter(([id, item]) => {
    if (!item || typeof item !== 'object' || !SLOT_KEYS.includes(item.slot)) return false;
    if (slot && item.slot !== slot) return false;
    if (scope === 'mine' && String(item.owner || '').toLowerCase() !== ownerKey) return false;
    if (scope === 'owned' && !owned.has('u:' + id)) return false;
    if (scope === 'all' && !isVisible(item, id)) return false;
    if (query) {
      const haystack = (String(item.name || '') + ' ' + String(item.owner || '')).toLocaleLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });

  if (sort === 'popular') {
    entries.sort((a, b) => (Math.floor(Number(b[1].sales) || 0) - Math.floor(Number(a[1].sales) || 0)) ||
      (Math.floor(Number(b[1].created) || 0) - Math.floor(Number(a[1].created) || 0)));
  } else if (sort === 'name') {
    entries.sort((a, b) => String(a[1].name || '').localeCompare(String(b[1].name || ''), 'ru') || a[0].localeCompare(b[0]));
  } else {
    entries.sort((a, b) => (Math.floor(Number(b[1].created) || 0) - Math.floor(Number(a[1].created) || 0)));
  }

  const start = page * PAGE_SIZE;
  const visible = entries.slice(start, start + PAGE_SIZE + 1);
  return {
    ids: visible.slice(0, PAGE_SIZE).map(([id]) => id),
    more: visible.length > PAGE_SIZE,
    page,
    pageSize: PAGE_SIZE,
    total: entries.length
  };
}

function decorateCatalogItem(id, item, ownerKey, owned) {
  if (typeof id !== 'string' || !item || typeof item !== 'object') return null;
  const accountOwner = typeof ownerKey === 'string' ? ownerKey.toLowerCase() : '';
  const mine = typeof item.owner === 'string' && item.owner.toLowerCase() === accountOwner;
  const inventory = owned instanceof Set ? owned : new Set();
  return {
    ...item,
    mine,
    owned: mine || inventory.has('u:' + id)
  };
}

module.exports = { PAGE_SIZE, SLOT_KEYS, filterAvatarCatalog, decorateCatalogItem };
