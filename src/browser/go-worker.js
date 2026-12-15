import { BrowserGoAdapter } from "./vendor/go/go_adapter.mjs";
import { loadRuntimeManifest, readAssetBytes } from "./adapters/opfs_asset_store.js";

let adapter = null;
const ready = (async () => {
  const manifest = await loadRuntimeManifest();
  const wasmBytes = manifest ? await readAssetBytes("go_dbg.wasm") : null;
  adapter = new BrowserGoAdapter(event => self.postMessage(event), wasmBytes ? { wasmBytes } : {});
  await adapter.init();
})();

self.onmessage = async message => {
  try {
    await ready;
    await adapter.send(message.data);
  } catch (error) {
    self.postMessage({ event: "error", message: String(error) });
  }
};
