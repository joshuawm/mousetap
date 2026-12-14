import { buildCallPlan } from "./problem_spec.js";

function typeName(type) {
  if (type.kind === "array") return `${typeName(type.of)}[]`;
  return type.name ?? type.kind;
}

function designCommand(plan) {
  const rawArgs = JSON.parse(plan.inputLines[1], (key, value, context) => {
    if (typeof value === "number" && !Number.isSafeInteger(value) && context?.source) {
      return JSON.rawJSON(context.source);
    }
    return value;
  });
  const calls = plan.calls.map(({ method, ctor, args, returns }, index) => {
    if (!/^[A-Za-z_]\w*$/.test(method)) throw new Error(`Invalid design identifier: ${method}`);
    return {
      method, ctor, returns: typeName(returns),
      args: args.map(({ type }, position) => ({
        type: typeName(type), raw: JSON.stringify(rawArgs[index][position]),
      })),
    };
  });
  return { className: plan.className, calls };
}

export function runtimeCommand(command) {
  if (command.cmd !== "start") return command;
  const { language, code, metaData, testCase, breakpoints } = command;
  const plan = buildCallPlan(metaData, testCase);
  const payload = { cmd: "start", code, metaData, testCase, breakpoints };
  if (command.prepareOnly) payload.prepareOnly = true;
  if (language === "cpp" || language === "c") payload.language = language;
  if (["python", "cpp", "java"].includes(language)) return { ...payload, plan };
  if (plan.kind === "design") {
    return { ...payload, metaData: { design: designCommand(plan) }, testCase: "" };
  }
  const metadata = typeof metaData === "string" ? JSON.parse(metaData) : metaData;
  payload.metaData = { ...metadata, name: plan.entry ?? metadata?.name };
  payload.testCase = plan.inputLines.join("\n");
  return payload;
}

export function sendRuntimeCommand(command, emit, write) {
  let payload;
  try {
    payload = runtimeCommand(command);
  } catch (error) {
    emit({ event: "exited", returnValue: null, stdout: "", error: error.message });
    return;
  }
  return write(payload);
}
