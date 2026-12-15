const { text, languageIdentity } = globalThis.MousetapLanguages;
const byId = id => document.getElementById(id);
const locale = chrome.i18n.getUILanguage();
const languages = Object.values(globalThis.LC_LANGUAGES);

document.documentElement.lang = locale;
document.title = `${text("storeTitle")} · ${text("managerBrand")}`;
for (const node of document.querySelectorAll("[data-text]")) node.textContent = text(node.dataset.text);
byId("edition").textContent = text("storeEdition", chrome.runtime.getManifest().version);
byId("subtitle").textContent = text("storeReady", String(languages.length));
const site = locale.startsWith("zh") ? "leetcode.cn" : "leetcode.com";
byId("try").href = `https://${site}/problems/two-sum/description/`;

const groups = new Map();
for (const { group, id } of languages) {
  if (!groups.has(group)) groups.set(group, []);
  groups.get(group).push(id);
}
for (const [group, ids] of groups) {
  const item = document.createElement("li");
  item.dataset.language = group;
  item.append(languageIdentity(ids));
  byId("languages").append(item);
}
