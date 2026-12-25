# Room physics, ordering and reconnect recovery

This document describes the server-authoritative room movement path. It is an implementation note, not a claim of full deterministic rollback or complete physics simulation.

## Accepted movement

- The server derives velocity from position deltas and server timestamps; client velocity fields are ignored.
- Horizontal and vertical movement are capped before acceptance.
- A jump can start only from a prior server-accepted grounded state. Releasing the jump input does not cancel the accepted airborne arc.
- Saved Studio place geometry is checked for support, wall/side collision, ceilings and landing contacts.
- Peer capsules are separated after place collision, then place collision is checked again to prevent peer correction from pushing a player into saved geometry.
- Grounded state is server-derived from support contacts, not trusted from a client hint.

## Ordered presence frames

New clients may include a non-negative integer `q` on each presence packet. Once a socket starts sending `q`, the server accepts only strictly increasing values. Duplicate, older, malformed and out-of-range values are rejected. A legacy socket that has not opted into `q` remains compatible with older clients that omit the field. The sequence counter is scoped to a socket/join session and restarts after reconnect.

The native client patch appends a monotonic sequence to its existing kinematic presence payload. Native remote-player replication also retains the last accepted sequence and refuses to interpolate from an older or duplicate peer snapshot.

## Reconnect checkpoint

The server keeps the last accepted grounded position for each active room connection. If a socket disconnects while airborne, the reconnect snapshot uses that latest grounded checkpoint instead of the mid-air position. If the disconnect frame is itself grounded, the current grounded frame is preferred. In either case, transient velocity, jump and grounded hints are cleared on restore; the next presence frame must establish the new live state again.

This is checkpoint rollback for disconnect recovery. It is not yet a full rollback/replay system for unacknowledged input frames, nor does it rewind other players or replay deterministic simulation ticks.

## Regression tests

Run:

```sh
npm test
node --check server.js
```

The room physics suite covers movement caps, jump gating, support/landing/ceiling resolution, peer separation, saved-place geometry, stale frame ordering and reconnect from the last grounded checkpoint.
