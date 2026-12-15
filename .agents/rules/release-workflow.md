---
description: Mousetap version bump, Store/Full packaging, and GitHub Release workflow.
---

# Mousetap Release & Packaging Workflow

Follow this exact model whenever bumping versions, rebuilding extension packages, or publishing GitHub Releases for `joshuawm/mousetap`:

## 1. Version Bump
- Extension and runtime versions are independent. Before publishing, compare the locked filenames and SHA-256 digests with the assets of the release pinned by `runtimeVersion` in `runtime.lock.json`. If identical, reuse that release. Never bump the runtime or re-upload files just because the extension version changed.
- Update `version` in `src/browser/manifest.json` (semver patch/minor bump).
- Sync version references in `docs/store-listing.md`.
- Do **not** alter historical benchmark version notes in `README.md` / `README.zh-CN.md` unless benchmarks were actually re-measured.

## 2. Two-Profile Packaging Model
- **Store edition (`node scripts/build.mjs store`)**:
  - Bundles 7 core languages (`javascript`, `typescript`, `python`, `java`, `go`, `c`, `cpp`) completely offline (~134 MB).
  - Uses QuickJS-ng WASM for JS/TS, zero `debugger` permission, no `manager.html` / `manager.js` / `runtime-manifest.json`, no extra host permissions.
  - Output: `dist/mousetap-store-<version>.zip`.
- **Full edition (`node scripts/build.mjs full`)**:
  - Lightweight on-demand package (~30 MB): bundles only `javascript`, `typescript` (switchable between CDP and QuickJS WASM), and `python` (`qjs_dbg.wasm`, `unkernel.wasm`, `base-thin.erofs`, `snap-python.kwsnap.dr`).
  - Remaining 15 languages are downloaded on demand via the extension Language Manager (`manager.html`, opened on extension icon click), stored in OPFS content-addressed store (`/mousetap-store/<sha256>`), and strictly locked to the extension version's `runtime-manifest.json` (strict invalidation + lazy update, no remote hot-update index, no custom mirror URLs).
  - Both Full and `npm run assets:fetch` default to `https://github.com/joshuawm/mousetap/releases/download/runtime-assets-v<runtimeVersion>` from the lockfile, independent of the extension version. Do not add mirror URL configuration or `optional_host_permissions`.
  - Output: `dist/mousetap-full-<version>.zip`.

## 3. Verification Before Release
Run all checks before publishing:
```bash
npm test
node scripts/build.mjs store
node scripts/build.mjs full
npm run verify:release
node scripts/assets.mjs verify full
```
Clean up superseded `dist/mousetap-*-<old_version>.zip` archives locally.

## 4. GitHub Release Publishing
Normally publish only the main extension release on `joshuawm/mousetap`.
1. **Only for an intentional change to the runtime files**:
   - Confirm the change and select a new, unused runtime version independently. Run `npm run assets:lock -- X.Y.Z` before building and review the changed digests. Do not regenerate hashes to bypass a verification failure.
   - Tag: `runtime-assets-v<runtimeVersion>`, `--prerelease`, target `main`.
   - Upload all raw locked files listed in `runtime.lock.json` (`assets/*`, `go/go_dbg.wasm`, `js-qjs/qjs_dbg.wasm`).
   - Verify uploaded names and SHA-256 digests against the lockfile. Preserve releases referenced by older extensions.
2. **Main Extension Release (`v<version>`)**:
   - Verify the Full archive's `runtime-manifest.json` points to the pinned, published runtime and its SHA-256 digests match. Link to that runtime in the notes.
   - Tag: `v<version>`, `--latest`, target `main`.
   - Upload `dist/mousetap-store-<version>.zip` and `dist/mousetap-full-<version>.zip`.
   - Notes should clearly distinguish Store edition (offline 7 languages) vs Full edition (lightweight on-demand 18 languages via Language Manager).
