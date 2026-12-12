import { sendRuntimeCommand } from "../protocol/runtime_command.js";

export function goWorkerAdapter(worker, emit) {
  const adapter = {
    onEvent: emit,
    async init() {},
    async send(command) {
      return sendRuntimeCommand(command, adapter.onEvent, payload => worker.postMessage(payload));
    },
    async dispose() { worker.terminate(); },
  };
  worker.onmessage = message => adapter.onEvent(message.data);
  worker.onerror = error => adapter.onEvent({ event: "error", message: error.message });
  return adapter;
}
