'use strict';

const assert = require('node:assert/strict');
const { PAGE_SIZE, filterAvatarCatalog } = require('./avatar-catalog');

const items = {
  a: { name: 'Blue Hair', slot: 'hair', owner: 'alice', sales: 2, created: 100 },
  b: { name: 'Golden Hat', slot: 'hat', owner: 'bob', sales: 20, created: 80 },
  c: { name: 'Glasses', slot: 'acc', owner: 'alice', sales: 7, created: 120 },
  d: { name: 'Blue Shirt', slot: 'shirt', owner: 'bob', sales: 1, created: 130 },
  e: { name: 'Hidden Hat', slot: 'hat', owner: 'mallory', sales: 999, created: 140 },
  f: { name: 'Red Pants', slot: 'pants', owner: 'alice', sales: 3, created: 90 }
};
const isVisible = (item) => item.name !== 'Hidden Hat';
let result = filterAvatarCatalog(items, { isVisible });
assert.equal(result.total, 5);
assert.equal(result.ids[0], 'd');

result = filterAvatarCatalog(items, { slot: 'hat', q: 'gold', isVisible });
assert.deepEqual(result.ids, ['b']);
result = filterAvatarCatalog(items, { q: 'ALICE', scope: 'mine', ownerKey: 'alice', isVisible });
assert.deepEqual(new Set(result.ids), new Set(['a', 'c', 'f']));
result = filterAvatarCatalog(items, { scope: 'owned', owned: new Set(['u:b', 'u:d']), isVisible });
assert.deepEqual(new Set(result.ids), new Set(['b', 'd']));
result = filterAvatarCatalog(items, { scope: 'owned', owned: new Set(['u:e']), isVisible });
assert.deepEqual(result.ids, ['e'], 'owned hidden catalog entries remain visible to their owner');
result = filterAvatarCatalog(items, { sort: 'popular', isVisible });
assert.deepEqual(result.ids.slice(0, 3), ['b', 'c', 'f']);
result = filterAvatarCatalog(items, { sort: 'name', isVisible });
assert.equal(items[result.ids[0]].name, 'Blue Hair');

const many = {};
for (let i = 0; i < PAGE_SIZE + 3; i++) {
  many['i' + i] = { name: 'Item ' + i, slot: 'acc', owner: 'alice', sales: 0, created: i };
}
const page0 = filterAvatarCatalog(many, { page: 0, isVisible });
const page1 = filterAvatarCatalog(many, { page: 1, isVisible });
assert.equal(page0.ids.length, PAGE_SIZE);
assert.equal(page0.more, true);
assert.equal(page1.ids.length, 3);
assert.equal(page1.more, false);
assert.equal(filterAvatarCatalog(many, { page: -4 }).page, 0);
assert.equal(filterAvatarCatalog(many, { page: 500000 }).page, 100000);
console.log('Avatar catalog filtering tests passed');

const { decorateCatalogItem } = require('./avatar-catalog');
const baseItem = { name: 'Blue Shirt', slot: 'shirt', owner: 'Creator', price: 45 };
assert.deepEqual(decorateCatalogItem('shirt1', baseItem, 'player', new Set(['u:shirt1'])), {
  ...baseItem, mine: false, owned: true
});
assert.deepEqual(decorateCatalogItem('shirt2', { ...baseItem, owner: 'Player' }, 'player', new Set()), {
  ...baseItem, owner: 'Player', mine: true, owned: true
});
assert.deepEqual(decorateCatalogItem('shirt3', baseItem, 'player', new Set()), {
  ...baseItem, mine: false, owned: false
});
assert.equal(decorateCatalogItem('', baseItem, 'player', new Set()), null);
console.log('Avatar catalog ownership metadata tests passed');
