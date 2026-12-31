// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {
  dBool,
  dBytes,
  dChar,
  dEnum,
  dFloat,
  dFn,
  dInt,
  dList,
  dMap,
  dNull,
  dPtr,
  dRaw,
  dSeq,
  dSet,
  dStr,
  dStruct,
  dTree,
  dUnavail,
  isDVal,
  validateDVal,
  validateLocals,
} from "../src/protocol/dval.js";

test("DVal constructors produce valid DVal objects", () => {
  const sample = {
    n: dNull("nullptr"),
    b: dBool(true),
    i: dInt("9007199254740993", "i64"),
    f1: dFloat(3.14, "f64"),
    f2: dFloat(NaN),
    f3: dFloat(Infinity),
    f4: dFloat(-Infinity),
    c: dChar("a", 97, "char"),
    s: dStr("hello", { len: 10, trunc: true }),
    by: dBytes("deadbeef", 4, "Vec<u8>"),
    arr: dSeq([dInt(1), dInt(2)], { t: "vector<int>" }),
    tup: dSeq([dInt(1), dStr("x")], { sub: "tuple", t: "tuple" }),
    st: dSet([dInt(1), dInt(2)], { t: "HashSet" }),
    mp: dMap([[dSeq([dInt(1), dInt(2)], { sub: "tuple" }), dInt(42)]], { t: "dict" }),
    obj: dStruct("Pair", [["first", dInt(-1)], ["second", dInt(1)]]),
    en: dEnum("Some", { t: "Option<i32>", payload: dInt(7) }),
    p: dPtr("0x7fff00", { t: "int*", target: dInt(5) }),
    tr: dTree(dInt(4), [dInt(4), dInt(2), dInt(7), null, dInt(3)]),
    ls: dList(dInt(1), [dInt(1), dInt(2), dInt(3)], { cycleTo: 1 }),
    fn: dFn("helper"),
    uv: dUnavail("optimized out"),
    rw: dRaw("<opaque>"),
  };

  for (const [k, v] of Object.entries(sample)) {
    assert.equal(isDVal(v), true, `${k} should be isDVal`);
  }
  assert.deepEqual(validateLocals(sample), []);
});

test("validateDVal rejects malformed values", () => {
  assert.ok(validateDVal(null).length > 0);
  assert.ok(validateDVal(42).length > 0);
  assert.ok(validateDVal({ k: "bogus" }).length > 0);
  assert.ok(validateDVal({ k: "int", v: 123 }).length > 0);
  assert.ok(validateDVal({ k: "int", v: "12.5" }).length > 0);
  assert.ok(validateDVal({ k: "map", len: 1, entries: [["not-dval", dInt(1)]] }).length > 0);
  assert.ok(validateDVal({ k: "struct", t: "", fields: [] }).length > 0);
  assert.ok(validateDVal({ k: "seq", sub: "nope", len: 0, items: [] }).length > 0);
});

test("partial pages keep total lengths and list tails distinguish limits from cycles", () => {
  assert.deepEqual(validateDVal(dSeq([dInt(7)], { len: 642 })), []);
  assert.deepEqual(validateDVal(dStruct("Counter", [], { ref: 3, len: 65 })), []);
  assert.deepEqual(validateDVal(dList(dInt(1), [dInt(1)], { trunc: true })), []);
  for (const value of [
    dSeq([dInt(1)], { len: 0 }),
    dMap([], { len: 1.5 }),
    dSet([], { len: Number.MAX_SAFE_INTEGER + 1 }),
    dStruct("Counter", [["field", dInt(1)]], { len: 0 }),
    dList(dInt(1), [dInt(1)], { cycleTo: 1 }),
    dList(dInt(1), [dInt(1)], { cycleTo: 0, trunc: true }),
  ]) {
    assert.ok(validateDVal(value).length > 0);
  }
});
