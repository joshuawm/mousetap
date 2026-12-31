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

test("breakpoint edits replace the initial snapshot during boot and a queued restart", async () => {
  const { manager, instances } = fixture();
  const boot = manager.handle(start, python);
  const edit = { ...start, cmd: "setBreakpoints", payload: { breakpoints: [5] } };
  await manager.handle(edit);
  await boot;
  const [adapter] = instances;
  assert.deepEqual(adapter.commands[0].breakpoints, [5]);
  adapter.onEvent({ event: "stopped" });
  await manager.handle({ ...start, runId: "next" }, python);
  await manager.handle({ ...edit, runId: "next", payload: { breakpoints: [] } });
  await manager.handle(edit);
  adapter.onEvent({ event: "cancelled" });
  assert.deepEqual(adapter.commands.map(command => command.cmd), ["start", "stop", "start"]);
  assert.deepEqual(adapter.commands.at(-1).breakpoints, []);
  await manager.close();
});

test("resume-only guests coalesce breakpoint changes without disturbing inspection", async () => {
  const { manager, instances } = fixture();
  const php = profiles.full.find(spec => spec.id === "php");
  await manager.handle(start, php);
  const [adapter] = instances;
  adapter.onEvent({ event: "stopped" });
  const paused = { ...start, pauseId: 1 };
  for (const breakpoints of [[8], []]) {
    await manager.handle({ ...paused, cmd: "setBreakpoints", payload: { breakpoints } });
  }
  await manager.handle({ ...paused, cmd: "eval", payload: { expr: "$value" } });
  await manager.handle({ ...paused, cmd: "continue", payload: {} });
  assert.deepEqual(adapter.commands.slice(1), [{ cmd: "eval", expr: "$value" }, { cmd: "continue", breakpoints: [] }]);
  await manager.close();
});

test("JVM restart during compilation skips stale execution and keeps the compiler", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { manager, instances } = fixture();
  const kotlin = profiles.full.find(spec => spec.id === "kotlin");
  const first = { ...start, payload: { language: "kotlin", code: "first" } };
  await manager.handle(first, kotlin);
  const [adapter] = instances;
  const next = { ...first, runId: "next", payload: { ...first.payload, code: "second" } };
  await manager.handle(next, kotlin);
  context.mock.timers.tick(15_000);
  assert.equal(adapter.disposed, false);
  adapter.onEvent({ event: "prepared" });
  await manager.handle({ ...next, cmd: "setBreakpoints", payload: { breakpoints: [7] } });
  adapter.onEvent({ event: "prepared" });
  assert.deepEqual(adapter.commands, [
    { ...first.payload, cmd: "start", prepareOnly: true },
    { ...next.payload, cmd: "start", prepareOnly: true },
    { ...next.payload, cmd: "start", breakpoints: [7] },
  ]);
  assert.equal(instances.length, 1);
  await manager.close();
});

test("stopping a JVM compile never executes the cancelled code, even on compile failure", async () => {
  for (const event of [{ event: "prepared" }, { event: "exited", error: "compile failed" }]) {
    const { manager, instances, events } = fixture();
    const java = profiles.store.find(spec => spec.id === "java");
    await manager.handle(start, java);
    await manager.handle({ ...start, cmd: "stop" });
    instances[0].onEvent(event);
    assert.deepEqual(events.map(message => message.event.event), ["cancelled"]);
    assert.equal(instances[0].commands.length, 1);
    assert.equal(instances[0].disposed, false);
    await manager.close();
  }
});

test("Dart restarts reuse compilation and interrupt only the running worker", async () => {
  const { manager, instances } = fixture();
  const dart = profiles.full.find(spec => spec.id === "dart");
  const first = { ...start, payload: { language: "dart", code: "same", testCase: "0" } };
  await manager.handle(first, dart);
  const [adapter] = instances;
  await manager.handle({ ...first, runId: "retry" }, dart);
  assert.deepEqual(adapter.commands, [{ ...first.payload, cmd: "start", prepareOnly: true }]);
  adapter.onEvent({ event: "prepared" });
  assert.deepEqual(adapter.commands[1], adapter.commands[0]);
  adapter.onEvent({ event: "prepared" });
  assert.deepEqual(adapter.commands[2], { ...first.payload, cmd: "start" });
  const next = { ...first, runId: "new-input", payload: { ...first.payload, testCase: "41" } };
  await manager.handle(next, dart);
  assert.deepEqual(adapter.commands[3], { cmd: "stop" });
  adapter.onEvent({ event: "cancelled" });
  adapter.onEvent({ event: "prepared" });
  assert.deepEqual(adapter.commands.at(-1), { ...next.payload, cmd: "start" });
  assert.equal(instances.length, 1);
  await manager.close();
});

test("restart waits for stop acknowledgement and rejects stale commands and replies", async () => {
  const { manager, instances, events } = fixture();
  await manager.handle(start, python);
  const [adapter] = instances;
  const previous = adapter.onEvent;
  previous({ event: "stopped" });
  await manager.handle({ ...start, pauseId: 1, cmd: "eval" });
  await manager.handle({ ...start, runId: "second" }, python);
  previous({ event: "evalResult" });
  previous({ event: "exited" });
  previous({ event: "stopped" });
  await manager.handle({ ...start, cmd: "quit" });
  assert.deepEqual(adapter.commands.map(command => command.cmd), ["start", "eval", "stop"]);
  previous({ event: "cancelled" });
  previous({ event: "exited" });
  adapter.onEvent({ event: "stopped" });
  assert.deepEqual(adapter.commands.map(command => command.cmd), ["start", "eval", "stop", "start"]);
  assert.deepEqual(events.map(message => [message.runId, message.event.event, message.pauseId]), [
    ["first", "stopped", 1], ["second", "reused", 0], ["second", "stopped", 1],
  ]);
  assert.equal(instances.length, 1);
  assert.equal(adapter.disposed, false);
  await manager.close();
  assert.equal(adapter.disposed, true);
});

test("stop and quit preserve a confirmed runtime for five minutes, including across a restart", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { manager, instances, events } = fixture();
  await manager.handle(start, python);
  const [adapter] = instances;
  await manager.handle({ ...start, cmd: "stop" });
  assert.equal(adapter.commands.at(-1).cmd, "stop");
  assert.equal(events.length, 0);
  adapter.onEvent({ event: "cancelled" });
  assert.equal(events.at(-1).event.event, "cancelled");
  await manager.handle({ ...start, cmd: "quit" });
  context.mock.timers.tick(299_999);
  assert.equal(adapter.disposed, false);
  await manager.handle({ ...start, runId: "next" }, python);
  context.mock.timers.tick(1);
  assert.equal(adapter.disposed, false);
  adapter.onEvent({ event: "exited" });
  context.mock.timers.tick(300_000);
  assert.equal(adapter.disposed, true);
  assert.equal(instances.length, 1);
});

test("repeated stops share a single handshake and acknowledge each request", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  for (const runId of [start.runId, "queued"]) {
    const { manager, instances, events } = fixture();
    await manager.handle(start, python);
    if (runId !== start.runId) await manager.handle({ ...start, runId }, python);
    await manager.handle({ ...start, runId, cmd: "stop", requestId: 2 });
    await manager.handle({ ...start, runId, cmd: "quit", requestId: 3 });
    assert.equal(events.length, 0);
    if (runId === start.runId) instances[0].onEvent({ event: "cancelled" });
    else context.mock.timers.tick(2_000);
    assert.deepEqual(instances[0].commands.map(command => command.cmd), ["start", "stop"]);
    assert.deepEqual(events.map(reply => [reply.runId, reply.requestId, reply.event.event]), [
      [runId, 2, "cancelled"], [runId, 3, "cancelled"],
    ]);
    await manager.close();
  }
});

test("a non-interruptible guest stops on the next pause or finishes without a queued stop", async () => {
  const { manager, instances } = fixture();
  const ruby = profiles.full.find(spec => spec.id === "ruby");
  await manager.handle(start, ruby);
  const [adapter] = instances;
  await manager.handle({ ...start, cmd: "stop" });
  assert.equal(adapter.commands.length, 1);
  adapter.onEvent({ event: "stopped" });
  assert.equal(adapter.commands.at(-1).cmd, "stop");
  adapter.onEvent({ event: "cancelled" });
  await manager.handle({ ...start, runId: "second" }, ruby);
  await manager.handle({ ...start, runId: "third" }, ruby);
  adapter.onEvent({ event: "exited" });
  assert.deepEqual(adapter.commands.map(command => command.cmd), ["start", "stop", "start", "start"]);
  assert.equal(instances.length, 1);
  await manager.close();
});

test("stop timeout or adapter failure starts only the latest queued run on a fresh VM", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  for (const reason of ["timeout", "error", "write"]) {
    const { manager, instances, events } = fixture();
    await manager.handle(start, python);
    const [adapter] = instances;
    await manager.handle({ ...start, runId: "second" }, python);
    await manager.handle({ ...start, runId: "third" }, python);
    if (reason === "timeout") context.mock.timers.tick(2_000);
    else if (reason === "error") adapter.onEvent({ event: "error" });
    else {
      adapter.onEvent({ event: "cancelled" });
      adapter.send = async () => { throw new Error("broken transport"); };
      await manager.handle({ ...start, runId: "fourth" }, python);
    }
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(adapter.disposed, true);
    assert.equal(instances.length, 2);
    adapter.onEvent({ event: "cancelled" });
    instances[1].onEvent({ event: "stopped" });
    assert.equal(events.at(-1).runId, reason === "write" ? "fourth" : "third");
    assert.equal(instances[1].commands.length, 1);
    await manager.close();
  }
});

test("cancelling a queued restart or disconnecting never resurrects a run", async () => {
  const { manager, instances, events } = fixture();
  await manager.handle(start, python);
  await manager.handle({ ...start, runId: "second" }, python);
  await manager.handle({ ...start, runId: "second", cmd: "stop" });
  instances[0].onEvent({ event: "cancelled" });
  assert.equal(events.at(-1).runId, "second");
  assert.equal(instances[0].commands.length, 2);
  await manager.handle(start, python);
  await manager.handle({ ...start, runId: "third" }, python);
  await manager.close();
  instances[0].onEvent({ event: "cancelled" });
  assert.equal(instances.length, 1);
  assert.equal(instances[0].disposed, true);
  assert.equal(instances[0].commands.length, 4);
});

test("switching runtime groups acknowledges pending stops without starting the queued run", async context => {
  const { manager, instances, events } = fixture();
  context.after(() => manager.close());
  const ruby = profiles.full.find(spec => spec.id === "ruby");
  await manager.handle(start, python);
  const [previous] = instances;
  await manager.handle({ ...start, cmd: "stop", requestId: 2 });
  await manager.handle({ ...start, cmd: "quit", requestId: 3 });
  await manager.handle({ ...start, runId: "queued", requestId: 4 }, python);
  await manager.handle({ ...start, runId: "ruby", requestId: 5, payload: { language: "ruby" } }, ruby);
  previous.onEvent({ event: "cancelled" });
  instances[1].onEvent({ event: "exited" });
  assert.equal(previous.disposed, true);
  assert.equal(instances.length, 2);
  assert.deepEqual(previous.commands.map(command => command.cmd), ["start", "stop"]);
  assert.deepEqual(events.map(reply => [reply.runId, reply.requestId, reply.event.event]), [
    ["first", 2, "cancelled"], ["first", 3, "cancelled"], ["ruby", 5, "exited"],
  ]);
});

test("language changes and disposable CDP targets release the old adapter", async () => {
  const { manager, instances } = fixture();
  const javascript = profiles.full.find(spec => spec.id === "javascript");
  await manager.handle(start, python);
  await manager.handle({ ...start, cmd: "stop" });
  await manager.handle({ ...start, runId: "next" }, javascript);
  assert.equal(instances[0].disposed, true);
  await manager.handle({ ...start, runId: "next", cmd: "stop" });
  assert.equal(instances[1].disposed, true);
  await manager.close();
});

test("evaluation and expansion can share a runtime request number", async () => {
  const { manager, instances, events } = fixture();
  await manager.handle(start, python);
  const emit = instances[0].onEvent;
  emit({ event: "stopped" });
  const paused = { ...start, pauseId: 1 };
  await manager.handle({ ...paused, requestId: 2, cmd: "expand", payload: { reqId: 7, ref: 3 } });
  await manager.handle({ ...paused, requestId: 3, cmd: "eval", payload: { expr: "a" } });
  emit({ event: "evalResult", reqId: 7 });
  emit({ event: "expandResult", reqId: 7, ref: 3 });
  assert.deepEqual(events.slice(1).map(({ requestId, event }) => [requestId, event.event]), [
    [3, "evalResult"], [2, "expandResult"],
  ]);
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
