// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
import {
  getManagerState,
  installLanguage,
  removeLanguage,
  runGarbageCollection,
  saveSettings,
} from "./adapters/opfs_asset_store.js";

const DISPLAY_NAMES = {
  javascript: "JavaScript",
  typescript: "TypeScript",
  python: "Python 3",
  go: "Go",
  java: "Java",
  cpp: "C++",
  c: "C",
  rust: "Rust",
  swift: "Swift",
  php: "PHP",
  ruby: "Ruby",
  csharp: "C#",
  kotlin: "Kotlin",
  scala: "Scala",
  dart: "Dart",
  erlang: "Erlang",
  elixir: "Elixir",
  racket: "Racket",
};

const STATUS_LABELS = {
  "built-in": "Built-in",
  ready: "Ready",
  "update-required": "Update Required",
  "not-installed": "Not Installed",
};

const activeDownloads = new Map(); // langId -> { controller, progress }

const elSubtitle = document.getElementById("version-subtitle");
const elStorage = document.getElementById("storage-usage");
const elBanner = document.getElementById("banner");
const elList = document.getElementById("lang-list");
const btnCdp = document.getElementById("js-cdp");
const btnQjs = document.getElementById("js-qjs");
const btnGc = document.getElementById("btn-gc");

let currentState = null;

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 MB";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function showBanner(type, text) {
  if (!text) {
    elBanner.className = "banner";
    elBanner.textContent = "";
    return;
  }
  elBanner.className = `banner ${type}`;
  elBanner.textContent = text;
}

function notifyOffscreenReset() {
  try {
    chrome.runtime.sendMessage({ type: "RESET_OFFSCREEN_SESSIONS" }).catch(() => {});
  } catch {}
}

function renderJsToggle(jsBackend) {
  btnCdp.classList.toggle("active", jsBackend === "cdp");
  btnQjs.classList.toggle("active", jsBackend === "qjs");
}

function renderList() {
  if (!currentState) return;
  const { languages } = currentState;
  elList.innerHTML = "";

  for (const lang of languages) {
    const row = document.createElement("div");
    row.className = "lang-item";

    const main = document.createElement("div");
    main.className = "lang-main";

    const head = document.createElement("div");
    head.className = "lang-head";

    const name = document.createElement("span");
    name.className = "lang-name";
    name.textContent = DISPLAY_NAMES[lang.id] || lang.id;
    head.appendChild(name);

    const badge = document.createElement("span");
    badge.className = `badge ${lang.status}`;
    badge.textContent = STATUS_LABELS[lang.status] || lang.status;
    head.appendChild(badge);
    main.appendChild(head);

    const meta = document.createElement("div");
    meta.className = "lang-meta";
    if (lang.status === "built-in") {
      meta.textContent = "Bundled with Mousetap Full";
    } else if (lang.status === "ready") {
      meta.textContent = `Installed · ${formatBytes(lang.totalBytes)} total runtime`;
    } else if (lang.status === "update-required") {
      meta.textContent = `Outdated for v${currentState.manifest.version} · ${formatBytes(lang.missingBytes)} download required`;
    } else {
      meta.textContent = `${formatBytes(lang.missingBytes)} download${
        lang.missingBytes < lang.totalBytes ? " (shared assets already cached)" : ""
      }`;
    }
    main.appendChild(meta);

    const dl = activeDownloads.get(lang.id);
    if (dl) {
      const wrap = document.createElement("div");
      wrap.className = "progress-wrap";
      const bar = document.createElement("div");
      bar.className = "progress-bar";
      const fill = document.createElement("div");
      fill.className = "progress-fill";
      const p = dl.progress;
      const pct = p && p.totalBytes > 0 ? Math.min(100, Math.round((p.loadedBytes / p.totalBytes) * 100)) : 0;
      fill.style.width = `${pct}%`;
      bar.appendChild(fill);
      wrap.appendChild(bar);

      const txt = document.createElement("div");
      txt.className = "progress-text";
      if (!p) {
        txt.textContent = "Preparing download...";
      } else if (p.phase === "verifying") {
        txt.textContent = `Verifying SHA-256 (${p.fileIndex}/${p.fileCount}): ${p.file}`;
      } else {
        txt.textContent = `Downloading (${p.fileIndex}/${p.fileCount}) ${p.file} · ${formatBytes(p.loadedBytes)} / ${formatBytes(p.totalBytes)} (${pct}%)`;
      }
      wrap.appendChild(txt);
      main.appendChild(wrap);
    }

    const actions = document.createElement("div");
    actions.className = "lang-actions";

    if (dl) {
      const cancelBtn = document.createElement("button");
      cancelBtn.className = "btn danger";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => dl.controller.abort());
      actions.appendChild(cancelBtn);
    } else if (lang.status === "not-installed") {
      const btn = document.createElement("button");
      btn.className = "btn primary";
      btn.textContent = "Download";
      btn.addEventListener("click", () => void handleInstall(lang.id));
      actions.appendChild(btn);
    } else if (lang.status === "update-required") {
      const upd = document.createElement("button");
      upd.className = "btn primary";
      upd.textContent = "Update";
      upd.addEventListener("click", () => void handleInstall(lang.id));
      actions.appendChild(upd);

      const rem = document.createElement("button");
      rem.className = "btn danger";
      rem.textContent = "Remove";
      rem.addEventListener("click", () => void handleRemove(lang.id));
      actions.appendChild(rem);
    } else if (lang.status === "ready") {
      const rem = document.createElement("button");
      rem.className = "btn danger";
      rem.textContent = "Remove";
      rem.addEventListener("click", () => void handleRemove(lang.id));
      actions.appendChild(rem);
    }

    row.appendChild(main);
    row.appendChild(actions);
    elList.appendChild(row);
  }
}

async function refresh() {
  currentState = await getManagerState();
  elSubtitle.textContent = `Full Edition v${currentState.manifest.version} · On-demand local runtimes`;
  elStorage.textContent = `OPFS Cache: ${formatBytes(currentState.storageBytes)}`;
  renderJsToggle(currentState.settings.jsBackend);
  renderList();
}

async function handleInstall(langId) {
  if (activeDownloads.has(langId)) return;
  showBanner("", "");

  const controller = new AbortController();
  const state = { controller, progress: null };
  activeDownloads.set(langId, state);
  renderList();

  let lastRender = 0;
  try {
    await installLanguage(langId, {
      signal: controller.signal,
      onProgress: progress => {
        state.progress = progress;
        const now = performance.now();
        if (progress.phase === "verifying" || now - lastRender > 120) {
          lastRender = now;
          renderList();
        }
      },
    });
    notifyOffscreenReset();
    showBanner("info", `${DISPLAY_NAMES[langId] || langId} is ready to use.`);
  } catch (err) {
    if (err?.name === "AbortError") {
      showBanner("", "");
    } else {
      showBanner("error", `Failed to install ${DISPLAY_NAMES[langId] || langId}: ${err?.message || err}`);
    }
  } finally {
    activeDownloads.delete(langId);
    await refresh();
  }
}

async function handleRemove(langId) {
  showBanner("", "");
  try {
    await removeLanguage(langId);
    notifyOffscreenReset();
    showBanner("info", `Removed ${DISPLAY_NAMES[langId] || langId} and cleaned unused assets.`);
  } catch (err) {
    showBanner("error", `Failed to remove ${langId}: ${err?.message || err}`);
  }
  await refresh();
}

btnCdp.addEventListener("click", async () => {
  await saveSettings({ jsBackend: "cdp" });
  notifyOffscreenReset();
  await refresh();
});

btnQjs.addEventListener("click", async () => {
  await saveSettings({ jsBackend: "qjs" });
  notifyOffscreenReset();
  await refresh();
});

btnGc.addEventListener("click", async () => {
  showBanner("", "");
  const removed = await runGarbageCollection();
  showBanner("info", removed > 0 ? `Cleaned ${removed} unused asset file(s).` : "Cache is already clean.");
  await refresh();
});

refresh().catch(err => {
  showBanner("error", err?.message || String(err));
});
