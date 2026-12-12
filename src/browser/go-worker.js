import { BrowserGoAdapter } from "./vendor/go/go_adapter.mjs";

const adapter = new BrowserGoAdapter(event => self.postMessage(event));
const ready = adapter.init();
self.onmessage = async message => {
  try {
    await ready;
    await adapter.send(message.data);
  } catch (error) {
    self.postMessage({ event: "error", message: String(error) });
  }
};
