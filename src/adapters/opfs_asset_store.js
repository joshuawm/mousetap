// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
import {
  computeLanguageStates,
  garbageCollectHashes,
  missingAssetsForLanguage,
  packageLanguages,
  resolveAssetUrl,
} from "../asset_store.js";

const STORE_DIR = "mousetap-store";
const STORAGE_KEY_INSTALLED = "installedLanguages";
const STORAGE_KEY_JS_BACKEND = "jsBackend";
export const DEFAULT_JS_BACKEND = "qjs";

let manifestPromise = null;

function isExtensionContext() {
  return typeof globalThis.location === "object" && globalThis.location?.protocol === "chrome-extension:";
}

function manifestUrl() {
  if (typeof chrome !== "undefined" && chrome.runtime?.getURL) {
    return chrome.runtime.getURL("runtime-manifest.json");
  }
  return new URL("../runtime-manifest.json", import.meta.url).href;
}

function vendorUrl(vendorPath) {
  if (typeof chrome !== "undefined" && chrome.runtime?.getURL) {
    return chrome.runtime.getURL(vendorPath);
  }
  return new URL(`../${vendorPath}`, import.meta.url).href;
}

export function loadRuntimeManifest() {
  if (!isExtensionContext()) return Promise.resolve(null);
  if (!manifestPromise) {
    manifestPromise = (async () => {
      try {
        const resp = await fetch(manifestUrl());
        if (!resp.ok) return null;
        return await resp.json();
      } catch {
        return null;
      }
    })();
  }
  return manifestPromise;
}

async function getStoreDir(create = true) {
  const root = await navigator.storage.getDirectory();
  return await root.getDirectoryHandle(STORE_DIR, { create });
}

export async function listStoredHashes() {
  const hashes = new Set();
  if (!navigator.storage?.getDirectory) return hashes;
  try {
    const dir = await getStoreDir(false);
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === "file" && /^[0-9a-f]{64}$/.test(name)) {
        hashes.add(name);
      }
    }
  } catch {
    // Store directory not created yet.
  }
  return hashes;
}

async function getStoredSizes() {
  const sizes = new Map();
  try {
    const dir = await getStoreDir(false);
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === "file" && /^[0-9a-f]{64}$/.test(name)) {
        sizes.set(name, (await handle.getFile()).size);
      }
    }
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
  return sizes;
}

async function readOpfsHash(sha256) {
  try {
    const dir = await getStoreDir(false);
    const handle = await dir.getFileHandle(sha256);
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
}

async function writeOpfsHash(sha256, bytes) {
  const dir = await getStoreDir(true);
  const handle = await dir.getFileHandle(sha256, { create: true });
  let writable;
  try {
    writable = await handle.createWritable();
    await writable.write(bytes);
    await writable.close();
  } catch (err) {
    try { await writable?.abort(); } catch {}
    await deleteOpfsHash(sha256);
    throw err;
  }
}

async function deleteOpfsHash(sha256) {
  try {
    const dir = await getStoreDir(false);
    await dir.removeEntry(sha256);
    return true;
  } catch {
    return false;
  }
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export async function readAssetBytes(fileName) {
  const manifest = await loadRuntimeManifest();
  if (!manifest) return null;
  const entry = manifest.assets?.[fileName];
  if (!entry) {
    throw new Error(`Unknown runtime asset '${fileName}' in runtime-manifest.json.`);
  }
  // Overlay: check OPFS content-addressed store first (supports overrides),
  // then fall back to bundled read-only extension files.
  const cached = await readOpfsHash(entry.sha256);
  if (cached) return cached;

  if (manifest.bundledAssets.includes(fileName)) {
    const resp = await fetch(vendorUrl(entry.vendorPath));
    if (!resp.ok) {
      throw new Error(`Failed to read bundled asset '${fileName}' (HTTP ${resp.status}).`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }

  throw new Error(
    `Runtime asset '${fileName}' is not installed. Click the Mousetap extension icon to download this language.`
  );
}

export async function readAssetJson(fileName) {
  const bytes = await readAssetBytes(fileName);
  if (!bytes) return null;
  return JSON.parse(new TextDecoder().decode(bytes));
}

function normalizeJsBackend(value) {
  return value === "cdp" ? "cdp" : DEFAULT_JS_BACKEND;
}

export async function getSettings() {
  const data = typeof chrome !== "undefined" && chrome.storage?.local
    ? await chrome.storage.local.get([STORAGE_KEY_INSTALLED, STORAGE_KEY_JS_BACKEND])
    : {};
  return {
    installedLanguages: Array.isArray(data[STORAGE_KEY_INSTALLED]) ? data[STORAGE_KEY_INSTALLED] : [],
    jsBackend: normalizeJsBackend(data[STORAGE_KEY_JS_BACKEND]),
  };
}

export async function saveSettings(patch) {
  if (typeof chrome === "undefined" || !chrome.storage?.local) return;
  const next = {};
  if (patch.installedLanguages !== undefined) next[STORAGE_KEY_INSTALLED] = [...new Set(patch.installedLanguages)];
  if (patch.jsBackend !== undefined) next[STORAGE_KEY_JS_BACKEND] = normalizeJsBackend(patch.jsBackend);
  await chrome.storage.local.set(next);
}

export async function getLanguageState(langId) {
  const manifest = await loadRuntimeManifest();
  if (!manifest) return null;
  const definitions = Object.values(globalThis.LC_LANGUAGES);
  const [storedHashes, settings] = await Promise.all([listStoredHashes(), getSettings()]);
  return computeLanguageStates(definitions, manifest, storedHashes, new Set(settings.installedLanguages))
    .find(info => info.id === langId);
}

export async function assertLanguageReady(langId) {
  const info = await getLanguageState(langId);
  if (!info || info.status === "built-in" || info.status === "ready") return;
  if (info.status === "update-required") {
    const manifest = await loadRuntimeManifest();
    throw new Error(
      `Language '${langId}' needs an update for Mousetap v${manifest.version}. Click the Mousetap extension icon to update it.`
    );
  }
  throw new Error(
    `Language '${langId}' is not installed. Click the Mousetap extension icon to download it.`
  );
}

export async function getManagerState() {
  const manifest = await loadRuntimeManifest();
  if (!manifest) throw new Error("Language manager is only available in the Full edition.");
  const definitions = Object.values(globalThis.LC_LANGUAGES || {});
  const [sizes, settings] = await Promise.all([getStoredSizes(), getSettings()]);
  const storedHashes = new Set(sizes.keys());
  const installed = new Set(settings.installedLanguages);
  const obsolete = garbageCollectHashes(definitions, manifest, installed, storedHashes);
  const storageBytes = [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
  const unusedBytes = obsolete.reduce((sum, hash) => sum + sizes.get(hash), 0);
  const languages = computeLanguageStates(
    definitions,
    manifest,
    storedHashes,
    installed,
  );
  return {
    manifest,
    settings,
    storageBytes,
    unusedBytes,
    languages,
  };
}

async function fetchWithProgress(url, expectedBytes, onChunk, signal) {
  const resp = await fetch(url, { signal, cache: "no-store", credentials: "omit" });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} downloading ${url}`);
  }
  const total = Number(resp.headers.get("content-length")) || expectedBytes || 0;
  if (!resp.body) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    onChunk?.(buf.byteLength, total || buf.byteLength);
    return buf;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onChunk?.(loaded, total);
  }
  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export function installLanguage(langId, { onProgress, signal } = {}) {
  return navigator.locks.request(STORE_DIR, { signal }, () => installPackage(langId, onProgress, signal));
}

async function installPackage(langId, onProgress, signal) {
  const manifest = await loadRuntimeManifest();
  if (!manifest) throw new Error("Runtime manifest unavailable.");
  const spec = globalThis.LC_LANGUAGES?.[langId];
  if (!spec) throw new Error(`Unknown language: ${langId}`);

  const storedHashes = await listStoredHashes();
  const missing = missingAssetsForLanguage(spec, manifest, storedHashes);
  const totalBytes = missing.reduce((sum, f) => sum + (manifest.assets[f]?.size || 0), 0);
  let completedBytes = 0;

  for (let i = 0; i < missing.length; i++) {
    signal?.throwIfAborted();
    const file = missing[i];
    const entry = manifest.assets[file];
    if (!entry) throw new Error(`Missing manifest entry for ${file}`);
    const url = resolveAssetUrl(file, manifest);
    onProgress?.({
      phase: "downloading",
      file,
      fileIndex: i + 1,
      fileCount: missing.length,
      loadedBytes: completedBytes,
      totalBytes,
    });
    const bytes = await fetchWithProgress(
      url,
      entry.size,
      fileLoaded => {
        onProgress?.({
          phase: "downloading",
          file,
          fileIndex: i + 1,
          fileCount: missing.length,
          loadedBytes: Math.min(totalBytes || completedBytes + fileLoaded, completedBytes + fileLoaded),
          totalBytes: totalBytes || completedBytes + fileLoaded,
        });
      },
      signal,
    );
    onProgress?.({
      phase: "verifying",
      file,
      fileIndex: i + 1,
      fileCount: missing.length,
      loadedBytes: completedBytes + bytes.byteLength,
      totalBytes: totalBytes || completedBytes + bytes.byteLength,
    });
    const actual = await sha256Hex(bytes);
    signal?.throwIfAborted();
    if (actual !== entry.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${file} (expected ${entry.sha256.slice(0, 12)}..., got ${actual.slice(0, 12)}...).`
      );
    }
    await writeOpfsHash(entry.sha256, bytes);
    completedBytes += entry.size || bytes.byteLength;
  }

  signal?.throwIfAborted();
  const result = await chrome.runtime.sendMessage({ type: "LANGUAGE_INSTALLED", language: langId });
  if (!result?.ok) throw new Error(result?.error || "Could not save language installation.");
}

export async function recordInstallation(langId) {
  const settings = await getSettings();
  const ids = packageLanguages(Object.values(globalThis.LC_LANGUAGES), langId);
  const nextInstalled = [...settings.installedLanguages, ...ids];
  await saveSettings({ installedLanguages: nextInstalled });
  await collectUnused();
}

export function removeLanguage(langId) {
  return navigator.locks.request(STORE_DIR, async () => {
    const ids = packageLanguages(Object.values(globalThis.LC_LANGUAGES), langId);
    const settings = await getSettings();
    await saveSettings({ installedLanguages: settings.installedLanguages.filter(id => !ids.includes(id)) });
    return collectUnused();
  });
}

export function runGarbageCollection() {
  return navigator.locks.request(STORE_DIR, collectUnused);
}

async function collectUnused() {
  const manifest = await loadRuntimeManifest();
  if (!manifest) return 0;
  const definitions = Object.values(globalThis.LC_LANGUAGES || {});
  const [storedHashes, settings] = await Promise.all([listStoredHashes(), getSettings()]);
  const obsolete = garbageCollectHashes(
    definitions,
    manifest,
    new Set(settings.installedLanguages),
    storedHashes,
  );
  let removed = 0;
  for (const hash of obsolete) {
    if (await deleteOpfsHash(hash)) removed++;
  }
  return removed;
}
