(() => {
  const { names, text, size, showProgress, installError, watchInstalls } = globalThis.MousetapLanguages;

  globalThis.ensureLanguageInstalled = async (language, signal) => {
    const info = await chrome.runtime.sendMessage({ type: "LANGUAGE_STATUS", language }).catch(() => null);
    if (signal.aborted) return false;
    if (!info) throw new Error(text("loadError"));
    if (info.status === "built-in" || info.status === "ready") return true;

    return new Promise(resolve => {
      const host = document.createElement("div");
      host.id = "lc-language-prompt";
      const root = host.attachShadow({ mode: "open" });
      root.innerHTML = `
        <style>
          :host { all: initial; color-scheme: light dark; }
          dialog { box-sizing: border-box; width: min(410px, 92vw); padding: 24px; color: #212326;
            background: #fff; border: 0; border-radius: 14px; font: 14px/1.6 system-ui,sans-serif;
            box-shadow: 0 14px 64px #16110d30; }
          dialog::backdrop { background: #14161a66; }
          h2 { margin: 0; font-size: 19px; font-weight: 650; }
          p { margin: 10px 0 16px; color: #60646b; }
          footer { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 20px; align-items: center; }
          button { background: transparent; color: inherit; padding: 6px 12px; border: 1px solid #8885;
            border-radius: 7px; font: inherit; cursor: pointer; }
          #manage { margin-right: auto; border: none; font-size: 13px; padding-inline: 0; }
          #manage:hover { text-decoration: underline; }
          #install { background: #b74610; color: white; border-color: transparent; }
          progress { width: 100%; accent-color: #c45116; height: 8px; }
          #error { color: #b32222; }
          details { overflow-wrap: anywhere; font-size: 12px; }
          summary { cursor: pointer; }
          @media (prefers-color-scheme: dark) {
            dialog { background: #242629; color: #f6f6f7; }
            p { color: #c6c9cd; }
            #error { color: #ff9898; }
          }
        </style>
        <dialog aria-labelledby="title" aria-describedby="description">
          <h2 id="title"></h2><p id="description"></p>
          <div id="progress" hidden><progress max="100"></progress><div id="label"></div></div>
          <div id="error" role="alert"></div>
          <details hidden><summary></summary><span></span></details>
          <footer><button id="manage"></button><button id="cancel"></button><button autofocus id="install"></button></footer>
        </dialog>`;
      const find = selector => root.querySelector(selector);
      const dialog = find("dialog");
      dialog.lang = chrome.i18n.getUILanguage();
      const install = find("#install");
      const cancel = find("#cancel");
      const manage = find("#manage");
      const update = info.status === "update-required";
      find("#title").textContent = text(update ? "promptUpdate" : "promptInstall", names[language]);
      find("#description").textContent = text("promptDescription", size(info.missingBytes));
      find("summary").textContent = text("details");
      find("progress").setAttribute("aria-label", text("downloadProgress"));
      install.textContent = text(update ? "updateDebug" : "installDebug");
      manage.textContent = text("manageAll");
      cancel.textContent = text("cancel");
      let port;
      let active = false;
      install.disabled = true;
      function finish(ready) {
        signal.removeEventListener("abort", dismiss);
        port?.disconnect();
        dialog.close();
        host.remove();
        resolve(ready);
      }
      const dismiss = () => finish(false);
      function failed(message) {
        active = false;
        cancel.textContent = text("cancel");
        find("#progress").hidden = true;
        find("#error").textContent = installError(message);
        find("details").hidden = !message;
        find("span").textContent = message;
        install.hidden = false;
        install.textContent = text("retry");
        install.focus();
      }
      function show(progress) {
        active = true;
        install.hidden = true;
        cancel.textContent = text("cancelDownload");
        find("#error").textContent = "";
        find("details").hidden = true;
        find("#progress").hidden = false;
        showProgress(find("progress"), find("#label"), progress);
      }
      install.onclick = event => {
        if (!event.isTrusted || active || !port) return;
        show();
        cancel.focus();
        port.postMessage({ action: "start", language });
      };
      manage.onclick = () => {
        void chrome.runtime.sendMessage({ type: "OPEN_LANGUAGE_MANAGER" });
        dismiss();
      };
      cancel.onclick = () => {
        if (active) port?.postMessage({ action: "cancel", language });
        dismiss();
      };
      dialog.oncancel = dismiss;
      signal.addEventListener("abort", dismiss, { once: true });
      document.body.append(host);
      dialog.showModal();
      watchInstalls(message => {
        if (globalThis.LC_LANGUAGES[message.language]?.group !== globalThis.LC_LANGUAGES[language].group) return;
        if (message.done) finish(true);
        else if (message.cancelled) dismiss();
        else if (message.error) failed(message.error);
        else show(message.progress);
      }, () => {
        install.disabled = true;
        failed(text("loadError"));
      }).then(connection => {
        if (!host.isConnected) return connection.disconnect();
        port = connection;
        install.disabled = false;
        install.focus();
      }, error => failed(error.message));
    });
  };
})();
