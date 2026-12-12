"""Run with xvfb-run -a python3 research/local_snapshot.py after npm run build."""
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright

STORE = Path(__file__).resolve().parents[1] / "dist/store"
PROBE = r"""async mode => {
  const now = () => performance.now();
  const start = now();
  const base = "./vendor/unkernel/";
  const sdk = await import(base + "web.js");
  const root = await navigator.storage.getDirectory();
  const filename = "python-test.dr";
  async function asset(name) {
    const response = await fetch(base + name);
    if (!response.ok) throw Error(name);
    return response;
  }
  async function restore() {
    if (mode === "cold" || mode === "generate") return;
    const source = mode === "bundled"
      ? (await asset("snap-python.kwsnap.dr")).body
      : (await (await root.getFileHandle(filename)).getFile()).stream();
    const bytes = await new Response(source.pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer();
    return sdk.decodeSnapshot(new Uint8Array(bytes));
  }
  const [kernel, image, snapshot] = await Promise.all([
    WebAssembly.compileStreaming(asset("unkernel.wasm")),
    asset("base-thin.erofs").then(response => response.arrayBuffer()),
    restore()
  ]);
  const distro = await sdk.DistroDisk.open({
    size: image.byteLength, flags: 1, readOnly: true,
    read(offset, views) {
      for (const view of views) {
        view.set(new Uint8Array(image, offset, view.byteLength));
        offset += view.byteLength;
      }
    },
    write() { throw Error("read only"); },
    snapshotState() { return {name: "python", identity: `mem size=${image.byteLength}`, gen: 0}; }
  }, {name: "base-thin.erofs"});
  if (snapshot) {
    const state = distro.snapshotState();
    if (snapshot.disks[0].identity !== state.identity) throw Error("Image mismatch");
    snapshot.disks[0].stamp = state.stamp;
  }
  const vm = await sdk.createKernel({kernel, distro, memoryMiB: 256, restore: snapshot});
  try {
    const tty = snapshot ? await vm.attach(snapshot.ttys[0].id) : await vm.spawn("sh",
      ["-c", "stty raw -echo; exec python3 -u /opt/lc-debug/dbg_daemon.py 2>/tmp/lc_daemon.err"],
      {detachable: true, detachTimeout: 3600000, cols: 120, rows: 24});
    const reader = tty.output.getReader();
    const decoder = new TextDecoder();
    let carry = "";
    async function receive(kind) {
      while (true) {
        const newline = carry.indexOf("\n");
        if (newline < 0) {
          const {value, done} = await reader.read();
          if (done) throw Error("Disconnected");
          carry += decoder.decode(value, {stream: true});
          continue;
        }
        const line = carry.slice(0, newline).trim();
        carry = carry.slice(newline + 1);
        if (!line.startsWith("{")) continue;
        const event = JSON.parse(line);
        if (event.error || event.event === "error") throw Error(event.error || event.message);
        if (event.event === kind) return event;
      }
    }
    if (!snapshot) await receive("ready");
    const readyMs = Math.round(now() - start);
    if (mode === "generate") {
      reader.releaseLock();
      const clean = await vm.snapshot({stop: true, dropCaches: true});
      const raw = sdk.encodeSnapshot(clean);
      const file = await root.getFileHandle(filename, {create: true});
      await new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate-raw")).pipeTo(await file.createWritable());
      return {mode, readyMs, storedMs: Math.round(now() - start), bytes: (await file.getFile()).size};
    }
    await tty.write(JSON.stringify({cmd: "start", metaData: {name: "answer", params: [{name:"x",type:"integer"}],
      return: {type:"integer"}}, code: "class Solution:\n    def answer(self, x):\n        return x + 1\n",
      testCase: "41", breakpoints: []}) + "\n");
    const result = await receive("exited");
    if (result.returnValue !== 42) throw Error(JSON.stringify(result));
    return {mode, readyMs, resultMs: Math.round(now() - start), value: result.returnValue};
  } finally {
    await vm.stop();
  }
}"""


def run(browser, profile, mode):
    context = browser.launch_persistent_context(profile, headless=False, args=[
        f"--disable-extensions-except={STORE}", f"--load-extension={STORE}",
    ])
    try:
        worker = next(iter(context.service_workers), None) or context.wait_for_event("serviceworker")
        page = context.new_page()
        page.goto(worker.url.rsplit("/", 1)[0] + "/offscreen.html")
        print(page.evaluate(PROBE, mode), flush=True)
    finally:
        context.close()


if __name__ == "__main__":
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as profile:
        for mode in ("cold", "bundled", "generate", "local"):
            run(playwright.chromium, profile, mode)
