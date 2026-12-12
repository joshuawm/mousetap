# Contributing

Run `npm test` before submitting changes. For a new language, add a definition
in `src/core/registry.ts`, including aliases, runtime group, capabilities and guest
dependencies. Keep language-specific harnesses beside their daemon. Test a
breakpoint, locals, continuation, return value and cancellation. Do not
advertise CallPlan or expansion until the daemon implements it.

Regenerate affected assets and snapshots as described in `docs/architecture.md`.
Keep experiments in `research/` and generated binaries out of Git. Review the
Store selection separately from Full support.
