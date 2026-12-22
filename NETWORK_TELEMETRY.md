# Multiplayer network quality telemetry

The room `peers` event keeps its existing `peer` and `presence` fields and adds an optional `network` object for each connected player:

```json
{
  "peer": "p12",
  "presence": { "x": 1, "y": 0.5, "z": 2, "r": 0 },
  "network": {
    "rttMs": 48,
    "quality": "good",
    "ageMs": 120,
    "samples": 5
  }
}
```

- `rttMs` is the smoothed WebSocket ping/pong round-trip time in milliseconds.
- `quality` is `good` (up to 120 ms), `fair` (121–300 ms), `poor` (over 300 ms), or `unknown` when no recent sample is available.
- `ageMs` is the age of the latest accepted sample; it becomes `null` after 75 seconds.
- `samples` is the number of accepted samples, capped at one million.

Samples use an exponentially weighted moving average (25% new sample) so transient spikes do not make the indicator flicker. The server sends a fresh room snapshot after each heartbeat response. Existing clients can ignore the additional field; clients that implement a network indicator can use it without changing their movement protocol.

This measures the WebSocket connection, not the WebRTC media path. Voice media quality still needs a client-side WebRTC stats collector.
