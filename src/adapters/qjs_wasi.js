// SPDX-License-Identifier: Apache-2.0
// Minimal WASI preview1 + QuickJS debugger host bridge (works in Chrome Web Worker & Node).

export async function instantiateQjsWasm(wasmBytes, { onEmit, onWaitCmd }) {
  const dec = new TextDecoder();
  let memory = null;

  const view = () => new DataView(memory.buffer);
  const u8 = () => new Uint8Array(memory.buffer);

  const wasi = {
    args_sizes_get(argcPtr, argvBufSizePtr) {
      view().setUint32(argcPtr, 0, true);
      view().setUint32(argvBufSizePtr, 0, true);
      return 0;
    },
    args_get() { return 0; },
    environ_sizes_get(countPtr, bufSizePtr) {
      view().setUint32(countPtr, 0, true);
      view().setUint32(bufSizePtr, 0, true);
      return 0;
    },
    environ_get() { return 0; },
    clock_time_get(_id, _prec, timePtr) {
      const ns = BigInt(Math.floor(Date.now())) * 1000000n;
      view().setBigUint64(timePtr, ns, true);
      return 0;
    },
    clock_res_get(_id, resPtr) {
      view().setBigUint64(resPtr, 1000000n, true);
      return 0;
    },
    random_get(bufPtr, bufLen) {
      const dst = u8().subarray(bufPtr, bufPtr + bufLen);
      if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
        globalThis.crypto.getRandomValues(dst);
      } else {
        for (let i = 0; i < bufLen; i++) dst[i] = (Math.random() * 256) | 0;
      }
      return 0;
    },
    fd_write(_fd, iovsPtr, iovsLen, nwrittenPtr) {
      const dv = view();
      let total = 0;
      for (let i = 0; i < iovsLen; i++) {
        total += dv.getUint32(iovsPtr + i * 8 + 4, true);
      }
      dv.setUint32(nwrittenPtr, total, true);
      return 0;
    },
    fd_read(_fd, _iovs, _len, nreadPtr) { view().setUint32(nreadPtr, 0, true); return 0; },
    fd_close() { return 0; },
    fd_seek() { return 0; },
    fd_fdstat_get() { return 0; },
    fd_fdstat_set_flags() { return 0; },
    fd_prestat_get() { return 8; }, // EBADF
    fd_prestat_dir_name() { return 8; },
    poll_oneoff() { return 0; },
    sched_yield() { return 0; },
    proc_exit(code) { throw new Error(`qjs_dbg proc_exit(${code})`); },
  };

  const env = {
    host_emit(ptr, len) {
      const str = dec.decode(u8().subarray(ptr, ptr + len));
      try {
        onEmit(JSON.parse(str));
      } catch {
        onEmit({ event: "error", message: str });
      }
    },
    host_wait_cmd(bufPtr, bufCap) {
      const bytes = onWaitCmd(bufCap);
      if (!bytes || bytes.length === 0) return -1;
      const n = Math.min(bytes.length, bufCap);
      u8().set(bytes.subarray(0, n), bufPtr);
      return n;
    },
  };

  const { instance } = await WebAssembly.instantiate(wasmBytes, {
    wasi_snapshot_preview1: wasi,
    env,
  });
  memory = instance.exports.memory;
  if (typeof instance.exports._initialize === "function") {
    instance.exports._initialize();
  }

  const enc = new TextEncoder();
  return {
    runStart(payloadObj) {
      const bytes = enc.encode(JSON.stringify(payloadObj));
      const ptr = instance.exports.qjs_alloc(bytes.length + 1);
      if (!ptr) throw new Error("qjs_alloc failed");
      try {
        u8().set(bytes, ptr);
        u8()[ptr + bytes.length] = 0;
        instance.exports.qjs_run_start(ptr, bytes.length);
      } finally {
        instance.exports.qjs_free(ptr);
      }
    },
  };
}
