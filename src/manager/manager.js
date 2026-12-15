import {
  getManagerState, installLanguage, removeLanguage, runGarbageCollection, saveSettings,
} from "./adapters/opfs_asset_store.js";
import { packageLanguages } from "./asset_store.js";

const { names, text, size, showProgress, installError } = globalThis.MousetapLanguages;
const definitions = Object.values(globalThis.LC_LANGUAGES);
const byId = id => document.getElementById(id);
const list = byId("list");
const search = byId("search");
const filters = byId("filters");
const downloads = new Map();
const failures = new Map();
const sections = ["installed", "updates", "available"];
const statusGroup = {
  "built-in": "installed", ready: "installed", "update-required": "updates", "not-installed": "available",
};
let state;
let filter = "allLanguages";
let generation = 0;

function element(tag, className, label) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (label) node.textContent = label;
  return node;
}

function translate(container) {
  for (const node of container.querySelectorAll("[data-text]")) node.textContent = text(node.dataset.text);
}

document.documentElement.lang = chrome.i18n.getUILanguage();
document.title = `${text("managerTitle")} · ${text("managerBrand")}`;
translate(document);
translate(byId("engine").content);
search.placeholder = text("searchLanguages");
search.setAttribute("aria-label", search.placeholder);
filters.setAttribute("aria-label", text("filterLanguages"));
byId("edition").textContent = text("fullVersion", chrome.runtime.getManifest().version);

function addEngine(article) {
  const fragment = byId("engine").content.cloneNode(true);
  const select = fragment.querySelector("select");
  const hint = fragment.querySelector("p");
  const describe = () => {
    hint.textContent = text(select.value === "cdp" ? "chromeHint" : "quickHint");
  };
  select.value = state.settings.jsBackend;
  describe();
  select.onchange = async () => {
    select.disabled = true;
    describe();
    try {
      await saveSettings({ jsBackend: select.value });
      state.settings.jsBackend = select.value;
      byId("notice").textContent = text("saved");
    } catch {
      select.value = state.settings.jsBackend;
      describe();
      byId("alert").textContent = text("saveError");
    } finally {
      select.disabled = false;
    }
  };
  article.append(fragment);
}

function action(key, style, title, handler) {
  const button = element("button", style, text(key));
  button.setAttribute("aria-label", `${text(key)} ${title}`);
  button.dataset.action = key;
  button.onclick = handler;
  return button;
}

function renderRow(language, ids) {
  const { id, status, missingBytes } = language;
  const title = ids.map(item => names[item]).join(" / ");
  const article = element("article");
  article.dataset.language = id;
  const row = element("div", "row");
  const identity = element("div", "identity");
  const logos = element("div", "logos");
  logos.setAttribute("aria-hidden", "true");
  const iconIds = id === "cpp" ? [id] : ids;
  if (id === "cpp") identity.title = text("sharedCPack");
  for (const item of iconIds) {
    const icon = new Image();
    const name = item === "cpp" ? "cplusplus" : item;
    icon.src = `languages/${name}/${name}-original.svg`;
    icon.alt = names[item];
    logos.append(icon);
  }
  identity.append(logos, element("span", "", title));
  row.append(identity);
  article.append(row);
  if (status === "built-in") {
    row.append(element("span", "meta ready", `✓ ${text("builtIn")}`));
    if (id === "javascript") addEngine(article);
    return article;
  }
  const actions = element("div", "actions");
  const task = downloads.get(id);
  const error = failures.get(id);
  if (task) {
    const container = element("div", "progress");
    const bar = element("progress");
    bar.max = 100;
    bar.setAttribute("aria-label", `${title} ${text("downloadProgress")}`);
    const label = element("span");
    container.append(label, bar);
    task.paint = () => showProgress(bar, label, task.progress);
    task.paint();
    row.append(container);
    actions.append(action("cancel", "", title, () => task.controller.abort()));
  } else {
    if (status === "ready") {
      row.append(element("span", "meta ready", `✓ ${text("installed")}`));
    } else {
      const update = status === "update-required";
      const amount = size(missingBytes);
      row.append(element("span", update ? "meta required" : "meta", update ? text("updateSize", amount) : amount));
      const key = error ? "retry" : update ? "update" : "install";
      actions.append(action(key, "install", title, () => install(id, title)));
      if (error) {
        const failure = element("div", "failure", installError(error));
        failure.setAttribute("role", "alert");
        const details = element("details");
        details.append(element("summary", "", text("details")), document.createTextNode(error));
        failure.append(details);
        article.append(failure);
      }
    }
    if (status === "ready" || status === "update-required") {
      actions.append(action("remove", "remove", title, async event => {
        if (!confirm(text("confirmRemove", title))) return;
        event.currentTarget.disabled = true;
        try {
          await removeLanguage(id);
          failures.delete(id);
          byId("notice").textContent = text("removed", title);
        } catch {
          byId("alert").textContent = text("removeError");
        }
        await refresh();
      }));
    }
  }
  row.append(actions);
  return article;
}

function render() {
  if (!state) return;
  const focused = document.activeElement;
  const focusedId = focused.closest("article")?.dataset.language;
  const query = search.value.trim().toLowerCase();
  const matches = ids => ids.some(id => [names[id], id, ...globalThis.LC_LANGUAGES[id].aliases]
    .some(alias => alias.toLowerCase().includes(query)));
  const groups = new Map(sections.map(key => [key, []]));
  for (const language of state.languages) {
    if (language.id === "typescript") continue;
    const ids = language.id === "javascript" ? ["javascript", "typescript"] : packageLanguages(definitions, language.id);
    if (ids[0] !== language.id || !matches(ids)) continue;
    groups.get(statusGroup[language.status]).push({ language, ids });
  }
  const count = rows => rows.reduce((total, row) => total + row.ids.length, 0);
  const total = count([...groups.values()].flat());
  for (const button of filters.children) {
    const key = button.dataset.filter;
    button.setAttribute("aria-pressed", String(filter === key));
    button.querySelector("span").textContent = key === "allLanguages" ? total : count(groups.get(key));
  }
  const fragment = document.createDocumentFragment();
  for (const [key, rows] of groups) {
    if (!rows.length || (filter !== "allLanguages" && filter !== key)) continue;
    const group = element("section", "group");
    group.setAttribute("aria-label", text(key));
    for (const { language, ids } of rows) group.append(renderRow(language, ids));
    fragment.append(element("h2", "", text(key)), group);
  }
  if (!fragment.children.length) {
    fragment.append(element("p", "empty", text(query ? "noMatches" : filter === "updates" ? "upToDate" : "noneAvailable")));
  }
  list.replaceChildren(fragment);
  if (focusedId) {
    const row = list.querySelector(`[data-language="${focusedId}"]`);
    const next = row?.querySelector(`[data-action="${focused.dataset.action}"]`) || row?.querySelector("button, select");
    next?.focus({ preventScroll: true });
  }
}

async function install(id, title) {
  const task = { controller: new AbortController() };
  downloads.set(id, task);
  failures.delete(id);
  render();
  let lastPaint = 0;
  try {
    await installLanguage(id, {
      signal: task.controller.signal,
      onProgress(progress) {
        task.progress = progress;
        if (progress.phase === "verifying" || performance.now() - lastPaint > 120) {
          lastPaint = performance.now();
          task.paint();
        }
      },
    });
    byId("notice").textContent = text("installedNotice", title);
  } catch (error) {
    if (error.name !== "AbortError") failures.set(id, error.message);
  } finally {
    downloads.delete(id);
    await refresh();
  }
}

function renderStorage() {
  const { storageBytes, unusedBytes } = state;
  const used = storageBytes - unusedBytes;
  byId("storage").hidden = false;
  byId("total").textContent = size(storageBytes);
  byId("free").textContent = size(unusedBytes);
  byId("used").textContent = size(used);
  byId("used-bar").parentElement.hidden = !storageBytes;
  byId("used-bar").style.width = `${storageBytes ? used / storageBytes * 100 : 0}%`;
  byId("cleanup").hidden = !unusedBytes;
  if (unusedBytes) byId("storage-status").textContent = "";
  byId("clean").textContent = text("clean", size(unusedBytes));
}

async function refresh() {
  const request = ++generation;
  try {
    const next = await getManagerState();
    if (request !== generation) return;
    if (!state) byId("alert").textContent = "";
    state = next;
    render();
    renderStorage();
  } catch {
    byId("alert").textContent = text("loadError");
    if (!state) list.replaceChildren();
  }
}

for (const key of ["allLanguages", "installed", "available", "updates"]) {
  const button = element("button", "", text(key));
  button.dataset.filter = key;
  button.append(element("span"));
  button.onclick = () => {
    filter = key;
    render();
  };
  filters.append(button);
}
byId("clean").onclick = async () => {
  byId("clean").disabled = true;
  try {
    await runGarbageCollection();
    await refresh();
    byId("storage-status").textContent = text(state.unusedBytes ? "cleanError" : "cleaned");
  } catch {
    byId("storage-status").textContent = text("cleanError");
  } finally {
    byId("clean").disabled = false;
  }
};
search.oninput = render;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.installedLanguages || changes.jsBackend)) void refresh();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refresh();
});
void refresh();
