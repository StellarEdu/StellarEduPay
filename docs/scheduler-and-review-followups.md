# Scheduler and merge safeguards

- #2036 is already implemented: session revocation is implemented in `sessionStore.revokeAllUserTokens`; keep the controller and store contract in sync.
- Scheduler loops still need a shared lifecycle with jitter, overlap protection, and run history.
- Protect the default branch with required human review and disable automatic conflict-resolution merges in repository settings. These are host-side settings and cannot be enforced by this repository alone.
