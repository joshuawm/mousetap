#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Build assets/lang-racket.erofs (Debian Trixie + Minimal Racket 9.3 CS + dbg_daemon.rkt).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  bundledBoot,
  createImageFromKwsparse,
  createKernel,
  directBackend,
  fetchDistro,
  nodeFs,
  openDisk,
} from "../../unkernel/js/node.ts";

const RACKET_DIR = path.resolve(import.meta.dirname);
const LC_DIR = path.resolve(RACKET_DIR, "..");
const ASSETS_DIR = path.join(LC_DIR, "assets");
const UNKERNEL_DIR = path.resolve(process.env.UNKERNEL_DIR || path.resolve(import.meta.dirname, "../../unkernel"));
const MKFS_EROFS = path.join(UNKERNEL_DIR, "vendor/toolchain/erofs-utils/bin/mkfs.erofs");
const KERNEL_WASM = path.join(UNKERNEL_DIR, "vendor/build/bundle/unkernel.wasm");
const TAR_PATH = path.join(ASSETS_DIR, "lang-racket.tar");
const EROFS_PATH = path.join(ASSETS_DIR, "lang-racket.erofs");
const BUILD_DATA = path.join(RACKET_DIR, ".build-data.img");

fs.mkdirSync(ASSETS_DIR, { recursive: true });
for (const p of [TAR_PATH, EROFS_PATH, BUILD_DATA]) {
  fs.rmSync(p, { force: true });
}

const GUEST_SCRIPT = `
set -eu

echo "[make_racket_erofs] Installing curl + ca-certificates..."
apt-get update -qq
apt-get install -y -qq --no-install-recommends curl ca-certificates >/dev/null

echo "[make_racket_erofs] Downloading Minimal Racket 9.3 CS (aarch64)..."
curl -fsSL https://download.racket-lang.org/releases/9.3/installers/racket-minimal-9.3-aarch64-linux-cs.sh -o /tmp/racket-min.sh
printf 'no\\n/opt/racket\\n' | sh /tmp/racket-min.sh >/dev/null
rm -f /tmp/racket-min.sh

if ! /opt/racket/bin/racket -e '(require racket/match racket/contract racket/set racket/format racket/list racket/string racket/math racket/vector racket/hash racket/function racket/sequence racket/dict racket/stream)' 2>/dev/null; then
  echo "[make_racket_erofs] Installing racket-lib package (--no-docs)..."
  /opt/racket/bin/raco pkg install --auto --no-docs --batch racket-lib >/dev/null
fi

# Verify all required modules load cleanly
/opt/racket/bin/racket -e '(require racket/match racket/contract racket/set racket/format racket/list racket/string racket/math racket/vector racket/hash racket/function racket/sequence racket/dict racket/stream) (displayln "RACKET_MODULES_OK")'

# Trim docs, man pages, apt lists, and installer caches
rm -rf \\
  /opt/racket/doc \\
  /opt/racket/man \\
  /usr/share/doc /usr/share/man /usr/share/info /usr/share/locale \\
  /var/lib/apt/lists/* /var/cache/apt/archives/*

mkdir -p /opt/lc-debug/racket
cp /mnt/lc/racket/dbg_daemon.rkt /opt/lc-debug/racket/dbg_daemon.rkt
chmod 644 /opt/lc-debug/racket/dbg_daemon.rkt

echo "[make_racket_erofs] Smoke-testing Racket daemon..."
/opt/racket/bin/racket /opt/lc-debug/racket/dbg_daemon.rkt <<'RKTEOF'
{"cmd":"start","metaData":{"name":"twoSum","params":[{"name":"nums","type":"integer[]"},{"name":"target","type":"integer"}],"return":{"type":"integer[]"}},"code":"(define/contract (two-sum nums target)\\n  (-> (listof exact-integer?) exact-integer? (listof exact-integer?))\\n  (let loop ([xs nums] [i 0] [seen (hash)])\\n    (let* ([n (car xs)]\\n           [diff (- target n)])\\n      (if (hash-has-key? seen diff)\\n          (list (hash-ref seen diff) i)\\n          (loop (cdr xs) (+ i 1) (hash-set seen n i))))))\\n","testCase":"[2,7,11,15]\\n9","breakpoints":[6]}
{"cmd":"eval","expr":"diff"}
{"cmd":"stepOver"}
{"cmd":"continue"}
{"cmd":"quit"}
RKTEOF

du -sh /opt/racket /opt/lc-debug/racket

echo "[make_racket_erofs] Exporting rootfs tar..."
tar -cf /mnt/lc/assets/lang-racket.tar \\
  --exclude='proc/*' --exclude='sys/*' --exclude='dev/*' \\
  --exclude='tmp/*' --exclude='run/*' --exclude='mnt/*' --exclude='data/*' \\
  --exclude='var/cache/apt/*' --exclude='var/lib/apt/*' \\
  -C / .
ls -lh /mnt/lc/assets/lang-racket.tar
`;

console.log("[make_racket_erofs] Booting Debian Trixie in unkernel...");
const mod = await WebAssembly.compile(fs.readFileSync(KERNEL_WASM));
await createImageFromKwsparse(BUILD_DATA, bundledBoot(mod).datadisk);

const vm = await createKernel({
  kernel: mod,
  distro: await fetchDistro("debian"),
  disks: [await openDisk(BUILD_DATA)],
  memoryMiB: 512,
  net: directBackend(),
  mounts: {
    "/mnt/lc": { fs: nodeFs(LC_DIR), readOnly: false },
  },
});

try {
  const res = await vm.exec("sh", ["-c", GUEST_SCRIPT], { user: "root", timeout: 300000 });
  process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.exitCode !== 0) process.exit(res.exitCode);
} finally {
  try {
    vm.stop({ reason: "done" });
  } catch {}
  fs.rmSync(BUILD_DATA, { force: true });
}

console.log(`[make_racket_erofs] Building ${EROFS_PATH} with mkfs.erofs (-zzstd,9)...`);
execFileSync(MKFS_EROFS, ["-L", "kwroot", "-zzstd,9", "-C65536", "--tar=f", `${EROFS_PATH}.tmp`, TAR_PATH], {
  stdio: "inherit",
});
fs.renameSync(`${EROFS_PATH}.tmp`, EROFS_PATH);
fs.rmSync(TAR_PATH, { force: true });
console.log(`[make_racket_erofs] DONE: ${EROFS_PATH} (${(fs.statSync(EROFS_PATH).size / 1e6).toFixed(2)} MB)`);
process.exit(0);
