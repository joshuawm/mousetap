import test from "node:test";
import assert from "node:assert/strict";
import { legacyFunctionCommand } from "../src/protocol/problem_spec.js";

test("legacy calls preserve raw long inputs, names and parameter order", () => {
  const metaData = {
    name: "answer",
    params: [{ name: "first", type: "long" }, { name: "second", type: "integer[]" }],
    return: { type: "long" },
  };
  const command = {
    cmd: "start", language: "c", metaData: JSON.stringify(metaData),
    testCase: " 9223372036854775807\n\n[1, 2]\n17", breakpoints: [3],
  };
  assert.deepEqual(legacyFunctionCommand(command), {
    ...command, metaData, testCase: "9223372036854775807\n[1, 2]",
  });
});

test("legacy adapters leave inspection commands untouched", () => {
  const command = { cmd: "expand", reqId: 7, ref: 3 };
  assert.equal(legacyFunctionCommand(command), command);
});

test("legacy runtimes reject design problems before invoking the harness", () => {
  assert.throws(() => legacyFunctionCommand({
    cmd: "start",
    metaData: { systemdesign: true, classname: "Counter", constructor: { params: [] }, methods: [] },
    testCase: '["Counter"]\n[[]]',
  }), /function problems only/);
});
