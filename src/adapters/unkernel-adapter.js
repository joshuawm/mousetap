import { buildCallPlan, legacyFunctionCommand } from "../protocol/problem_spec.js";
import { UnkernelProvider } from "./unkernel-provider.js";

export class UnkernelAdapter {
  constructor(onEvent, options) {
    this.onEvent = onEvent;
    this.provider = new UnkernelProvider(event => this.onEvent(event), options);
  }

  init() {
    return this.provider.init();
  }

  async send(command) {
    if (command.cmd !== "start") return this.provider.write(command);
    const { language, code, metaData, testCase, breakpoints } = command;
    const payload = { cmd: "start", code, metaData, testCase, breakpoints };
    const spec = globalThis.LC_LANGUAGES[language];
    if (spec.group === "cpp") payload.language = language;
    try {
      if (!spec.capabilities.callPlan) return this.provider.write(legacyFunctionCommand(payload));
      payload.plan = buildCallPlan(metaData, testCase);
    } catch (error) {
      this.onEvent({ event: "exited", returnValue: null, stdout: "", error: error.message });
      return;
    }
    return this.provider.write(payload);
  }

  dispose() {
    return this.provider.dispose();
  }
}
