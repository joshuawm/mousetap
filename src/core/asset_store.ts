// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
import type { LanguageDefinition } from "./registry.ts";

export type AssetEntry = {
  sha256: string;
  size: number;
  vendorPath: string;
  path?: string;
};

export type RuntimeManifest = {
  profile: string;
  version: string;
  protocol: number;
  unkernel: string;
  defaultBaseUrl: string;
  bundledLanguages: string[];
  bundledAssets: string[];
  assets: Record<string, AssetEntry>;
};

export type LanguageInstallStatus = "built-in" | "ready" | "update-required" | "not-installed";

export type LanguageStatusInfo = {
  id: string;
  status: LanguageInstallStatus;
  requiredAssets: string[];
  missingAssets: string[];
  missingBytes: number;
  totalBytes: number;
};

export function requiredAssetsForLanguage(spec: LanguageDefinition): string[] {
  const files = new Set<string>();
  if (spec.backend === "go") files.add("go_dbg.wasm");
  if (spec.backend === "qjs") files.add("qjs_dbg.wasm");
  if (spec.guest) {
    files.add("unkernel.wasm").add(spec.guest.image).add(spec.guest.snapshot);
    if (spec.guest.hostModules.length) files.add("wasi-manifest.json");
    for (const id of spec.guest.hostModules) files.add(`${id}.wasm.dr`);
  }
  return [...files].sort();
}

export function resolveAssetUrl(file: string, manifest: RuntimeManifest): string {
  const base = (manifest.defaultBaseUrl || "").replace(/\/+$/, "");
  const entry = manifest.assets[file];
  const rel = (entry?.path || file).replace(/^\/+/, "");
  return `${base}/${rel}`;
}

export function isAssetAvailable(
  file: string,
  manifest: RuntimeManifest,
  storedHashes: ReadonlySet<string>,
): boolean {
  if (manifest.bundledAssets.includes(file)) return true;
  const entry = manifest.assets[file];
  if (!entry?.sha256) return false;
  return storedHashes.has(entry.sha256);
}

export function missingAssetsForLanguage(
  spec: LanguageDefinition,
  manifest: RuntimeManifest,
  storedHashes: ReadonlySet<string>,
): string[] {
  return requiredAssetsForLanguage(spec).filter(file => !isAssetAvailable(file, manifest, storedHashes));
}

export function packageLanguages(definitions: LanguageDefinition[], language: string): string[] {
  const spec = definitions.find(item => item.id === language);
  if (!spec) throw new Error(`Unknown language: ${language}`);
  return definitions.filter(item => item.group === spec.group).map(item => item.id);
}

export function computeLanguageStates(
  definitions: LanguageDefinition[],
  manifest: RuntimeManifest,
  storedHashes: ReadonlySet<string>,
  installedLanguages: ReadonlySet<string>,
): LanguageStatusInfo[] {
  const bundledSet = new Set(manifest.bundledLanguages);
  const installedGroups = new Set(definitions.filter(spec => installedLanguages.has(spec.id)).map(spec => spec.group));
  return definitions.map(spec => {
    const requiredAssets = requiredAssetsForLanguage(spec);
    const totalBytes = requiredAssets.reduce((sum, file) => sum + (manifest.assets[file]?.size || 0), 0);
    if (bundledSet.has(spec.id)) {
      return {
        id: spec.id,
        status: "built-in",
        requiredAssets,
        missingAssets: [],
        missingBytes: 0,
        totalBytes,
      };
    }
    const missingAssets = missingAssetsForLanguage(spec, manifest, storedHashes);
    const missingBytes = missingAssets.reduce((sum, file) => sum + (manifest.assets[file]?.size || 0), 0);
    let status: LanguageInstallStatus;
    if (missingAssets.length === 0) {
      status = "ready";
    } else if (installedGroups.has(spec.group)) {
      // Language was previously installed, but the current extension version's
      // runtime.lock.json requires new asset hashes -> strict invalidation.
      status = "update-required";
    } else {
      status = "not-installed";
    }
    return {
      id: spec.id,
      status,
      requiredAssets,
      missingAssets,
      missingBytes,
      totalBytes,
    };
  });
}

export function garbageCollectHashes(
  definitions: LanguageDefinition[],
  manifest: RuntimeManifest,
  installedLanguages: ReadonlySet<string>,
  storedHashes: ReadonlySet<string>,
): string[] {
  const bundledAssets = new Set(manifest.bundledAssets);
  const retained = new Set<string>();
  const activeLanguages = new Set([...manifest.bundledLanguages, ...installedLanguages]);
  for (const spec of definitions) {
    if (!activeLanguages.has(spec.id)) continue;
    for (const file of requiredAssetsForLanguage(spec)) {
      if (bundledAssets.has(file)) continue;
      const hash = manifest.assets[file]?.sha256;
      if (hash) retained.add(hash);
    }
  }
  const obsolete: string[] = [];
  for (const hash of storedHashes) {
    if (!retained.has(hash)) obsolete.push(hash);
  }
  return obsolete.sort();
}
