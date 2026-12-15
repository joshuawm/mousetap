import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { assetsFor, profiles } from "../src/core/registry.ts";

export const root = path.resolve(import.meta.dirname, "..");
export const checkout = path.resolve(process.env.UNKERNEL_DIR || path.join(root, "../unkernel"));
const lockfile = path.join(root, "runtime.lock.json");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
export const input = file => path.join(root, file === "go_dbg.wasm" ? "go" : file === "qjs_dbg.wasm" ? "js-qjs" : "assets", file);
export const vendor = file => path.join("vendor", file === "go_dbg.wasm" ? "go" : file === "qjs_dbg.wasm" ? "qjs" : "unkernel", file);
export function runtimeBaseUrl({ runtimeVersion }) {
  if (typeof runtimeVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(runtimeVersion)) {
    throw new Error("Expected runtimeVersion in runtime.lock.json (X.Y.Z)");
  }
  return `https://github.com/joshuawm/mousetap/releases/download/runtime-assets-v${runtimeVersion}`;
}

export function definitions(profile) {
  if (!Object.hasOwn(profiles, profile)) throw new Error(`Unknown profile: ${profile}`);
  return profiles[profile];
}

export function verify(files, locate = input) {
  const lock = JSON.parse(readFileSync(lockfile));
  runtimeBaseUrl(lock);
  for (const file of files) {
    const location = locate(file);
    if (!existsSync(location)) throw new Error(`Missing ${location}. Run npm run assets:fetch with LC_ASSET_BASE set.`);
    if (digest(readFileSync(location)) !== lock.assets[file]) throw new Error(`Checksum mismatch: ${location}`);
  }
  return lock;
}

export function revision() {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim();
}

if (import.meta.main) {
  const [action, argument] = process.argv.slice(2);
  const profile = action === "lock" ? "full" : argument ?? (action === "verify" ? "store" : "full");
  const files = assetsFor(definitions(profile));
  if (action === "lock") {
    const previous = JSON.parse(readFileSync(lockfile));
    const allFiles = [...new Set([...assetsFor(profiles.full), ...assetsFor(profiles.store)])].sort();
    const assets = Object.fromEntries(allFiles.map(file => [file, digest(readFileSync(input(file)))]));
    const runtimeVersion = argument ?? previous.runtimeVersion;
    const lock = { ...previous, runtimeVersion, unkernel: revision(), assets };
    runtimeBaseUrl(lock);
    if (isDeepStrictEqual(previous.assets, assets)) {
      if (runtimeVersion !== previous.runtimeVersion) throw new Error("Unchanged assets must reuse the existing runtime version");
    } else if (runtimeVersion === previous.runtimeVersion) {
      throw new Error("Runtime assets changed. Supply a new runtime version: npm run assets:lock -- X.Y.Z");
    }
    writeFileSync(lockfile, JSON.stringify(lock, null, 2) + "\n");
  } else if (action === "fetch") {
    const lock = JSON.parse(readFileSync(lockfile));
    const { assets } = lock;
    const base = process.env.LC_ASSET_BASE || runtimeBaseUrl(lock);
    for (const file of files) {
      if (existsSync(input(file)) && digest(readFileSync(input(file))) === assets[file]) continue;
      let bytes;
      if (base.startsWith("https://")) {
        const response = await fetch(`${base}/${file}`);
        if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
        bytes = Buffer.from(await response.arrayBuffer());
      } else {
        bytes = readFileSync(path.join(base, file));
      }
      if (digest(bytes) !== assets[file]) throw new Error(`Checksum mismatch: ${file}`);
      writeFileSync(input(file), bytes);
    }
  } else if (action === "verify") {
    if (profile === "full") {
      const runtimeManifestPath = path.join(root, "dist", profile, "runtime-manifest.json");
      const runtimeManifest = JSON.parse(readFileSync(runtimeManifestPath, "utf8"));
      const lock = verify(runtimeManifest.bundledAssets, file => path.join(root, "dist", profile, vendor(file)));
      if (runtimeManifest.runtimeVersion !== lock.runtimeVersion || runtimeManifest.defaultBaseUrl !== runtimeBaseUrl(lock)) {
        throw new Error("Full package does not point to the runtime release pinned in runtime.lock.json");
      }
      for (const file of files) {
        if (runtimeManifest.assets[file]?.sha256 !== lock.assets[file]) {
          throw new Error(`Runtime manifest checksum mismatch: ${file}`);
        }
      }
    } else {
      verify(files, file => path.join(root, "dist", profile, vendor(file)));
    }
  } else {
    throw new Error("Expected lock, fetch or verify");
  }
  verify(files);
  console.log(`Verified ${files.length} assets (${profile})`);
}
