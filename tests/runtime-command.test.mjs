import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runtimeCommand } from "../src/protocol/runtime_command.js";
import { languages } from "../src/core/registry.ts";

test("function calls preserve raw long inputs, names and parameter order", () => {
  const metaData = {
    name: "answer",
    params: [{ name: "first", type: "long" }, { name: "second", type: "integer[]" }],
    return: { type: "long" },
  };
  const command = {
    cmd: "start", language: "c", code: "", metaData: JSON.stringify(metaData),
    testCase: " 9223372036854775807\n\n[1, 2]\n17", breakpoints: [3],
  };
  assert.deepEqual(runtimeCommand(command), {
    ...command, metaData, testCase: "9223372036854775807\n[1, 2]",
  });
});

test("runtime adapters leave inspection commands untouched", () => {
  const command = { cmd: "expand", reqId: 7, ref: 3 };
  assert.equal(runtimeCommand(command), command);
});

test("the design corpus preserves constructors, void returns and string arguments", () => {
  const corpus = JSON.parse(readFileSync(new URL("../compat/plan_cases.json", import.meta.url)));
  const designs = corpus.cases.filter(item => item.metaData?.systemdesign);
  assert.ok(designs.length >= 3);
  for (const { metaData, testCase, expect } of designs) {
    const command = runtimeCommand({ cmd: "start", language: "go", metaData: JSON.stringify(metaData), testCase });
    const { className, calls } = command.metaData.design;
    const [names, values] = testCase.split("\n").map(line => JSON.parse(line));
    assert.equal(className, names[0]);
    assert.deepEqual(calls.map(call => call.method), names);
    assert.deepEqual(calls.map(call => call.args.map(arg => JSON.parse(arg.raw))), values);
    assert.deepEqual(calls.map(call => call.returns === "void"), expect.value.map(value => value === null));
  }
});

test("design drivers receive ordered typed calls without rounding longs", () => {
  const command = {
    cmd: "start",
    metaData: { classname: "Counter", constructor: { params: [] }, methods: [
      { name: "add", params: [{ type: "long" }], return: { type: "void" } },
    ] },
    testCase: '["Counter","add"]\n[[],[9223372036854775807]]',
  };
  for (const { id, backend } of languages) {
    if (backend === "cdp") continue;
    const payload = runtimeCommand({ ...command, language: id });
    if (["cpp", "python", "java"].includes(id)) {
      assert.equal(payload.plan.kind, "design");
      assert.equal(payload.plan.inputLines[1], "[[],[9223372036854775807]]");
    } else {
      assert.deepEqual(payload.metaData.design.calls, [
        { method: "Counter", ctor: true, args: [], returns: "void" },
        { method: "add", ctor: false, args: [{ type: "long", raw: "9223372036854775807" }], returns: "void" },
      ]);
    }
  }
  assert.throws(() => runtimeCommand({ ...command, testCase: '["Counter","add"]\n[[],[]]' }), /argument count/);
  assert.throws(() => runtimeCommand({ ...command, testCase: "[]\n[]" }), /first call/);
});
