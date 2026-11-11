# Ray 120 sequence-counter repair

The BLE sender previously picked a random sequence at each startup and wrapped
at 24 bits. Bluetooth Mesh receivers can reject a lower sequence as a replay.
Homebridge's HTTP success only meant a packet was sent, not that the LED changed.

The sender now reserves sequence blocks durably before sending. A restart skips
unused numbers from the prior reservation. A network/source-specific OS lock
prevents two local senders from interleaving reserved blocks. The sequence never
rewinds or wraps, including when the observed IV index changes.

## Validation

Run `node --import tsx --test tests/mesh-sequence.test.mjs`.

Tests use temporary state and fake mesh keys. They do not contact lights.
Coverage includes restart, crash, competing owners, corrupt/missing checkpoints,
failed writes, exhaustion, and integration of proxy/application packet allocation.

## Local runtime state

State lives outside the repository under `~/.amaran-ble-control/sequences/`.
Filenames identify the network using a SHA-256 digest, not the mesh key itself.
Do not delete, restore an older copy of, or move the sequence state aside.
The separate initialization marker makes a missing checkpoint fail closed.

On macOS, the built-in `lockf` helper locks an inherited descriptor held open by
Node. The kernel releases that lock if Node exits or is killed. Linux uses
`flock`; that route has not been validated on this Mac. Other platforms fail
closed until a supported OS lock is implemented. Disconnecting Bluetooth does
not release ownership; create only one controller for this network/source per
process lifetime.

The first migration starts at 16,000,000, above the old random startup range.
Before migration, stop every legacy sender and verify the latest observed
sequence is below that floor. Legacy senders do not take this lock and could
increment beyond their startup range. `MESH_SEQ` may raise this floor, never
lower an existing checkpoint.
There are 777,216 values from that floor through the 24-bit maximum. Startup
reserves 256-number blocks, so restarts deliberately sacrifice unused values.
Exhaustion stops sends. Do not work around it by wrapping, resetting the
checkpoint, or manually changing the IV index. Use the proper mesh IV Update
or reprovisioning workflow.

The lock covers local Node senders only. Another Mac, the official amaran app,
or an ESP32 using the same network/source address must not independently send
with a separate counter. That requires unique provisioned source addresses or
a coordinated allocator, not a file lock on one Mac.

## Scope and remaining checks

On 11 November 2026, the owner confirmed that the Ray 120 responded to its
Stream Deck control after this repair. The service was also changed locally
to run Node directly under launchd, avoiding orphaned npm/tsx child processes.
Exactly one daemon was running after the restart.

This is validation on the existing local setup, not a claim of compatibility
with every firmware or mesh configuration. No credentials, mesh keys, device
pairings, source addresses, or network permissions were changed.
