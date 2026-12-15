import test from "node:test";
import assert from "node:assert/strict";
import { profiles } from "../src/core/registry.ts";
import {
  computeLanguageStates,
  garbageCollectHashes,
  missingAssetsForLanguage,
  packageLanguages,
  resolveAssetUrl,
} from "../src/core/asset_store.ts";

function makeManifest(overrides = {}) {
  const baseAssets = {
    "qjs_dbg.wasm": { sha256: "a".repeat(64), size: 600_000, vendorPath: "vendor/qjs/qjs_dbg.wasm" },
    "unkernel.wasm": { sha256: "b".repeat(64), size: 11_000_000, vendorPath: "vendor/unkernel/unkernel.wasm" },
    "base-thin.erofs": { sha256: "c".repeat(64), size: 20_000_000, vendorPath: "vendor/unkernel/base-thin.erofs" },
    "snap-python.kwsnap.dr": { sha256: "d".repeat(64), size: 8_500_000, vendorPath: "vendor/unkernel/snap-python.kwsnap.dr" },
    "wasi-manifest.json": { sha256: "e".repeat(64), size: 500, vendorPath: "vendor/unkernel/wasi-manifest.json" },
    "llvm.wasm.dr": { sha256: "f".repeat(64), size: 18_000_000, vendorPath: "vendor/unkernel/llvm.wasm.dr" },
    "lang-cpp.erofs": { sha256: "1".repeat(64), size: 23_000_000, vendorPath: "vendor/unkernel/lang-cpp.erofs" },
    "snap-cpp.kwsnap.dr": { sha256: "2".repeat(64), size: 18_000_000, vendorPath: "vendor/unkernel/snap-cpp.kwsnap.dr" },
    "lang-rust.erofs": { sha256: "3".repeat(64), size: 40_000_000, vendorPath: "vendor/unkernel/lang-rust.erofs" },
    "snap-rust.kwsnap.dr": { sha256: "4".repeat(64), size: 12_000_000, vendorPath: "vendor/unkernel/snap-rust.kwsnap.dr" },
    "rustc.wasm.dr": { sha256: "5".repeat(64), size: 35_000_000, vendorPath: "vendor/unkernel/rustc.wasm.dr" },
    "lang-scala.erofs": { sha256: "6".repeat(64), size: 60_000_000, vendorPath: "vendor/unkernel/lang-scala.erofs" },
    "snap-scala.kwsnap.dr": { sha256: "7".repeat(64), size: 25_000_000, vendorPath: "vendor/unkernel/snap-scala.kwsnap.dr" },
  };
  return {
    profile: "full",
    version: "0.2.3",
    protocol: 1,
    unkernel: "rev1",
    defaultBaseUrl: "https://github.com/joshuawm/mousetap/releases/download/runtime-assets-v0.2.3",
    bundledLanguages: ["javascript", "typescript", "python"],
    bundledAssets: ["qjs_dbg.wasm", "unkernel.wasm", "base-thin.erofs", "snap-python.kwsnap.dr"],
    assets: { ...baseAssets, ...overrides },
  };
}

test("built-in languages are ready and shared assets deduplicate across cpp and rust", () => {
  const manifest = makeManifest();
  const subset = profiles.full.filter(l => ["javascript", "python", "cpp", "rust"].includes(l.id));
  const initial = computeLanguageStates(subset, manifest, new Set(), new Set());
  const byId = Object.fromEntries(initial.map(x => [x.id, x]));

  assert.equal(byId.javascript.status, "built-in");
  assert.equal(byId.python.status, "built-in");
  assert.equal(byId.cpp.status, "not-installed");
  assert.equal(byId.rust.status, "not-installed");

  // Install C++ assets into OPFS store
  const stored = new Set([
    manifest.assets["wasi-manifest.json"].sha256,
    manifest.assets["llvm.wasm.dr"].sha256,
    manifest.assets["lang-cpp.erofs"].sha256,
    manifest.assets["snap-cpp.kwsnap.dr"].sha256,
  ]);
  const rustSpec = subset.find(l => l.id === "rust");
  const missingForRust = missingAssetsForLanguage(rustSpec, manifest, stored);
  assert.deepEqual(missingForRust, ["lang-rust.erofs", "rustc.wasm.dr", "snap-rust.kwsnap.dr"]);
  assert.ok(!missingForRust.includes("llvm.wasm.dr"));
  assert.ok(!missingForRust.includes("unkernel.wasm"));
});

test("C and C++ are one installable package, including before legacy installations are updated", () => {
  const manifest = makeManifest();
  const ids = packageLanguages(profiles.full, "c");
  assert.deepEqual(ids, ["cpp", "c"]);
  assert.deepEqual(packageLanguages(profiles.full, "cpp"), ids);
  const states = computeLanguageStates(profiles.full, manifest, new Set(), new Set(["c"]));
  assert.deepEqual(states.filter(item => item.status === "update-required").map(item => item.id), ids);
  assert.deepEqual(packageLanguages(profiles.full, "erlang"), ["erlang"]);
});

test("strict invalidation marks updated installed languages as update-required without forcing eager updates", () => {
  const v1 = makeManifest();
  const subset = profiles.full.filter(l => ["cpp", "rust", "scala"].includes(l.id));
  const installed = new Set(["cpp", "rust", "scala"]);
  // Simulate all 3 installed at v1
  const stored = new Set([
    v1.assets["wasi-manifest.json"].sha256,
    v1.assets["llvm.wasm.dr"].sha256,
    v1.assets["lang-cpp.erofs"].sha256,
    v1.assets["snap-cpp.kwsnap.dr"].sha256,
    v1.assets["lang-rust.erofs"].sha256,
    v1.assets["snap-rust.kwsnap.dr"].sha256,
    v1.assets["rustc.wasm.dr"].sha256,
    v1.assets["lang-scala.erofs"].sha256,
    v1.assets["snap-scala.kwsnap.dr"].sha256,
  ]);

  // Upgrade extension to v2 where rust and scala changed, cpp did not
  const v2 = makeManifest({
    "lang-rust.erofs": { sha256: "8".repeat(64), size: 41_000_000, vendorPath: "vendor/unkernel/lang-rust.erofs" },
    "snap-scala.kwsnap.dr": { sha256: "9".repeat(64), size: 26_000_000, vendorPath: "vendor/unkernel/snap-scala.kwsnap.dr" },
  });

  const afterUpgrade = Object.fromEntries(
    computeLanguageStates(subset, v2, stored, installed).map(x => [x.id, x]),
  );
  assert.equal(afterUpgrade.cpp.status, "ready");
  assert.equal(afterUpgrade.rust.status, "update-required");
  assert.equal(afterUpgrade.scala.status, "update-required");

  // User updates only Rust (lazy update)
  stored.add(v2.assets["lang-rust.erofs"].sha256);
  const afterRustOnly = Object.fromEntries(
    computeLanguageStates(subset, v2, stored, installed).map(x => [x.id, x]),
  );
  assert.equal(afterRustOnly.rust.status, "ready");
  assert.equal(afterRustOnly.scala.status, "update-required");
});

test("garbage collection retains shared assets and removes orphaned or obsolete hashes", () => {
  const manifest = makeManifest();
  const subset = profiles.full.filter(l => ["cpp", "rust"].includes(l.id));
  const oldOrphanHash = "0".repeat(64);
  const stored = new Set([
    oldOrphanHash,
    manifest.assets["wasi-manifest.json"].sha256,
    manifest.assets["llvm.wasm.dr"].sha256,
    manifest.assets["lang-cpp.erofs"].sha256,
    manifest.assets["snap-cpp.kwsnap.dr"].sha256,
    manifest.assets["lang-rust.erofs"].sha256,
    manifest.assets["snap-rust.kwsnap.dr"].sha256,
    manifest.assets["rustc.wasm.dr"].sha256,
  ]);

  // Remove rust while cpp remains installed -> llvm.wasm.dr must stay
  const toDeleteAfterRemoveRust = garbageCollectHashes(subset, manifest, new Set(["cpp"]), stored);
  assert.deepEqual(
    toDeleteAfterRemoveRust,
    [
      oldOrphanHash,
      manifest.assets["lang-rust.erofs"].sha256,
      manifest.assets["snap-rust.kwsnap.dr"].sha256,
      manifest.assets["rustc.wasm.dr"].sha256,
    ].sort(),
  );
  assert.ok(!toDeleteAfterRemoveRust.includes(manifest.assets["llvm.wasm.dr"].sha256));

  // Remove cpp too -> everything in OPFS becomes collectible
  const toDeleteAll = garbageCollectHashes(subset, manifest, new Set(), stored);
  assert.equal(toDeleteAll.length, stored.size);
});

test("resolveAssetUrl builds GitHub Releases URL from manifest defaultBaseUrl", () => {
  const manifest = makeManifest();
  assert.equal(
    resolveAssetUrl("lang-rust.erofs", manifest),
    "https://github.com/joshuawm/mousetap/releases/download/runtime-assets-v0.2.3/lang-rust.erofs",
  );
});
