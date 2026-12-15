# Architecture and maintenance

`content.js` reads Monaco through `page_bridge.js`. A missing buffer fails
the run. `native_ui.js` owns the page UI. The action opens that same UI.
`background.js` assigns a session per content port. CDP runs there; other
commands cross an offscreen port. Both hosts use `src/core/session.ts`. A port
disconnect invalidates sessions. Changing the problem disconnects the content
port. Offscreen permits two simultaneous runtimes, evicts idle guests first
and releases reusable runtimes after five idle minutes.

## Run and runtime lifetimes

Stop (`stop`, or `quit` from older clients) ends the current run. Restart queues
the latest start for the same runtime group while the previous run stops.
After a normal `exited` or a confirmed stop, the next start reuses the adapter
and emits `reused`. This preserves the VM, daemon and any compiler caches.
The new run has its own pause counter and inspection requests.

Python and Ruby fork a worker per run from the preloaded guest daemon.
Only the active process reads protocol input. The worker inherits any bytes
read ahead by the parent, then returns its unread bytes through a pipe.
The parent replaces its copy before reading the next command. Python polls
for breakpoint edits on the first traced line and periodically during execution.
The worker queues inspection and step or continue commands until a pause.
Stop and restart bypass this queue. Unused pause commands expire with the worker.

Java, Kotlin and Scala keep one compilation and open a new class loader
per execution. Java includes the generated Node shape in the cache key.
The C harness embeds arguments in the generated source, so its binary key
includes that source. C++ function arguments are read from a per-run file.

Dart keeps one loader isolate alive for the last generated program. The
source includes the user code, argument types and design call sequence.
Each run passes input values to a fresh worker in the loader's isolate group.
Workers share compiled code and have independent static fields. Each worker
uses its own port for output, results, errors and exit notifications. Stop
kills the worker and waits for its exit before acknowledging cancellation.
After receiving a result, the daemon waits up to five seconds for the worker
to finish so it can collect delayed output. If timers keep the worker alive,
the daemon kills it and confirms exit before reporting the saved result and output.
An exception during a debug command ends that run. If the daemon cannot
confirm worker exit within five seconds of killing it, it reports a runtime
error so the manager discards the VM. Snapshot warmup discards its loader
and generated source before saving the VM.

For `prepareBeforeRun` guests the manager first sends `start` with
`prepareOnly`. The daemon compiles on a cache miss and replies `prepared`
without invoking user code. The manager sends the executable `start` only
if the run is still current. A stop during this phase allows up to 60 seconds
for preparation to finish. A queued restart can then reuse the result.

All reusable backends accept `stop` at a breakpoint. Python, Java, Dart, Go and
the GDB guests also accept it during execution (`stopWhileRunning`). Other
backends can finish or reach a breakpoint while a stop is pending. Once
`stop` has been sent, the manager discards old events, including `exited`,
until the backend sends `cancelled` after cleanup. A guest's own `quit`
command can shut down its daemon and is never used for this handshake.
Repeated stop requests share the same handshake and each receive a reply.
When a new start switches runtime groups, the manager discards any queued
restart and acknowledges pending stops before starting the new runtime.

An error or two seconds without confirmation during execution discards the runtime. A queued
restart then creates a fresh adapter. Stop during initialization, switching
runtime groups, and closing the session also release the adapter. CDP targets
are disposable. Test both profiles with `python3 audit_languages.py --lifecycle`
and `python3 audit_languages.py --lifecycle --profile store`.

## Protocol v1

The client sends `cmd`, `payload`, `runId`, `pauseId` and `requestId`.
The router adds `sessionId`. Start creates a new run. Stopped increments the
pause number. Step and Continue invalidate inspection until the next pause.
Eval replies follow request order; Expand echoes `reqId`. Stale run callbacks
and stale pause replies are dropped. Events carry `type: EVENT` and `event`.
The guest wire format remains newline-delimited JSON, not the Chrome envelope.
Breakpoint edits replace pending start data during initialization, compilation
and queued restarts. Guests with `breakpointsOnResume` consume the latest list
on the next step or continue. Others receive `setBreakpoints` directly.
The UI appends stdout deltas. `stdoutSnapshot` marks cumulative output on
every event for GDB and Go, and on exit for Python and Java.

`src/protocol/problem_spec.js` normalizes function and design calls.
`capabilities.callPlan` means both kinds can run, not that every backend uses
the same wire encoding. CDP, Python, Java and C++ use the full plan. For the
other backends `src/protocol/runtime_command.js` sends function metadata and
raw input lines, or `metaData.design` containing a class name and an ordered
list of calls. Each argument carries a type and raw JSON so large integers
survive transport. The driver constructs a fresh instance per run, invokes
methods in order, and emits one result per operation (null for constructors
and void calls). The type limits of each language harness still apply.

Go uses `Constructor` and exported methods, C uses `nameCreate`, `nameMethod`
and optional `nameFree`, Rust uses `new` and snake_case methods. Erlang and
Elixir call `init` or `constructor` and snake_case functions in one worker
process per run. Racket uses `name%` classes and kebab-case public methods.
The compiled C, Swift, Rust and Dart drivers generate code per call sequence;
very long inputs can increase compile time and memory use.

Collection previews use pause-scoped references.
`expand` reads a page from the stopped runtime, not from the preview.
`src/protocol/dval.js` defines the tagged local and inspection value contract.

With matching local assets and SDK, run `bash go/build.sh` and
`npm run test:design` to exercise the compact-plan backends and Python.
Run `npm run test:design -- python ruby dart` for batched commands across
forks and Dart recovery after cancellation or a failed command.
`GO_DEBUG` overrides the native
Go test binary. The suite tests method breakpoints, state changes, fresh
construction on reuse and paged inspection on the non-GDB backends.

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
