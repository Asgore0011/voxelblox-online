# Native Avatar API contract

The native Avatar page can use these authenticated WebSocket message types. The server validates every request; client-side inventory or appearance values are never trusted.

## Read and update the equipped appearance

- `avatar.state.get` returns the current `eq` and `body` state plus the saved-outfit limit.
- `avatar.state.set` atomically replaces both fields. Send the full state:

```json
{
  "eq": {
    "shirt": "blue",
    "pants": "black",
    "hair": "brown",
    "hc": "#6b432a"
  },
  "body": {
    "rig": "m",
    "c": {
      "head": "#d9a57c",
      "torso": "#d9a57c",
      "armL": "#d9a57c",
      "armR": "#d9a57c",
      "legL": "#d9a57c",
      "legR": "#d9a57c"
    }
  }
}
```

Set a slot to `null` (or an empty string) to clear it. A missing slot in the submitted complete state is also cleared. The server rejects unknown slots, invalid colors, invalid rigs, unavailable items, items in the wrong slot, and simultaneous hat/face-accessory equipment. The update is all-or-nothing.

## Catalogue and saved outfits

- `avatar.catalog`: `scope` = `all`, `mine`, or `owned`; optional `slot`, `q`, `sort` (`recent`, `popular`, `name`) and zero-based `page`. Each returned entry also has server-derived `mine` and `owned` booleans. The response also includes the authenticated account's current `coins` balance, for display alongside item prices. The response exposes only these ownership flags and the balance in addition to public item fields; private moderation metadata is not included.
- `avatar.outfit.list`: returns saved outfits (maximum 12).
- `avatar.outfit.save`: `name` creates a preset; include its `id` to overwrite.
- `avatar.outfit.apply`: `id` applies a saved preset after ownership/availability checks.
- `avatar.outfit.delete`: `id` deletes a saved preset.

The existing `shop` and `body.set` commands remain supported for clients that update individual slots or body colors.

## Integration status

These server routes are implemented and covered by the server test suite. The native repository contains `tools/apply-native-avatar-sync.py` and `tools/apply-native-avatar-catalog.py`. The native gameplay build invokes the catalog patch after the navigation migration. That patch requests the account appearance and saved-outfit list, syncs the existing body-colour controls through `avatar.state.get/set`, and adds named save, previous/next selection across the full saved-outfit list, apply and delete controls using `avatar.outfit.list/save/apply/delete`. The catalog patch adds a native subpage with paged item browsing, slot filters (hair, hats, accessories, shirts and pants), scope filters (all, mine, owned), sorting (recent, popular, name), search by item name or creator using `q`, server-owned price/ownership labels, and a server-validated buy/equip action. Search controls, item model previews and rendering equipped custom meshes are still outstanding. The native Avatar page now cycles the full saved-outfit list and shows the selected name and position. Save selects the new preset; delete selects a remaining entry when available. The latest Android run (#449) failed before any job step (`runner_id=0` with no steps), so the native C++ integration has not yet been compiled or runtime-tested.
