import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { root, sdk } from "./sdk.mjs";

const modules = { cpp: ["llvm"], rust: ["llvm", "rustc"], swift: ["llvm", "swift-frontend"] };
for (const [name, ids] of Object.entries(modules)) {
  const image = path.join(root, `assets/lang-${name}.erofs`);
  const stage = mkdtempSync(`${image}.stage-`);
  try {
    execFileSync("fsck.erofs", ["--preserve-perms", `--extract=${stage}/root`, image]);
    for (const id of ids) {
      const file = `${stage}/root/usr/local/bin/${id}.wasm`;
      if (readFileSync(file).toString("hex") !== "0061736d01000000") {
        throw new Error(`Expected legacy WASI stub: ${id}`);
      }
      writeFileSync(file, sdk.wasiHostReference(id));
    }
    execFileSync("mkfs.erofs", ["--force-uid=1000", "--force-gid=1000", "-zzstd,level=9", "-C65536", "-L", "kwroot", `${stage}/image`, `${stage}/root`]);
    execFileSync("fsck.erofs", ["--extract", `${stage}/image`]);
    renameSync(`${stage}/image`, image);
    console.log(`Migrated ${name}`);
  } finally {
    rmSync(stage, { recursive: true });
  }
}
