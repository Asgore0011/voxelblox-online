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

- `avatar.catalog`: `scope` = `all`, `mine`, or `owned`; optional `slot`, `q`, `sort` (`recent`, `popular`, `name`) and zero-based `page`.
- `avatar.outfit.list`: returns saved outfits (maximum 12).
- `avatar.outfit.save`: `name` creates a preset; include its `id` to overwrite.
- `avatar.outfit.apply`: `id` applies a saved preset after ownership/availability checks.
- `avatar.outfit.delete`: `id` deletes a saved preset.

The existing `shop` and `body.set` commands remain supported for clients that update individual slots or body colors.

## Integration status

These server routes are implemented and covered by the server test suite. This document is the contract for the native client; it does not claim that the Android Avatar screen has already been wired to send these messages.
