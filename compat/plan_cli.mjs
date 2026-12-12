#!/usr/bin/env node
// Build call plans with src/protocol/problem_spec.js for non-JS test drivers.
// stdin: JSON array of {metaData, testCase}; stdout: JSON array of
// {plan} | {error, unsupported}.
import { buildCallPlan } from "../src/protocol/problem_spec.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const out = JSON.parse(input).map(({ metaData, testCase }) => {
  try {
    return { plan: buildCallPlan(metaData, testCase) };
  } catch (err) {
    return { error: err.message, unsupported: Boolean(err.unsupported) };
  }
});
process.stdout.write(JSON.stringify(out));
