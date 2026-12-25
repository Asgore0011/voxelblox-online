# Avatar outfit presets

The online server stores up to 12 named avatar outfit presets per account. A preset contains only the currently equipped clothing/accessory slot values and the R6 body rig/palette. It does not duplicate item assets or grant ownership.

## WebSocket commands

- avatar.outfit.list — returns { outfits, max }.
- avatar.outfit.save — accepts { name } to create a preset or { id, name } to overwrite an existing preset with the current equipped avatar.
- avatar.outfit.apply — accepts { id } and returns the updated public account profile.
- avatar.outfit.delete — accepts { id } and returns the remaining presets.

The server generates preset IDs. Save/update names are trimmed and limited to 32 characters. The maximum is 12 presets per account.

## Security and consistency

Applying a preset never buys an item. Every item slot is revalidated against the account's current inventory, marketplace visibility, and item slot. Items that are no longer available or owned cause the apply operation to be rejected. Hair color and body colors must be valid hexadecimal colors. Headwear slots (hat and acc) cannot both be equipped because they share the same headwear slot.

Preset records are normalized when accounts load. Only known slots, bounded strings, valid rig values and valid colors are retained. The server persists preset updates through the existing account store.

## Client integration status

These commands are server-side API groundwork. The native Android Avatar page does not yet expose the outfit list/save/apply/delete controls; that requires connecting the native online response handlers and adding the wardrobe UI.

## Avatar accessory catalogue

The server also exposes avatar.catalog for the native Avatar page:

- Filters: slot (hair, hat, acc, shirt, pants), scope (all, mine, owned), and optional q search over item name and creator.
- Sort: recent (default), popular (sales count, then newest), or name.
- Pagination: page is zero-based; each response contains up to 48 items, plus more, total, page, and pageSize.
- Each item includes server-filtered public catalogue metadata. Use the existing shop command to equip/purchase; the server remains the authority for ownership and price.

Public catalogue entries hidden by moderation are excluded from scope=all, but a player's own and already-owned items remain visible in their private scopes.
