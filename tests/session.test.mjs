import test from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "../src/core/session.ts";
import { assetsFor, profiles } from "../src/core/registry.ts";
import { goWorkerAdapter } from "../src/adapters/go-worker-adapter.js";

const python = profiles.store.find(spec => spec.id === "python");
const start = { cmd: "start", sessionId: "tab", runId: "first", pauseId: 0, requestId: 1, payload: { language: "python" } };

function fixture() {
  const events = [];
  const instances = [];
  const manager = new SessionManager(async (spec, onEvent) => {
    const adapter = {
      onEvent, commands: [], disposed: false,
      async init() {},
      async send(command) { this.commands.push(command); },
      async dispose() { this.disposed = true; },
    };
    instances.push(adapter);
    return adapter;
  }, event => events.push(event), 1);
  return { manager, instances, events };
}

test("stop during preparation never sends start", async () => {
  const { manager, instances, events } = fixture();
  const pending = manager.handle(start, python);
  await manager.handle({ ...start, cmd: "quit" });
  await pending;
  assert.equal(instances[0].disposed, true);
  assert.deepEqual(instances[0].commands, []);
  assert.equal(events[0].event.event, "cancelled");
});

test("restart tears down the active VM and rejects stale commands and replies", async () => {
  const { manager, instances, events } = fixture();
  await manager.handle(start, python);
  await manager.handle({ ...start, runId: "second" }, python);
  instances[0].onEvent({ event: "stopped" });
  await manager.handle({ ...start, cmd: "quit" });
  assert.equal(instances[0].disposed, true);
  assert.equal(instances[1].disposed, false);
  assert.equal(events.length, 0);
  await manager.close();
});

test("pause-scoped inspector rejects late replies after stepping", async () => {
  const { manager, instances, events } = fixture();
  await manager.handle(start, python);
  const emit = instances[0].onEvent;
  emit({ event: "stopped" });
  await manager.handle({ ...start, pauseId: 1, cmd: "eval" });
  await manager.handle({ ...start, pauseId: 1, cmd: "expand", payload: { reqId: 7 } });
  await manager.handle({ ...start, pauseId: 1, cmd: "stepOver" });
  emit({ event: "stopped" });
  emit({ event: "evalResult" });
  emit({ event: "expandResult", reqId: 7 });
  await manager.handle({ ...start, pauseId: 2, cmd: "eval", requestId: 8 });
  emit({ event: "evalResult" });
  assert.deepEqual(events.map(message => message.pauseId), [1, 2, 2]);
  assert.equal(events.at(-1).requestId, 8);
  await manager.close();
});

test("active sessions cannot be evicted; completed guests are reusable and evictable", async () => {
  const { manager, instances, events } = fixture();
  await manager.handle(start, python);
  await manager.handle({ ...start, sessionId: "other" }, python);
  assert.match(events.at(-1).event.message, /limit/);
  instances[0].onEvent({ event: "exited" });
  await manager.handle({ ...start, runId: "second" }, python);
  assert.equal(instances.length, 1);
  instances[0].onEvent({ event: "exited" });
  await manager.handle({ ...start, sessionId: "other" }, python);
  assert.equal(instances[0].disposed, true);
  await manager.close();
});

test("registry aliases are unique and store assets exclude full-only toolchains", () => {
  const aliases = profiles.full.flatMap(spec => [spec.id, ...spec.aliases]);
  assert.equal(new Set(aliases).size, aliases.length);
  assert.equal(profiles.store.length, 7);
  const assets = assetsFor(profiles.store);
  assert.ok(!assets.includes("rustc.wasm.dr"));
  assert.deepEqual(assets.filter(name => name.endsWith(".erofs")), ["base-thin.erofs", "lang-cpp.erofs", "lang-java.erofs"]);
});

test("invalid Go design input exits only the run; worker failures still dispose the session", async () => {
  const go = profiles.store.find(spec => spec.id === "go");
  const events = [];
  const workers = [];
  const manager = new SessionManager(async (spec, emit) => {
    const worker = {
      commands: [], terminated: false,
      postMessage(payload) { this.commands.push(payload); },
      terminate() { this.terminated = true; },
    };
    workers.push(worker);
    return goWorkerAdapter(worker, emit);
  }, event => events.push(event));
  const payload = {
    language: "go", code: "", breakpoints: [],
    metaData: { classname: "Counter", constructor: { params: [{ type: "integer" }] }, methods: [] },
    testCase: '["Counter"]\n[[1]]',
  };
  try {
    await manager.handle({ ...start, payload }, go);
    const [worker] = workers;
    worker.onmessage({ data: { event: "exited", returnValue: [null] } });
    await manager.handle({ ...start, runId: "invalid", payload: { ...payload, testCase: '["Counter"]\n[[]]' } }, go);
    assert.equal(events.at(-1).runId, "invalid");
    assert.deepEqual(events.at(-1).event, {
      event: "exited", returnValue: null, stdout: "", error: "Wrong argument count for 'Counter'.",
    });
    assert.equal(worker.terminated, false);
    assert.equal(worker.commands.length, 1);
    await manager.handle({ ...start, runId: "retry", payload }, go);
    assert.equal(workers.length, 1);
    assert.equal(worker.commands.length, 2);
    worker.onmessage({ data: { event: "exited", returnValue: [null] } });
    assert.equal(events.at(-1).runId, "retry");
    worker.postMessage = () => { throw new Error("worker unavailable"); };
    await manager.handle({ ...start, runId: "broken", payload }, go);
    assert.equal(events.at(-1).event.event, "error");
    assert.equal(worker.terminated, true);
  } finally {
    await manager.close();
  }
});
