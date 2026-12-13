import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { checkout, definitions, input, revision, root, vendor, verify } from "./assets.mjs";
import { assetsFor } from "../src/core/registry.ts";
import { packImages, verifyImages } from "./packages.mjs";

const profile = process.argv[2] === "--profile" ? process.argv[3] : process.argv[2] ?? "store";
const languages = definitions(profile);
const assets = assetsFor(languages);
const lock = verify(assets);
if (revision() !== lock.unkernel) throw new Error(`Expected unkernel ${lock.unkernel} in ${checkout}`);
if (execFileSync("git", ["status", "--porcelain", "--", "js"], { cwd: checkout }).length) {
  throw new Error("Uncommitted SDK changes in unkernel/js");
}

const output = path.join(root, "dist", profile);
const sdk = path.join(output, "vendor/unkernel");
rmSync(output, { recursive: true, force: true });
mkdirSync(sdk, { recursive: true });
const sourceRoot = path.join(root, "src");
cpSync(path.join(sourceRoot, "browser"), output, { recursive: true });
for (const notice of ["LICENSE", "THIRD-PARTY.md"]) {
  cpSync(path.join(root, notice), path.join(output, notice));
}
if (profile === "store") {
  // Store profile uses QuickJS-ng WASM for JS/TS (zero debugger permission, zero unsafe-eval sandbox).
  const manifestPath = path.join(output, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.permissions = (manifest.permissions || []).filter(p => p !== "debugger");
  delete manifest.sandbox;
  if (manifest.content_security_policy) delete manifest.content_security_policy.sandbox;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  rmSync(path.join(output, "cdp_sandbox.html"), { force: true });
}
for (const directory of ["adapters", "protocol"]) {
  cpSync(path.join(sourceRoot, directory), path.join(output, directory), { recursive: true });
}
const registry = Object.fromEntries(languages.map(spec => [spec.id, spec]));
const images = assets.filter(file => profile === "full" && file.endsWith(".erofs"));
if (images.length) {
  packImages(images, input, sdk);
  await verifyImages(images, sdk, lock);
  for (const spec of languages) {
    if (spec.guest) spec.guest.image += ".json";
  }
}
writeFileSync(path.join(output, "registry.js"), `globalThis.LC_LANGUAGES = ${JSON.stringify(registry, null, 2)};\n`);
for (const name of readdirSync(path.join(sourceRoot, "core"))) {
  if (!name.endsWith(".ts") || name === "registry.ts") continue;
  const source = readFileSync(path.join(sourceRoot, "core", name), "utf8");
  writeFileSync(path.join(output, name.replace(/\.ts$/, ".js")), stripTypeScriptTypes(source));
}
for (const file of assets) {
  if (images.includes(file)) continue;
  cpSync(input(file), path.join(output, vendor(file)));
}
for (const file of ["go_adapter.mjs", "wasm_exec.js"]) {
  cpSync(path.join(root, "go", file), path.join(output, "vendor/go", file));
}
const rolldown = path.join(checkout, "node_modules/.pnpm/node_modules/.bin/rolldown");
execFileSync(rolldown, [
  "js/web.ts", "js/web/web-wasi-entry.ts", "js/web/web-worker-entry.ts", "js/web/web-cpu-entry.ts",
  "--format", "esm", "--dir", sdk, "--platform", "browser",
], { cwd: checkout, stdio: "inherit" });
for (const name of readdirSync(sdk).filter(name => name.endsWith(".js"))) {
  const target = path.join(sdk, name);
  const source = readFileSync(target, "utf8");
  writeFileSync(target, source.replace(/(web-(?:wasi|cpu|worker)-entry)\.ts/g, "$1.js"));
}
verify(assets.filter(file => !images.includes(file)), file => path.join(output, vendor(file)));
if (profile !== "dev") {
  const { version } = JSON.parse(readFileSync(path.join(output, "manifest.json")));
  if (!/^\d+(?:\.\d+){0,3}$/.test(version)) throw new Error("Invalid extension version");
  const archive = path.join(root, "dist", `mousetap-${profile}-${version}.zip`);
  rmSync(archive, { force: true });
  execFileSync("zip", ["-q", "-X", "-r", archive, "."], { cwd: output });
}
console.log(`Built ${output} (${languages.length} languages)`);
