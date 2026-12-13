#!/usr/bin/env node
// Local CORP + CORS + HTTP Range asset server for lc-debug Chrome Extension
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.PORT || 8765);
const ROOT = path.resolve(import.meta.dirname);
const REPO = path.resolve(process.env.UNKERNEL_DIR || path.join(ROOT, "..", "..", "unkernel"));

const FILES = {
  "/unkernel.wasm": {
    path: path.join(REPO, "vendor/build/bundle/unkernel.wasm"),
    mime: "application/wasm",
  },
  "/base-thin.erofs": {
    path: path.join(ROOT, "base-thin.erofs"),
    mime: "application/octet-stream",
  },
  "/lang-java.erofs": {
    path: path.join(ROOT, "lang-java.erofs"),
    mime: "application/octet-stream",
  },
  "/lang-cpp.erofs": {
    path: path.join(ROOT, "lang-cpp.erofs"),
    mime: "application/octet-stream",
  },
  "/lang-rust.erofs": {
    path: path.join(ROOT, "lang-rust.erofs"),
    mime: "application/octet-stream",
  },
  "/lang-php.erofs": {
    path: path.join(ROOT, "lang-php.erofs"),
    mime: "application/octet-stream",
  },
  "/lang-ruby.erofs": {
    path: path.join(ROOT, "lang-ruby.erofs"),
    mime: "application/octet-stream",
  },
  "/lang-csharp.erofs": {
    path: path.join(ROOT, "lang-csharp.erofs"),
    mime: "application/octet-stream",
  },
  "/lang-kotlin.erofs": {
    path: path.join(ROOT, "lang-kotlin.erofs"),
    mime: "application/octet-stream",
  },
  "/lang-dart.erofs": {
    path: path.join(ROOT, "lang-dart.erofs"),
    mime: "application/octet-stream",
  },
  "/lang-swift.erofs": {
    path: path.join(ROOT, "lang-swift.erofs"),
    mime: "application/octet-stream",
  },
  "/lang-beam.erofs": {
    path: path.join(ROOT, "lang-beam.erofs"),
    mime: "application/octet-stream",
  },
  "/lang-racket.erofs": {
    path: path.join(ROOT, "lang-racket.erofs"),
    mime: "application/octet-stream",
  },
  "/lang-scala.erofs": {
    path: path.join(ROOT, "lang-scala.erofs"),
    mime: "application/octet-stream",
  },
  "/snap-python.kwsnap.dr": {
    path: path.join(ROOT, "snap-python.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/snap-java.kwsnap.dr": {
    path: path.join(ROOT, "snap-java.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/snap-cpp.kwsnap.dr": {
    path: path.join(ROOT, "snap-cpp.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/snap-rust.kwsnap.dr": {
    path: path.join(ROOT, "snap-rust.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/snap-php.kwsnap.dr": {
    path: path.join(ROOT, "snap-php.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/snap-ruby.kwsnap.dr": {
    path: path.join(ROOT, "snap-ruby.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/snap-csharp.kwsnap.dr": {
    path: path.join(ROOT, "snap-csharp.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/snap-kotlin.kwsnap.dr": {
    path: path.join(ROOT, "snap-kotlin.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/snap-dart.kwsnap.dr": {
    path: path.join(ROOT, "snap-dart.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/snap-swift.kwsnap.dr": {
    path: path.join(ROOT, "snap-swift.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/snap-erlang.kwsnap.dr": {
    path: path.join(ROOT, "snap-erlang.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/snap-elixir.kwsnap.dr": {
    path: path.join(ROOT, "snap-elixir.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/snap-racket.kwsnap.dr": {
    path: path.join(ROOT, "snap-racket.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/snap-scala.kwsnap.dr": {
    path: path.join(ROOT, "snap-scala.kwsnap.dr"),
    mime: "application/octet-stream",
  },
  "/llvm.wasm.dr": {
    path: path.join(ROOT, "llvm.wasm.dr"),
    mime: "application/octet-stream",
  },
  "/rustc.wasm.dr": {
    path: path.join(ROOT, "rustc.wasm.dr"),
    mime: "application/octet-stream",
  },
  "/swift-frontend.wasm.dr": {
    path: path.join(ROOT, "swift-frontend.wasm.dr"),
    mime: "application/octet-stream",
  },
  "/wasi-manifest.json": {
    path: path.join(ROOT, "wasi-manifest.json"),
    mime: "application/json",
  },
  "/go_dbg.wasm": {
    path: path.join(ROOT, "../go/go_dbg.wasm"),
    mime: "application/wasm",
  },
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Range");
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("Accept-Ranges", "bytes");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const entry = FILES[urlPath];
  if (!entry || !fs.existsSync(entry.path)) {
    res.writeHead(404);
    res.end("Not Found");
    return;
  }

  const stat = fs.statSync(entry.path);
  const total = stat.size;
  res.setHeader("Content-Type", entry.mime);

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    const start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
    const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
    if (start > end || start >= total) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Content-Length": end - start + 1,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(entry.path, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, { "Content-Length": total });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  fs.createReadStream(entry.path).pipe(res);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`lc-debug asset server listening on http://127.0.0.1:${PORT}`);
});
