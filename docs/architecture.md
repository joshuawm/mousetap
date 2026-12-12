# Architecture and maintenance

`content.js` reads Monaco through `page_bridge.js`. A missing buffer fails
the run. `native_ui.js` owns the page UI. The action opens that same UI.
`background.js` assigns a session per content port. CDP runs there; other
commands cross an offscreen port. Both hosts use `src/core/session.ts`. A port
disconnect invalidates sessions. Offscreen permits two simultaneous runtimes,
evicts idle guests first and releases completed reusable guests after 60 seconds.
Active Stop disposes the runtime, terminating the Go worker or killing the VM.
Only completed runs allow warm reuse.

## Protocol v1

The client sends `cmd`, `payload`, `runId`, `pauseId` and `requestId`.
The router adds `sessionId`. Start creates a new run. Stopped increments the
pause number. Step and Continue invalidate inspection until the next pause.
Eval replies follow request order; Expand echoes `reqId`. Stale run callbacks
and stale pause replies are dropped. Events carry `type: EVENT` and `event`.
The guest wire format remains newline-delimited JSON, not the Chrome envelope.
`src/protocol/problem_spec.js` normalizes function calls across backends.
`capabilities.callPlan` indicates native plan consumption. For other guests and
Go, `legacyFunctionCommand` projects one function call onto the original
metadata and raw input lines so long integers avoid a JS number round trip.
This bridge does not implement design problems or native plan execution.
`src/protocol/dval.js` defines the tagged local and inspection value contract.

## Runtime upgrades

The lock identifies the SDK source commit and exact binary inputs by hash,
not the provenance of the kernel build or a bit-reproducible snapshot recipe.
The lock command trusts local files. Review every changed digest.

1. Update the SDK checkout and supply a compatible `assets/unkernel.wasm`.
2. Rebuild affected images and compilers. To convert original 8-byte stub
   images only, back up `assets/`, then run `node scripts/migrate-images.mjs`
   with `fsck.erofs` and `mkfs.erofs` on PATH. It replaces C++, Rust and Swift
   images in place, one at a time. Compiler IDs must match the registry.
3. Run `npm run runtime:snapshot -- cpp rust swift` or select affected groups.
   Rebuild a snapshot whenever its image, kernel or daemon changes.
4. Run compiler verifiers and review `npm run assets:lock` output. Build both
   profiles and run browser tests. Publish matching assets separately only
   after reviewing redistribution terms.
