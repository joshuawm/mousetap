import { installLanguage } from "./adapters/opfs_asset_store.js";
import { packageLanguages } from "./asset_store.js";

const definitions = Object.values(globalThis.LC_LANGUAGES);
const jobs = new Map();
const subscribers = new Set();

function send(port, message) {
  try {
    port.postMessage(message);
  } catch {
    subscribers.delete(port);
  }
}

function broadcast(message) {
  for (const port of subscribers) send(port, message);
}

async function start(language) {
  const controller = new AbortController();
  const job = { controller, progress: null };
  jobs.set(language, job);
  broadcast({ language, progress: null });
  let timer;
  function publish() {
    timer = null;
    broadcast({ language, progress: job.progress });
  }
  try {
    await installLanguage(language, {
      signal: controller.signal,
      onProgress(progress) {
        job.progress = progress;
        if (progress.phase === "verifying") {
          clearTimeout(timer);
          publish();
        } else if (!timer) timer = setTimeout(publish, 150);
      },
    });
    broadcast({ language, done: true });
  } catch (error) {
    broadcast(controller.signal.aborted ? { language, cancelled: true } : { language, error: error.message });
  } finally {
    clearTimeout(timer);
    jobs.delete(language);
  }
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "lc-language-install") return;
  subscribers.add(port);
  port.onDisconnect.addListener(() => subscribers.delete(port));
  port.onMessage.addListener(({ action, language }) => {
    if (!Object.hasOwn(globalThis.LC_LANGUAGES, language)) return;
    const [id] = packageLanguages(definitions, language);
    const job = jobs.get(id);
    if (action === "cancel") job?.controller.abort();
    if (action === "start" && !job) void start(id);
  });
  for (const [language, job] of jobs) send(port, { language, progress: job.progress });
});
