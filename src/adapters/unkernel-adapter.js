import { sendRuntimeCommand } from "../protocol/runtime_command.js";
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
    return sendRuntimeCommand(command, this.onEvent, payload => this.provider.write(payload));
  }

  dispose() {
    return this.provider.dispose();
  }
}
